import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";

const require = createRequire(import.meta.url);
const directory = path.dirname(fileURLToPath(import.meta.url));
const source = ts.transpileModule(
  readFileSync(path.resolve(directory,"../server/materialUpload.ts"),"utf8"),
  {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}
).outputText;

type Stored = Record<string,unknown>;
const maxSize = 12.5 * 1024 * 1024;
const request = (fileSize = 1024) => ({
  courseCode:"MATH 2010",courseTitle:"Calculus 2",professor:"AUC Professor",
  semester:"Fall 2026",materialType:"Past exam",title:"Midterm 2",
  fileName:"midterm.pdf",fileSize
});

function harness(seed: {
  stored?: Stored[];
  authorizations?: Stored[];
  adminUids?: string;
  adminFileLimitBytes?: string;
} = {}) {
  const collections = new Map<string,Map<string,Stored>>();
  const collection = (name:string) => {
    if(!collections.has(name))collections.set(name,new Map());
    return collections.get(name)!;
  };
  collection("users").set("student",{fullName:"AUC student"});
  for(const [index,data] of (seed.stored||[]).entries())
    collection("courseMaterials").set("existing-"+index,{uploaderUid:"student",...data});
  for(const [index,data] of (seed.authorizations||[]).entries())
    collection("materialUploadAuthorizations").set("pending-"+index,{uploaderUid:"student",...data});

  let limiterCount = 0;
  let authReads = 0, profileReads = 0;
  const rateLimits: Array<Record<string,unknown>> = [];
  const uploaded: Record<string,any> = {};
  const fieldValue = {serverTimestamp:()=>new Date()};
  class MockTimestamp { static fromDate(d:Date){return d;} toMillis(){return 0;} }
  const db = {
    collection(name:string) {
      return {
        doc(id:string) {
          return {
            kind:"doc",name,id,
            async get() {
              if(name === "users") profileReads++;
              const data=collection(name).get(id);
              return {id,exists:Boolean(data),data:()=>data?{...data}:undefined};
            }
          };
        },
        where(field:string,op:string,value:string) {
          assert.equal(op,"==");
          return {kind:"query",name,field,value};
        }
      };
    },
    async runTransaction<T>(callback:(tx:any)=>Promise<T>):Promise<T> {
      const writes:Array<{kind:string;ref:any;data:Stored;merge?:boolean}> = [];
      const tx = {
        async get(ref:any) {
          if(ref.kind==="query")
            return {docs:[...collection(ref.name).entries()]
              .filter(([,data])=>data[ref.field]===ref.value)
              .map(([id,data])=>({id,data:()=>({...data})}))};
          const data=collection(ref.name).get(ref.id);
          return {id:ref.id,exists:Boolean(data),data:()=>data?{...data}:undefined};
        },
        create(ref:any,data:Stored) {writes.push({kind:"create",ref,data});},
        set(ref:any,data:Stored,options?:{merge?:boolean}) {
          writes.push({kind:"set",ref,data,merge:options?.merge});
        },
        update(ref:any,data:Stored) {writes.push({kind:"update",ref,data});}
      };
      const result=await callback(tx);
      for(const write of writes) {
        const target=collection(write.ref.name);
        if(write.kind==="create")assert.ok(!target.has(write.ref.id));
        target.set(write.ref.id,write.merge||write.kind==="update"
          ? {...(target.get(write.ref.id)||{}),...write.data}: {...write.data});
      }
      return result;
    }
  };
  const user={uid:"student",email:"student@aucegypt.edu"};
  const module:{exports:Record<string,any>}={exports:{}};
  const mockedRateLimit = async (settings:Record<string,unknown>) => {
    rateLimits.push(settings);
    if(++limiterCount>10)
      throw Object.assign(new Error("Rate limit reached."),{statusCode:429});
  };
  const providerFetch = async (url:string) => {
    if(url.includes("/details")) {
      return {ok:true,status:200,async json(){return {...uploaded};}};
    }
    if(url.includes("/files?")) {
      return {ok:true,status:200,async json(){return [];}};
    }
    if(url.includes("api.imagekit.io/v1/files/")) {
      return {ok:true,status:204,async json(){return {};}};
    }
    throw Error("Unexpected storage call: "+url);
  };
  vm.runInNewContext(source,{
    module,exports:module.exports,Buffer,Date,URLSearchParams,fetch:providerFetch,process:{
      env:{
        IMAGEKIT_PUBLIC_KEY:"public_test_key",
        IMAGEKIT_PRIVATE_KEY:"private_test_key",
        IMAGEKIT_URL_ENDPOINT:"https://ik.imagekit.io/test",
        ADMIN_UIDS:seed.adminUids || "",
        COURSE_MATERIAL_ADMIN_MAX_FILE_BYTES:seed.adminFileLimitBytes || "",
      }
    },
    require(id:string) {
      if(id==="node:crypto")return require("node:crypto");
      if(id==="firebase-admin/firestore")return {FieldValue:fieldValue,Timestamp:MockTimestamp};
      if(id==="./firebase")return {
        firestore:()=>db,
        firebaseAuth:()=>({async getUser(){authReads++;return {uid:user.uid,email:user.email,emailVerified:true};}})
      };
      if(id==="./materialFiles")return {
        allowedMime:{pdf:"application/pdf"},maxMaterialBytes:()=>maxSize,
        safeFileName:(value:string)=>String(value).replace(/[\\/]/g,"").slice(0,240)
      };
      if(id==="./materials")return {serializeMaterialData:(id:string,data:Stored)=>({id,...data})};
      if(id==="./security")return {consumeRateLimit:mockedRateLimit};
      throw Error("Unexpected import "+id);
    }
  },{filename:"materialUpload.ts"});
  const api=module.exports as {
    verifiedMaterialUser:(user:any,options?:any)=>Promise<any>;
    authorizeMaterial:(user:any,body:any,record?:any)=>Promise<any>;
    cancelMaterial:(user:any,body:any)=>Promise<any>;
    registerMaterial:(user:any,body:any)=>Promise<any>;
  };
  return {
    ...api,user,collections,collection,rateLimits,uploaded,
    get authReads(){return authReads;},get profileReads(){return profileReads;},
    authorize:(size?:number)=>api.authorizeMaterial(user,request(size))
  };
}

