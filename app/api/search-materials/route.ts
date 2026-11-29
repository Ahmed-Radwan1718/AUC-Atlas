import { NextRequest, NextResponse } from "next/server";
import type { DocumentData } from "firebase-admin/firestore";
import { unstable_cache } from "next/cache";
import { MATERIAL_SEARCH_TAG } from "../../../server/sharedReadCache";
import { firestore } from "../../../server/firebase";
import { optionalSessionUser } from "../../../server/session";
import { consumeRateLimit, RateLimitError } from "../../../server/security";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type IndexedMaterial = { id: string; data: DocumentData; createdAtMillis: number };
const searchFields = ["status", "title", "courseCode", "courseTitle", "professor", "semester",
  "materialType", "type", "category", "fileName", "createdAt", "createdAtIso"] as const;
function clean(value: unknown, length: number): string {
  return String(value || "").trim().replace(/\s+/g, " ").slice(0, length);
}
function normalize(value: unknown) {
  return clean(value, 500).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}
function timestampMillis(value: unknown): number {
  if (!value) return 0;
  if (typeof value === "object" && "toMillis" in value && typeof value.toMillis === "function") return value.toMillis() as number;
  if (typeof value === "object" && "seconds" in value && typeof value.seconds === "number") return value.seconds * 1000;
  const parsed = new Date(value as string).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}
function scoreMaterial(query: string, data: DocumentData) {
  const q = normalize(query);
  const terms = q.split(/\s+/).filter(Boolean);
  const title = normalize(data.title);
  const code = normalize(data.courseCode);
  const text = normalize([data.title, data.courseCode, data.courseTitle, data.professor,
    data.semester, data.materialType || data.type || data.category, data.fileName].join(" "));
  if (!terms.length || !terms.every(term => text.includes(term))) return -1;
  let score = title === q ? 500 : title.startsWith(q) ? 300 : title.includes(q) ? 180 : 0;
  if (code === q) score += 260;
  else if (code.startsWith(q)) score += 140;
  if (text.includes(q)) score += 80;
  return score;
}
async function readMaterialIndex(): Promise<IndexedMaterial[]> {
  const collection = firestore().collection("courseMaterials");
  // Use the same composite index as homepage previews. If it is unavailable,
  // surface the query failure instead of reading unfiltered materials.
  const snapshot = await collection.where("status", "==", "approved")
    .orderBy("createdAt", "desc").limit(100).select(...searchFields).get();
  const materials: IndexedMaterial[] = snapshot.docs.flatMap(doc => {
    const data = doc.data();
    if (clean(data.status, 40).toLowerCase() !== "approved") return [];
    // Store JSON-safe search metadata only, never storage credentials or uploader IDs.
    const projected = Object.fromEntries(searchFields.filter(field => field !== "createdAt" && field !== "createdAtIso")
      .map(field => [field, String(data[field] ?? "")]));
    return [{ id: doc.id, data: projected, createdAtMillis: timestampMillis(data.createdAt || data.createdAtIso) }];
  });
  return materials;
}
const materialIndex = unstable_cache(
  readMaterialIndex,
  ["atlas-approved-material-search-v1", process.env.FIREBASE_PROJECT_ID || "", process.env.VERCEL_ENV || ""],
  { tags: [MATERIAL_SEARCH_TAG], revalidate: 30 }
);

// A cached index is only a candidate list. A fresh, projected batch read
// protects against deletion/rejection even during cache invalidation races.
// Keep ranking and the original 100-candidate search scope unchanged.
async function currentApprovedMatches(ranked: (IndexedMaterial & { score: number })[]) {
  const db = firestore(), collection = db.collection("courseMaterials");
  const matches: (IndexedMaterial & { score: number })[] = [];
  for (let start = 0; start < ranked.length && matches.length < 20;) {
    const batch = ranked.slice(start, start + (20 - matches.length));
    start += batch.length;
    const docs = await db.getAll(...batch.map(item => collection.doc(item.id)), { fieldMask: ["status"] });
    const approved = new Set(docs.filter(doc => doc.exists && doc.get("status") === "approved").map(doc => doc.id));
    matches.push(...batch.filter(item => approved.has(item.id)));
  }
  return matches;
}
export async function GET(request: NextRequest) {
  const query = clean(request.nextUrl.searchParams.get("q"), 100);
  const headers = { "Cache-Control": "no-store" };
  if (query.length < 2) return NextResponse.json({ materials: [], materialsLocked: false }, { headers });
  try {
    const decoded = await optionalSessionUser(request);
    if (!decoded?.uid) return NextResponse.json({ materials: [], materialsLocked: true }, { headers });
    const user = decoded.verifiedUserRecord;
    const email = String(user.email || decoded.email || "").trim().toLowerCase();
    if (!user.emailVerified || !email.endsWith("@aucegypt.edu")) {
      return NextResponse.json({ materials: [], materialsLocked: true }, { headers });
    }
    await consumeRateLimit({
      scope: "material-search-user", identifier: decoded.uid,
      maxAttempts: 20, windowMs: 60 * 1000,
      message: "Too many material searches. Please try again shortly."
    });
    const indexed = await materialIndex();
    const ranked = indexed.map(item => ({ ...item, score: scoreMaterial(query, item.data) }))
      .filter(item => item.score >= 0)
      .sort((a,b) => b.score - a.score || b.createdAtMillis - a.createdAtMillis);
    const scored = (await currentApprovedMatches(ranked)).map(item => ({
        id: item.id, title: clean(item.data.title || "Course material", 160),
        courseCode: clean(item.data.courseCode, 40).toUpperCase(),
        courseTitle: clean(item.data.courseTitle, 160),
        professor: clean(item.data.professor, 120),
        semester: clean(item.data.semester, 80),
        materialType: clean(item.data.materialType || item.data.type || item.data.category || "Material", 80),
        score: item.score
      }));
    return NextResponse.json({ materials: scored, materialsLocked: false }, { headers });
  } catch (error) {
    const status = error instanceof RateLimitError ? 429 : 500;
    return NextResponse.json({ error: error instanceof Error ? error.message : "Could not search course materials." },
      { status, headers: { ...headers, ...(error instanceof RateLimitError ? { "Retry-After": String(error.retryAfterSeconds) } : {}) } });
  }
}
