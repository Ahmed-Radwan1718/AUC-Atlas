import { createHash, createHmac } from "node:crypto";

export class MaterialFileError extends Error {
  constructor(message: string, readonly statusCode: number) { super(message); }
}
const imageKitPath = /^\/auc-atlas\/materials\/[a-f0-9]{36}\.(?:pdf|docx?|pptx?|xlsx?|jpe?g|png)$/i;
const imageKitId = /^[a-f0-9]{24}$/i;
const cloudinaryPublicId = /^auc-atlas\/materials\/[a-f0-9]{36}\.(?:pdf|docx?|pptx?|xlsx?|jpe?g|png)$/i;
const cloudinaryAssetId = /^[A-Za-z0-9_-]{16,160}$/;
const clean = (v: unknown, limit: number) => String(v ?? "").trim().slice(0,limit);

function imageKitConfig() {
  const privateKey = clean(process.env.IMAGEKIT_PRIVATE_KEY,500);
  const endpoint = clean(process.env.IMAGEKIT_URL_ENDPOINT,500).replace(/\/+$/,"");
  const publicKey = clean(process.env.IMAGEKIT_PUBLIC_KEY,200);
  let url: URL;
  try { url = new URL(endpoint); } catch { throw new MaterialFileError("ImageKit course-material storage is not configured.",500); }
  if (!publicKey || !privateKey || url.protocol !== "https:" || url.search || url.hash ||
    url.username || url.password) throw new MaterialFileError("ImageKit course-material storage is not configured.",500);
  return { privateKey, endpoint };
}
async function imageKitMaterial(id: string, config: ReturnType<typeof imageKitConfig>) {
  const { privateKey } = config;
  const response = await fetch("https://api.imagekit.io/v1/files/"+id+"/details",{
    headers:{ Accept:"application/json",Authorization:"Basic "+Buffer.from(privateKey+":").toString("base64") },
    cache:"no-store"
  });
  if(response.status===404)throw new MaterialFileError("Course material file not found.",404);
  if(!response.ok)throw new MaterialFileError("Could not verify course material storage.",502);
  const file = await response.json();
  if (!file || file.fileId !== id) throw new MaterialFileError("Course material file not found.",404);
  return { path: clean(file.filePath,100), private: file.isPrivateFile===true };
}
function cloudinaryConfig() {
  let cloudName=clean(process.env.CLOUDINARY_CLOUD_NAME||process.env.CLOUDINARY_NAME,160);
  let apiKey=clean(process.env.CLOUDINARY_API_KEY,160);
  let apiSecret=clean(process.env.CLOUDINARY_API_SECRET,500);
  if ((!cloudName||!apiKey||!apiSecret)&&process.env.CLOUDINARY_URL) {
    try {
      const uri = new URL(process.env.CLOUDINARY_URL);
      if(uri.protocol==="cloudinary:"){
        cloudName ||= uri.hostname;
        apiKey ||= decodeURIComponent(uri.username);
        apiSecret ||= decodeURIComponent(uri.password);
      }
    }catch{}
  }
  if(!cloudName||!apiKey||!apiSecret)throw new MaterialFileError("Cloudinary course-material storage is not configured.",500);
  return {cloudName,apiKey,apiSecret};
}
function cloudinarySignature(params:Record<string,string>,secret:string) {
  const ordered=Object.keys(params).filter(key=>params[key]!==undefined&&params[key]!==null&&params[key]!=="")
    .sort().map(key=>key+"="+String(params[key])).join("&");
  return createHash("sha1").update(ordered+secret).digest("hex");
}
async function cloudinaryMaterial(publicId:string, config:ReturnType<typeof cloudinaryConfig>) {
  const response=await fetch("https://api.cloudinary.com/v1_1/"+
    encodeURIComponent(config.cloudName)+"/resources/raw/authenticated/"+encodeURIComponent(publicId),{
      headers:{Accept:"application/json",Authorization:"Basic "+Buffer.from(config.apiKey+":"+config.apiSecret).toString("base64")},
      cache:"no-store"
    });
  if(response.status===404)throw new MaterialFileError("Course material file not found.",404);
  if(!response.ok)throw new MaterialFileError("Could not verify the Cloudinary course material.",502);
  const result=await response.json();
  if(result.public_id!==publicId||result.resource_type!=="raw"||result.type!=="authenticated"
    || !cloudinaryAssetId.test(String(result.asset_id||"")))
    throw new MaterialFileError("Course material file not found.",404);
  return String(result.asset_id);
}
function cloudinaryUrl(assetId:string,kind:"attachment"|"inline",config:ReturnType<typeof cloudinaryConfig>) {
  const timestamp=Math.floor(Date.now()/1000);
  const params={
    asset_id:assetId,
    attachment:kind==="attachment"?"true":"false",
    expires_at:String(timestamp+5*60),
    timestamp:String(timestamp)
  };
  const query=new URLSearchParams({...params,api_key:config.apiKey,
    signature:cloudinarySignature(params,config.apiSecret)});
  return "https://api.cloudinary.com/v1_1/"+encodeURIComponent(config.cloudName)+"/asset/download?"+query.toString();
}