function verifyJwt(result:any) {
  const token=String(result.uploadParameters.token);
  const parts=token.split(".");
  assert.equal(parts.length,3);
  const header=JSON.parse(Buffer.from(parts[0],"base64url").toString());
  const payload=JSON.parse(Buffer.from(parts[1],"base64url").toString());
  const digest=createHmac("sha256","private_test_key")
    .update(parts[0]+"."+parts[1]).digest("base64url");
  assert.equal(parts[2],digest);
  assert.equal(header.alg,"HS256");
  assert.equal(header.kid,"public_test_key");
  return payload;
}

test("signed V2 JWT binds destination, privacy, overwrite controls and file size",async()=>{
  const app=harness();
  const auth=await app.authorize(4096);
  assert.equal(auth.uploadUrl,"https://upload.imagekit.io/api/v2/files/upload");
  assert.equal(auth.signature,undefined);
  assert.equal(auth.publicKey,undefined);
  const payload=verifyJwt(auth);
  assert.equal(payload.folder,"/auc-atlas/materials");
  assert.equal(payload.fileName,auth.imagekitFilePath.split("/").pop());
  assert.equal(payload.isPrivateFile,"true");
  assert.equal(payload.useUniqueFileName,"false");
  assert.equal(payload.overwriteFile,"false");
  assert.match(payload.checks,/file.size.*<= 4096/);
  assert.deepEqual(
    Object.keys(auth.uploadParameters).sort(),
    ["fileName","folder","isPrivateFile","useUniqueFileName","overwriteFile","checks","token"].sort()
  );
  assert.ok(payload.exp>payload.iat && payload.exp-payload.iat<=1800);
});

test("12.5 MB file size boundary is enforced during authorization",async()=>{
  const app=harness();
  const accepted=await app.authorize(maxSize);
  assert.equal(accepted.limits.maxFileBytes,maxSize);
  await assert.rejects(app.authorize(maxSize+1),{statusCode:400});
});

