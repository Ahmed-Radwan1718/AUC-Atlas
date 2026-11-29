import { NextRequest, NextResponse } from "next/server";
import { firestore } from "../../../server/firebase";
import { optionalSessionUser } from "../../../server/session";
import { verifiedMaterialUser, MaterialUploadError } from "../../../server/materialUpload";
import { materialSource, MaterialFileError, allowedMime, maxMaterialBytes, safeFileName } from "../../../server/materialFiles";
import { consumeRateLimit, RateLimitError } from "../../../server/security";

export const runtime="nodejs";
export const dynamic="force-dynamic";

const jsonHeaders={"Cache-Control":"private, no-store, max-age=0","X-Content-Type-Options":"nosniff"};
// Native PDF viewers can request only the bytes needed for the visible pages.
// Support one bounded byte range, never forward arbitrary browser headers.
function requestedRange(request: NextRequest): string | undefined {
  // No validators are exposed by this endpoint; conditional ranges must use a full response.
  if (request.headers.has("if-range")) return;
  const raw = request.headers.get("range")?.trim() || "";
  const match = /^bytes=(\d{0,15})-(\d{0,15})$/.exec(raw);
  if (!match || (!match[1] && !match[2])) return;
  if (match[1] && match[2] && Number(match[1]) > Number(match[2])) return;
  if (!match[1] && Number(match[2]) === 0) return;
  return raw;
}
function parseContentRange(value: string | null) {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(value || "");
  if (!match) return null;
  const [start, end, total] = match.slice(1).map(Number);
  if (![start,end,total].every(Number.isSafeInteger) || start < 0 || end < start || total <= end) return null;
  return { start, end, total, length: end - start + 1 };
}
function matchesRange(range: string, part: NonNullable<ReturnType<typeof parseContentRange>>) {
  const [first,last] = range.slice(6).split("-");
  if (!first) return part.start === Math.max(0,part.total-Number(last)) && part.end === part.total-1;
  return part.start === Number(first) &&
    part.end === (last ? Math.min(Number(last),part.total-1) : part.total-1);
}
async function discard(response: Response) {
  try { await response.body?.cancel(); } catch {}
}
function limitStream(body: ReadableStream<Uint8Array>, maximum: number) {
  let streamed = 0;
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      streamed += chunk.byteLength;
      if (streamed > maximum) { controller.error(new Error("Course material exceeds preview limit")); return; }
      controller.enqueue(chunk);
    }
  }));
}
export async function GET(request:NextRequest){
  const user=await optionalSessionUser(request);
  if(!user)return NextResponse.json({error:"Sign in to access course files."},{status:401,headers:jsonHeaders});
  try {
    await verifiedMaterialUser(user, { record: user.verifiedUserRecord, includeProfile: false });
    await consumeRateLimit({
      scope:"course-material-download-user",identifier:user.uid,
      maxAttempts:120,windowMs:10*60*1000,
      message:"Too many course-material requests. Please try again later."
    });
    const id=String(request.nextUrl.searchParams.get("id")||"").trim();
    if(!/^[A-Za-z0-9_-]{1,160}$/.test(id))
      return NextResponse.json({error:"Invalid course material."},{status:400,headers:jsonHeaders});
    const doc=await firestore().collection("courseMaterials").doc(id).get();
    const data=doc.data()||{};
    if(!doc.exists || data.status==="rejected")
      return NextResponse.json({error:"Course material not found."},{status:404,headers:jsonHeaders});
    const fileName=safeFileName(data.fileName||"course-material");
    const ext=(fileName.match(/\.([a-z0-9]+)$/i)?.[1]||"").toLowerCase();
    const recordMime=String(data.fileType||"").split(";")[0].trim().toLowerCase();
    const mime=recordMime===allowedMime[ext]?recordMime:(allowedMime[ext]||"application/octet-stream");
    const disposition=String(request.nextUrl.searchParams.get("disposition")||"").trim().toLowerCase();
    const src=await materialSource(data);
    if(disposition==="office-url"){
      if(!["doc","docx","ppt","pptx","xls","xlsx"].includes(ext))
        return NextResponse.json({error:"Office preview is not supported for this file."},{status:400,headers:jsonHeaders});
      return NextResponse.json({url:src.inlineUrl||src.url},{headers:jsonHeaders});
    }
    const inline=disposition==="inline";
    if(!inline){
      const target=new URL(src.url);
      if(src.provider==="imagekit")target.searchParams.set("ik-attachment","true");
      const redirect=NextResponse.redirect(target.toString(),302);
      redirect.headers.set("Cache-Control","private, no-store, max-age=0");
      redirect.headers.set("X-Content-Type-Options","nosniff");
      return redirect;
    }
    const target=src.inlineUrl||src.url;
    const range=requestedRange(request);
    const read = (partial?: string) => fetch(target, {
      redirect:"follow",cache:"no-store",signal:request.signal,
      headers:{"Accept-Encoding":"identity",...(partial?{Range:partial}:{})}
    });
    let upstream=await read(range);
    let part=upstream.status===206?parseContentRange(upstream.headers.get("content-range")):null;
    const identity = (response: Response) => {
      const encoding = response.headers.get("content-encoding");
      return !encoding || encoding.toLowerCase() === "identity";
    };
    // If a provider does not support ranges correctly, retain the original
    // full-file viewer behavior rather than emit an invalid partial response.
    if (upstream.status===206 && (!range || !part || !matchesRange(range,part) || !identity(upstream))) {
      await discard(upstream);
      upstream=await read();
      part=null;
    }
    if (range && upstream.status===416) {
      const total = /^bytes \*\/(\d+)$/.exec(upstream.headers.get("content-range")||"");
      const size = total ? Number(total[1]) : NaN;
      await discard(upstream);
      const first = range.slice(6).split("-")[0];
      if (Number.isSafeInteger(size) && size >= 0 && (size === 0 || (first && Number(first) >= size))) {
        if (size>maxMaterialBytes())
          return NextResponse.json({error:"Course material is too large to preview."},{status:413,headers:jsonHeaders});
        return new NextResponse(null,{status:416,headers:{...jsonHeaders,"Content-Range":"bytes */"+size}});
      }
      // Some providers return 416 for any range. Retry once without a range.
      upstream=await read();
      part=null;
    }
    if(!upstream.ok||!upstream.body||(upstream.status!==200&&upstream.status!==206)||
        (upstream.status===206&&!part)) {
      await discard(upstream);
      return NextResponse.json({error:"Could not load course material."},{status:502,headers:jsonHeaders});
    }
    const lengthHeader=upstream.headers.get("content-length");
    const bytes=lengthHeader===null?0:Number(lengthHeader);
    const max=maxMaterialBytes();
    if((part?part.total:bytes)>max) {
      await discard(upstream);
      return NextResponse.json({error:"Course material is too large to preview."},{status:413,headers:jsonHeaders});
    }
    if(part && lengthHeader!==null && bytes!==part.length) {
      await discard(upstream);
      return NextResponse.json({error:"Could not load course material."},{status:502,headers:jsonHeaders});
    }
    const ascii=fileName.replace(/[^\x20-\x7e]/g,"_").replace(/["\\]/g,"_");
    const headers=new Headers(jsonHeaders);
    headers.set("Content-Type",mime);
    headers.set("Content-Disposition","inline; filename=\""+ascii+"\"; filename*=UTF-8''"+encodeURIComponent(fileName));
    if(part) {
      headers.set("Content-Range","bytes "+part.start+"-"+part.end+"/"+part.total);
      headers.set("Accept-Ranges","bytes");
      headers.set("Content-Length",String(part.length));
    } else if(identity(upstream)) {
      if(upstream.headers.get("accept-ranges")?.toLowerCase()==="bytes")headers.set("Accept-Ranges","bytes");
      if(Number.isSafeInteger(bytes)&&bytes>0)headers.set("Content-Length",String(bytes));
    }
    // Streaming preserves backpressure and cancellation; enforce the cap even
    // if upstream has no Content-Length or fetch decompresses the response.
    return new NextResponse(limitStream(upstream.body,part?part.length:max),{status:part?206:200,headers});
  }catch(error){
    const code=error instanceof MaterialUploadError||error instanceof MaterialFileError?
      error.statusCode:error instanceof RateLimitError?429:502;
    const status=[400,401,403,404,413,429].includes(code)?code:502;
    return NextResponse.json({error:status===401?"Sign in to access course files.":
      status===403?"Verify your AUC email to access course files.":
      status===404?"Course material not found.":
      status===429?"Too many requests. Please try again later.":"Could not load course material."},{
      status,headers:{...jsonHeaders,...(error instanceof RateLimitError?{"Retry-After":String(error.retryAfterSeconds)}:{})}
    });
  }
}