// Strictly bounded, process-local metadata reuse. Never cache signed URLs,
// credentials, failed lookups or authorization decisions. ImageKit uses
// path-based delivery: share only simultaneous verification, not old results.
// Cloudinary signs an immutable asset ID, so retain the verified mapping briefly.
const MAX_METADATA_ENTRIES = 256;
const CLOUDINARY_METADATA_TTL_MS = 60_000;
type MetadataEntry<T> = { promise: Promise<T>; expiresAt: number };
const imageKitReads = new Map<string, MetadataEntry<{path:string;private:boolean}>>();
const cloudinaryReads = new Map<string, MetadataEntry<string>>();
function metadataKey(...parts: string[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
function reuseMetadata<T>(entries: Map<string, MetadataEntry<T>>, key: string,
  ttl: number, load: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const current = entries.get(key);
  if (current && current.expiresAt > now) return current.promise;
  entries.delete(key);
  for (const [id, entry] of entries) if (entry.expiresAt <= now) entries.delete(id);
  // Don't evict active reads or retain an unbounded number of unique keys.
  if (entries.size >= MAX_METADATA_ENTRIES) {
    for (const [id, entry] of entries) {
      if (entry.expiresAt !== Infinity) { entries.delete(id); break; }
    }
    if (entries.size >= MAX_METADATA_ENTRIES) return load();
  }
  const promise = load();
  const entry = { promise, expiresAt: Infinity };
  entries.set(key, entry);
  void promise.then(() => {
    if (entries.get(key) !== entry) return;
    if (ttl === 0) entries.delete(key);
    else entry.expiresAt = Date.now() + ttl;
  }, () => { if (entries.get(key) === entry) entries.delete(key); });
  return promise;
}
function imageKitMetadataKey(id: string, config: ReturnType<typeof imageKitConfig>) {
  return metadataKey(config.endpoint, config.privateKey, id);
}
function cloudinaryMetadataKey(key: string, config: ReturnType<typeof cloudinaryConfig>) {
  return metadataKey(config.cloudName, config.apiKey, config.apiSecret, key);
}
// Clear in-flight/cache entries around local deletion. Other warm instances
// have a strict TTL and every download still checks the Firestore record.
export function invalidateMaterialMetadata(data: Record<string, unknown>) {
  try {
    if (data.storageProvider === "imagekit") {
      const id = String(data.imagekitFileId || data.fileId || "");
      imageKitReads.delete(imageKitMetadataKey(id, imageKitConfig()));
    } else {
      cloudinaryReads.delete(cloudinaryMetadataKey(String(data.storageKey || ""), cloudinaryConfig()));
    }
  } catch { /* Missing configuration is handled by the authoritative storage call. */ }
}

export async function materialSource(data:Record<string,unknown>, options: { fresh?: boolean } = {}):Promise<{
  url:string; inlineUrl?:string; provider:"imagekit"|"cloudinary";
}> {
  const key=String(data.storageKey||"");
  if(data.storageProvider==="imagekit"){
    const id=String(data.imagekitFileId||data.fileId||"");
    if(!imageKitId.test(id)||!imageKitPath.test(key))throw new MaterialFileError("Course material file not found.",404);
    const config = imageKitConfig();
    const load = () => imageKitMaterial(id, config);
    const stored = await (options.fresh ? load() : reuseMetadata(imageKitReads, imageKitMetadataKey(id, config), 0, load));
    if(stored.path!==key||!stored.private)throw new MaterialFileError("Course material file not found.",404);
    const {privateKey,endpoint}=config;
    const relative=key.replace(/^\//,"");
    const expiry=Math.floor(Date.now()/1000)+5*60;
    const signature=createHmac("sha1",privateKey).update(relative+expiry).digest("hex");
    return {url:endpoint+"/"+relative+"?ik-t="+expiry+"&ik-s="+signature,provider:"imagekit"};
  }
  if(!cloudinaryPublicId.test(key))throw new MaterialFileError("Course material file not found.",404);
  const config = cloudinaryConfig();
  const load = () => cloudinaryMaterial(key, config);
  const assetId = await (options.fresh ? load() : reuseMetadata(cloudinaryReads, cloudinaryMetadataKey(key, config), CLOUDINARY_METADATA_TTL_MS, load));
  return {url:cloudinaryUrl(assetId,"attachment",config),inlineUrl:cloudinaryUrl(assetId,"inline",config),provider:"cloudinary"};
}
export const allowedMime:Record<string,string>={
  pdf:"application/pdf",doc:"application/msword",
  docx:"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ppt:"application/vnd.ms-powerpoint",pptx:"application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xls:"application/vnd.ms-excel",xlsx:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  jpg:"image/jpeg",jpeg:"image/jpeg",png:"image/png"
};
export function safeFileName(input:unknown){
  return String(input||"course-material").split(/[\\/]/).pop()!.replace(/\s*\|\s*/g," ")
    .replace(/[\u0000-\u001f\u007f]/g,"").trim().slice(0,240)||"course-material";
}
export function maxMaterialBytes():number {
  const setting=Number(process.env.COURSE_MATERIAL_MAX_FILE_BYTES);
  const maximum = 12.5 * 1024 * 1024;
  return Number.isSafeInteger(setting)&&setting>0?Math.min(setting,maximum):maximum;
}


/** Delete an owned material after independently verifying the storage object identity. */
export async function deleteStoredCourseMaterial(material:Record<string,unknown>):Promise<void> {
  invalidateMaterialMetadata(material);
  try {
    const source=await materialSource(material, { fresh: true });
    const key=String(material.storageKey||"");
    if(source.provider==="imagekit"){
      const id=String(material.imagekitFileId||material.fileId||"");
      if(!imageKitId.test(id)||!imageKitPath.test(key))
        throw new MaterialFileError("Course material file not found.",404);
      const {privateKey}=imageKitConfig();
      const response=await fetch("https://api.imagekit.io/v1/files/"+id,{
        method:"DELETE",
        headers:{Authorization:"Basic "+Buffer.from(privateKey+":").toString("base64")},
        cache:"no-store"
      });
      if(!response.ok&&response.status!==404)throw new MaterialFileError("Could not delete course material.",502);
      return;
    }
    if(!cloudinaryPublicId.test(key))
      throw new MaterialFileError("Course material file not found.",404);
    const config=cloudinaryConfig();
    const params={
      invalidate:"true",public_id:key,timestamp:String(Math.floor(Date.now()/1000))
    };
    const body=new URLSearchParams({...params,api_key:config.apiKey,signature:cloudinarySignature(params,config.apiSecret)});
    const response=await fetch("https://api.cloudinary.com/v1_1/"+
      encodeURIComponent(config.cloudName)+"/raw/authenticated/destroy",{
        method:"POST", headers:{
          Accept:"application/json","Content-Type":"application/x-www-form-urlencoded"
        },body:body.toString(),cache:"no-store"
      });
    if(!response.ok)throw new MaterialFileError("Could not delete course material.",502);
    const result=await response.json().catch(()=>({}));
    if(result.result!=="ok"&&result.result!=="not found")
      throw new MaterialFileError("Could not delete course material.",502);
  } finally { invalidateMaterialMetadata(material); }
}