test("configured server file size limit cannot exceed 12.5 MB",()=>{
  const fileSource=ts.transpileModule(
    readFileSync(path.resolve(directory,"../server/materialFiles.ts"),"utf8"),
    {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}
  ).outputText;
  function configuredLimit(value?:string):number {
    const module:{exports:Record<string,any>}={exports:{}};
    vm.runInNewContext(fileSource,{
      module,exports:module.exports,
      require:(id:string)=>require(id),
      process:{env:value===undefined?{}:{COURSE_MATERIAL_MAX_FILE_BYTES:value}}
    },{filename:"materialFiles.ts"});
    return module.exports.maxMaterialBytes();
  }
  assert.equal(configuredLimit(),maxSize);
  assert.equal(configuredLimit(String(100*1024*1024)),maxSize);
  assert.equal(configuredLimit("invalid"),maxSize);
  assert.equal(configuredLimit(String(5*1024*1024)),5*1024*1024);
});

test("only exact UIDs in ADMIN_UIDS bypass standard file and storage quotas",async()=>{
  const admin=harness({
    adminUids:"other-uid, student\nthird-uid",
    stored:[{size:250*1024*1024,status:"approved"}]
  });
  const auth=await admin.authorize(50*1024*1024);
  assert.equal(auth.limits.isAdmin,true);
  assert.equal(auth.limits.maxFileBytes,100*1024*1024);
  assert.equal(auth.limits.userQuotaBytes,null);
  await assert.rejects(admin.authorize(100*1024*1024+1),{statusCode:400});

  // A matching substring, wrong UID, or custom claim never grants the exception.
  const normal=harness({adminUids:"student-extra, other-uid"});
  await assert.rejects(normal.authorize(maxSize+1),{statusCode:400});
  const standard=await normal.authorize(maxSize);
  assert.equal(standard.limits.isAdmin,false);
  assert.equal(standard.limits.userQuotaBytes,250*1024*1024);
});

test("admin registration accepts an authorized file above 12.5 MB",async()=>{
  const admin=harness({adminUids:"student"});
  const size=20*1024*1024;
  const auth=await admin.authorize(size);
  const id="abcdef0123456789abcdef01";
  Object.assign(admin.uploaded,{
    fileId:id,filePath:auth.imagekitFilePath,name:auth.imagekitFilePath.split("/").pop(),
    size,mime:"application/pdf",isPrivateFile:true
  });
  const result=await admin.registerMaterial(admin.user,{
    uploadAuthorizationId:auth.authorizationId,
    imagekitFilePath:auth.imagekitFilePath,imagekitFileId:id
  });
  assert.equal(result.material.size,size);
});

test("admin file limit can be lowered but not raised beyond 100 MB",async()=>{
  const lower=harness({adminUids:"student",adminFileLimitBytes:String(30*1024*1024)});
  assert.equal((await lower.authorize(30*1024*1024)).limits.maxFileBytes,30*1024*1024);
  await assert.rejects(lower.authorize(30*1024*1024+1),{statusCode:400});
  const upper=harness({adminUids:"student",adminFileLimitBytes:String(1024*1024*1024)});
  assert.equal((await upper.authorize(100*1024*1024)).limits.maxFileBytes,100*1024*1024);
  await assert.rejects(upper.authorize(100*1024*1024+1),{statusCode:400});
});

test("only two active authorizations may exist per student",async()=>{
  const app=harness();
  await app.authorize();
  await app.authorize();
  await assert.rejects(app.authorize(),{statusCode:429});
  assert.equal(app.collection("materialUploadAuthorizations").size,2);
});

test("pending authorizations count against storage quota, including legacy pending ones",async()=>{
  const app=harness({
    stored:[{size:240*1024*1024,status:"approved"}],
    authorizations:[{
      fileSize:10*1024*1024,
      expiresAt:new Date(Date.now()+60_000),
      cancelledAt:null,consumedAt:null
    }]
  });
  await assert.rejects(app.authorize(1024),{statusCode:413});
  assert.equal(app.collection("materialUploadAuthorizations").size,1);
});

test("expired/cancelled authorizations do not block fresh uploads",async()=>{
  const app=harness({
    authorizations:[
      {fileSize:maxSize,expiresAt:new Date(Date.now()-60*60*1000)},
      {fileSize:maxSize,expiresAt:new Date(Date.now()+60_000),cancelledAt:new Date()}
    ]
  });
  await app.authorize();
  assert.equal(app.collection("materialUploadAuthorizations").size,3);
});

