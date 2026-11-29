// Client-only, bounded memory cache for non-security UI reads.
// No HTTP cache, localStorage payloads, or cross-user server cache.
type SharedUrl = "/api/me" | "/api/academic-progress" | "/api/semester-plan" | "/api/profile-onboarding";
type SharedRead = { response: Response; data: unknown };
type Pending = { controller: AbortController; promise: Promise<SharedRead> };
type Cached = { value: SharedRead; expiresAt: number; uid: string; timer?: number };
const ttl: Record<SharedUrl, number> = {
  "/api/me": 10_000,
  "/api/academic-progress": 15_000,
  "/api/semester-plan": 15_000,
  "/api/profile-onboarding": 10_000
};
const pending = new Map<SharedUrl, Pending>();
const settled = new Map<SharedUrl, Cached>();
let uid = "";
let transitioning = false;
let listening = false;
let epoch = 0;
const signalKey = "auc-atlas-cache-invalidation";

function drop(url: SharedUrl) {
  const item = settled.get(url);
  if (item?.timer !== undefined && typeof window !== "undefined") window.clearTimeout(item.timer);
  settled.delete(url);
}
function clearSettled() {
  for (const url of settled.keys()) drop(url);
}
function clearSession() {
  epoch++;
  uid = "";
  clearSettled();
  for (const entry of pending.values()) entry.controller.abort();
  pending.clear();
}
export function cancelSharedHomepageReads() { clearSession(); }

function publish(kind: string) {
  if (typeof window === "undefined") return;
  // Only a change notification, never account information or cached data.
  try { window.localStorage.setItem(signalKey, JSON.stringify({ kind, nonce: Date.now() + ":" + Math.random() })); } catch {}
}
export function beginSharedSessionTransition() {
  transitioning = true;
  clearSession();
  publish("session");
}
export function endSharedSessionTransition() {
  clearSession();
  transitioning = false;
  publish("session");
}
export function invalidateSharedHomepageReads(...urls: SharedUrl[]) {
  for (const url of urls) {
    drop(url);
    // The existing consumer can finish; its result cannot refill the cache.
    pending.delete(url);
  }
  publish("data");
}
function installListeners() {
  if (listening || typeof window === "undefined" || typeof document === "undefined") return;
  listening = true;
  window.addEventListener("storage", event => {
    if (event.key === signalKey) {
      try {
        if (JSON.parse(event.newValue || "{}").kind === "data") {
          clearSettled();
          pending.clear();
          return;
        }
      } catch {}
      clearSession();
    } else if (event.key === null || event.key === "auc-atlas-signed-in" || event.key === "aucAtlasSignedIn") {
      clearSession();
    }
  });
  window.addEventListener("pagehide", clearSession);
  window.addEventListener("pageshow", event => { if (event.persisted) clearSession(); });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      clearSettled();
      // Do not interrupt an existing view's request merely because a tab is hidden.
      // Detached requests cannot populate the cache after the tab becomes visible.
      pending.clear();
    }
  });
}
function visible() { return typeof document === "undefined" || document.visibilityState !== "hidden"; }
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function copy(value: SharedRead): SharedRead {
  return { response: value.response, data: JSON.parse(JSON.stringify(value.data)) };
}
function projectAccount(data: unknown) {
  const account = record(data), user = record(account.user);
  // These are the only account fields consumed by the shared UI readers.
  // Full account and security panels continue to fetch /api/me independently.
  return { signedIn: account.signedIn === true, user: account.signedIn === true && account.user ? {
    uid: user.uid, major: user.major, enrollmentTerm: user.enrollmentTerm,
    photoURL: user.photoURL, isAdmin: user.isAdmin
  } : null };
}
export function readSharedHomepageJson<T>(url: SharedUrl): Promise<{ response: Response; data: T }> {
  installListeners();
  if (transitioning) return Promise.reject(new Error("Account read cancelled"));
  const cached = settled.get(url);
  if (cached && uid && cached.uid === uid && cached.expiresAt > Date.now() && visible())
    return Promise.resolve(copy(cached.value)) as Promise<{ response: Response; data: T }>;
  if (cached) drop(url);
  const existing = pending.get(url);
  if (existing) return existing.promise as Promise<{ response: Response; data: T }>;
  const controller = new AbortController();
  const requestEpoch = epoch;
  const startedUid = uid;
  let entry: Pending | undefined;
  const promise = (async () => {
    const response = await fetch(url, {
      credentials: "same-origin", cache: "no-store", signal: controller.signal,
      headers: { Accept: "application/json" }
    });
    const raw: unknown = await response.json().catch(() => ({}));
    if (controller.signal.aborted || requestEpoch !== epoch) throw new Error("Account read cancelled");
    const current = entry !== undefined && pending.get(url) === entry;
    if (current && (response.status === 401 || response.status === 403 ||
        (url === "/api/me" && record(raw).signedIn !== true))) {
      // A failed authoritative read must not leave older private data available.
      const hadIdentity = Boolean(uid);
      uid = "";
      clearSettled();
      // A guest planner response can race the initial /api/me read. Do not
      // cancel that identity check before it has ever established a session.
      if (hadIdentity || url === "/api/me") {
        for (const [key, other] of pending) if (key !== url) { other.controller.abort(); pending.delete(key); }
      }
    }
    const data = url === "/api/me" ? projectAccount(raw) : raw;
    if (current && url === "/api/me" && response.ok) {
      const nextUid = record(record(data).user).uid;
      const next = typeof nextUid === "string" ? nextUid : "";
      if (uid && uid !== next) {
        clearSettled();
        for (const [key, other] of pending) if (key !== url) { other.controller.abort(); pending.delete(key); }
      }
      uid = next;
    }
    const value = { response, data };
    if (current && response.ok && uid && visible() && !transitioning &&
        (url === "/api/me" || (startedUid === uid && record(data).signedIn !== false))) {
      const item: Cached = { value: copy(value), expiresAt: Date.now() + ttl[url], uid };
      if (typeof window !== "undefined") item.timer = window.setTimeout(() => {
        if (settled.get(url) === item) drop(url);
      }, ttl[url]);
      settled.set(url, item);
    }
    return value;
  })();
  entry = { controller, promise };
  pending.set(url, entry);
  const release = () => { if (pending.get(url) === entry) pending.delete(url); };
  void promise.then(release, release);
  return promise as Promise<{ response: Response; data: T }>;
}

export type HomepageAccount = { signedIn?: boolean; user?: { uid?: string; major?: string; enrollmentTerm?: string } };
export type HomepageProgress = { degreeProgress?: { major?: string; completedKeys?: string[] } | null };
