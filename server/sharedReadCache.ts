import { revalidateTag } from "next/cache";

// Tags are shared by all routes in this Next.js deployment. Never include
// user-specific payloads, authentication, or authorization decisions.
export const PROFESSOR_RATINGS_TAG = "atlas-professor-ratings-v1";
export const MATERIAL_SEARCH_TAG = "atlas-material-search-v1";

export function invalidateSharedRead(tag: typeof PROFESSOR_RATINGS_TAG | typeof MATERIAL_SEARCH_TAG) {
  // The database mutation has already committed. A cache service failure
  // must not misreport a successful mutation as a failure or prompt retries.
  try { revalidateTag(tag); }
  catch (error) { console.error("Shared read cache invalidation failed", tag, error); }
}