test("cancelling removes a pending reservation from concurrency and quota checks",async()=>{
  const app=harness();
  const first=await app.authorize();
  const second=await app.authorize();
  await app.cancelMaterial(app.user,{authorizationId:first.authorizationId});
  const old=app.collection("materialUploadAuthorizations").get(first.authorizationId);
  assert.ok(old?.cancelledAt);
  await app.authorize();
  assert.equal(app.collection("materialUploadAuthorizations").size,3);
  assert.ok(app.collection("materialUploadAuthorizations").has(second.authorizationId));
});

test("registration changes an upload from pending quota to registered quota",async()=>{
  const app=harness();
  const auth=await app.authorize(2048);
  const id="abcdef0123456789abcdef01";
  Object.assign(app.uploaded,{
    fileId:id,filePath:auth.imagekitFilePath,name:auth.imagekitFilePath.split("/").pop(),
    size:2048,mime:"application/pdf",isPrivateFile:true
  });
  const registered=await app.registerMaterial(app.user,{
    uploadAuthorizationId:auth.authorizationId,
    imagekitFilePath:auth.imagekitFilePath,imagekitFileId:id
  });
  assert.equal(registered.alreadySaved,false);
  const saved=app.collection("courseMaterials").get("imagekit-"+id);
  assert.equal(saved?.size,2048);
  const pending=app.collection("materialUploadAuthorizations").get(auth.authorizationId);
  assert.ok(pending?.consumedAt);
  await app.authorize(2048);
});

test("upload authorizations are not capped hourly after completed or cancelled requests",async()=>{
  const app=harness();
  for(let i=0;i<12;i++){
    const auth=await app.authorize();
    await app.cancelMaterial(app.user,{authorizationId:auth.authorizationId});
  }
  // A 13th authorization succeeds without hitting the former 10/hour cap.
  const next=await app.authorize();
  assert.ok(next.authorizationId);
  assert.equal(app.collection("materialUploadAuthorizations").size,13);
  assert.equal(app.rateLimits.length,0);
});

test("client only sends signed V2 parameters and no V1 signature fields",()=>{
  const client=readFileSync(path.resolve(directory,"../features/courses/materialUploadForm.ts"),"utf8");
  assert.match(client,/upload.imagekit.io\/api\/v2\/files\/upload/);
  assert.doesNotMatch(client,/formData.append\(\s*"signature"/);
  assert.doesNotMatch(client,/formData.append\(\s*"expire"/);
  assert.match(client,/Object.keys\(uploadParameters\)/);
});


test("material access reuses verified account without loading the profile; uploads still load it", async () => {
  const h = harness();
  const record = {uid:h.user.uid,email:h.user.email,emailVerified:true};
  await h.verifiedMaterialUser(h.user,{record,includeProfile:false});
  assert.equal(h.authReads,0);
  assert.equal(h.profileReads,0);
  await assert.rejects(h.verifiedMaterialUser(h.user,{record:{...record,emailVerified:false},includeProfile:false}), /verify your AUC email/i);
  assert.equal(h.profileReads,0);
  await h.authorizeMaterial(h.user,request(),record);
  assert.equal(h.authReads,0);
  assert.equal(h.profileReads,1);
});


test("storage metadata reuse is bounded, provider-specific, and never used for deletion", async () => {
  const source = ts.transpileModule(
    readFileSync(path.resolve(directory,"../server/materialFiles.ts"),"utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }
  ).outputText;
  const module = { exports: {} as Record<string, any> };
  const key = "auc-atlas/materials/" + "a".repeat(36) + ".pdf";
  const id = "b".repeat(24);
  const asset = "c".repeat(32);
  let now = 1000000, cloudReads = 0, imageReads = 0, deletes = 0;
  let cloudMissing = false, imagePrivate = true, imagePath = "/" + key;
  const env = {
    IMAGEKIT_PUBLIC_KEY:"test-public", IMAGEKIT_PRIVATE_KEY:"test-private",
    IMAGEKIT_URL_ENDPOINT:"https://ik.imagekit.io/test",
    CLOUDINARY_CLOUD_NAME:"test", CLOUDINARY_API_KEY:"test-api", CLOUDINARY_API_SECRET:"test-secret"
  };
  vm.runInNewContext(source, {
    module, exports: module.exports, require: (name: string) => require(name),
    process: { env }, Buffer, URL, URLSearchParams, Date: { now: () => now },
    fetch: async (url: string, options: any) => {
      assert.equal(options.cache, "no-store");
      if (options.method === "DELETE" || url.endsWith("/destroy")) {
        deletes++;
        return { ok: true, status: 200, json: async () => ({result:"ok"}) };
      }
      if (url.includes("api.imagekit.io")) {
        imageReads++;
        return { ok: true, status: 200, json: async () => ({fileId:id,filePath:imagePath,isPrivateFile:imagePrivate}) };
      }
      cloudReads++;
      return { ok: !cloudMissing, status: cloudMissing ? 404 : 200,
        json: async () => ({public_id:key,resource_type:"raw",type:"authenticated",asset_id:asset}) };
    }
  });
  const api = module.exports;
  const cloud = { storageProvider:"cloudinary",storageKey:key };
  const image = { storageProvider:"imagekit",storageKey:"/"+key,imagekitFileId:id };
  const first = await Promise.all([api.materialSource(cloud),api.materialSource(cloud)]);
  assert.equal(cloudReads,1);
  assert.equal(new URL(first[0].url).searchParams.get("asset_id"),asset);
  now += 1000;
  const next = await api.materialSource(cloud);
  assert.equal(cloudReads,1);
  assert.notEqual(first[0].url,next.url,"signatures must be freshly generated");
  now += 60001;
  await api.materialSource(cloud);
  assert.equal(cloudReads,2);
  api.invalidateMaterialMetadata(cloud);
  await api.materialSource(cloud);
  assert.equal(cloudReads,3);
  cloudMissing = true;
  await assert.rejects(api.deleteStoredCourseMaterial(cloud),{statusCode:404});
  assert.equal(deletes,0);
  assert.equal(cloudReads,4,"deletion must bypass cached metadata");
  await assert.rejects(api.materialSource(cloud),{statusCode:404});
  cloudMissing = false;
  await api.materialSource(cloud);
  assert.equal(cloudReads,6,"failed metadata reads are not cached");
  await api.deleteStoredCourseMaterial(cloud);
  assert.equal(deletes,1);
  await api.materialSource(cloud);
  assert.equal(cloudReads,8,"successful deletion clears metadata");
  env.CLOUDINARY_API_SECRET = "rotated-secret";
  await api.materialSource(cloud);
  assert.equal(cloudReads,9,"credential changes must not reuse old mappings");

  await Promise.all([api.materialSource(image),api.materialSource(image)]);
  assert.equal(imageReads,1,"simultaneous ImageKit checks share a provider lookup");
  await api.materialSource(image);
  assert.equal(imageReads,2,"later ImageKit requests recheck provider identity");
  imagePrivate = false;
  await assert.rejects(api.materialSource(image),{statusCode:404});
  imagePrivate = true;
  imagePath = "/auc-atlas/materials/"+"d".repeat(36)+".pdf";
  await assert.rejects(api.materialSource(image),{statusCode:404});
  await assert.rejects(api.deleteStoredCourseMaterial(image),{statusCode:404});
  assert.equal(deletes,1,"identity mismatch must prevent deletion");
});


test("inline material delivery forwards valid ranges, preserves access controls and falls back to full previews", async () => {
  const source = ts.transpileModule(
    readFileSync(path.resolve(directory,"../app/api/course-material-download/route.ts"),"utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }
  ).outputText;
  const module = { exports: {} as Record<string, any> };
  const controller = new AbortController();
  const payload = new Uint8Array(100).map((_,i)=>i);
  let signedIn = true, rejected = false, checks = 0, sources = 0;
  let mode = "range", limit = 1000;
  let fileName = "lecture.pdf";
  const requests: (string|undefined)[] = [];
  class NextResponse extends Response {
    static json(value: unknown, options?: ResponseInit) { return new NextResponse(JSON.stringify(value),options); }
    static redirect(url: string, status: number) { return new NextResponse(null,{status,headers:{Location:url}}); }
  }
  vm.runInNewContext(source,{
    module,exports:module.exports,Headers,URL,TransformStream,ReadableStream,Date,
    fetch: async (_url: string, options: any) => {
      assert.equal(options.signal, controller.signal);
      assert.equal(options.cache,"no-store");
      assert.equal(options.headers["Accept-Encoding"],"identity");
      const range = options.headers.Range;
      requests.push(range);
      if(mode==="oversized") return new Response(payload.slice(0,10),{status:206,headers:{"Content-Range":"bytes 0-9/2000","Content-Length":"10"}});
      if(mode==="unbounded") return new Response(payload);
      if(mode==="unsatisfiable" && range) return new Response(null,{status:416,headers:{"Content-Range":"bytes */100"}});
      if(mode==="bad-range" && range) return new Response(payload.slice(0,10),{status:206,headers:{"Content-Range":"bytes 50-59/100"}});
      if(mode==="range" && range==="bytes=10-19") return new Response(payload.slice(10,20),{status:206,headers:{"Content-Range":"bytes 10-19/100","Content-Length":"10"}});
      return new Response(payload,{headers:{"Content-Length":"100","Accept-Ranges":"bytes"}});
    },
    require(id: string) {
      if(id==="next/server")return {NextResponse};
      if(id.endsWith("/firebase"))return {firestore:()=>({collection:()=>({doc:()=>({get:async()=>({exists:true,data:()=>({fileName,status:rejected?"rejected":"approved"})})})})})};
      if(id.endsWith("/session"))return {optionalSessionUser:async()=>signedIn?{uid:"student"}:null};
      if(id.endsWith("/materialUpload"))return {verifiedMaterialUser:async()=>{checks++;},MaterialUploadError:class extends Error{}};
      if(id.endsWith("/security"))return {consumeRateLimit:async()=>{},RateLimitError:class extends Error{}};
      if(id.endsWith("/materialFiles"))return {
        materialSource:async()=>{sources++;return {url:"https://ik.imagekit.io/test/file",provider:"imagekit"};},
        MaterialFileError:class extends Error{},allowedMime:{pdf:"application/pdf"},maxMaterialBytes:()=>limit,safeFileName:(v:string)=>v
      };
      throw Error("Unexpected import "+id);
    }
  });
  function get(range?:string,disposition="inline",extraHeaders:Record<string,string>={}) {
    const headers = new Headers(extraHeaders);
    if(range)headers.set("Range",range);
    return module.exports.GET({headers,signal:controller.signal,nextUrl:{searchParams:new URLSearchParams({id:"material-1",disposition})}});
  }
  signedIn=false;
  assert.equal((await get("bytes=10-19")).status,401);
  signedIn=true;rejected=true;
  assert.equal((await get("bytes=10-19")).status,404);
  assert.equal(sources,0);
  assert.equal(requests.length,0);
  rejected=false;
  const part=await get("bytes=10-19");
  assert.equal(part.status,206);
  assert.equal(part.headers.get("content-range"),"bytes 10-19/100");
  assert.equal(part.headers.get("content-length"),"10");
  assert.equal(part.headers.get("content-type"),"application/pdf");
  assert.match(part.headers.get("cache-control"),/no-store/);
  assert.deepEqual(new Uint8Array(await part.arrayBuffer()),payload.slice(10,20));
  mode="bad-range";
  const full=await get("bytes=10-19");
  assert.equal(full.status,200);
  assert.deepEqual(requests.slice(-2),["bytes=10-19",undefined]);
  assert.equal((await full.arrayBuffer()).byteLength,100);
  mode="range";
  const conditional=await get("bytes=10-19","inline",{"If-Range":"old-validator"});
  assert.equal(conditional.status,200);
  assert.equal(requests.at(-1),undefined);
  await conditional.arrayBuffer();
  const multiple=await get("bytes=0-1,4-5");
  assert.equal(multiple.status,200);
  assert.equal(requests.at(-1),undefined);
  await multiple.arrayBuffer();
  mode="unsatisfiable";
  const unavailable=await get("bytes=200-");
  assert.equal(unavailable.status,416);
  assert.equal(unavailable.headers.get("content-range"),"bytes */100");
  mode="oversized";
  assert.equal((await get("bytes=0-9")).status,413);
  mode="unbounded";limit=50;
  const tooLarge=await get();
  await assert.rejects(tooLarge.arrayBuffer(),/preview limit/);
  const before=requests.length;
  const download=await get(undefined,"");
  assert.equal(download.status,302);
  assert.match(download.headers.get("location"),/ik-attachment=true/);
  fileName="lecture.docx";
  const office=await get(undefined,"office-url");
  assert.equal(office.status,200);
  assert.equal((await office.json()).url,"https://ik.imagekit.io/test/file");
  assert.equal(requests.length,before,"downloads and Office previews must not proxy bytes");
  assert.ok(checks>0);
});
