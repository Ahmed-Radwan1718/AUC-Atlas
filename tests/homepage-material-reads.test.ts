import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (name: string) => readFileSync(path.join(root, name), "utf8");
type Material = { id: string; data: Record<string, unknown> };
const docs: Material[] = [
  ...Array.from({ length: 180 }, (_, i) => ({
    id: "rejected-" + i,
    data: { status: "rejected", title: "Physics notes", courseCode: "PHYS 1011", createdAt: i + 200 }
  })),
  ...Array.from({ length: 125 }, (_, i) => ({
    id: "approved-" + i,
    data: { status: "approved", title: "Physics notes " + i, courseCode: "PHYS 1011", createdAt: i + 1 }
  }))
];

function harness(indexReady = true, shared = new Map<string, Promise<any>>()) {
  const sourceDocs = docs.map(row => ({ id: row.id, data: { ...row.data } }));
  let validationReads = 0;
  let authenticated = true;
  const calls: Array<{ status: string; field: string; limit: number }> = [];
  let materialDocumentReads = 0;
  let unfilteredQueries = 0;
  let sessionChecks = 0;
  const collection = {
    doc(id: string) { return { id }; },
    count() {
      return { get: async () => ({ data: () => ({ count: sourceDocs.length }) }) };
    },
    where(field: string, operator: string, status: string) {
      assert.equal(field, "status");
      assert.equal(operator, "==");
      return {
        count() {
          return { get: async () => ({
            data: () => ({ count: sourceDocs.filter(item => item.data.status === status).length })
          }) };
        },
        orderBy(sortField: string, direction: string) {
          assert.equal(sortField, "createdAt");
          assert.equal(direction, "desc");
          return {
            limit(limit: number) {
              calls.push({ status, field: sortField, limit });
              return {
                select(...fields: string[]) {
                  assert.ok(fields.includes("status"));
                  assert.ok(!fields.includes("uploaderUid"));
                  return this;
                },
                async get() {
                  if (!indexReady) throw Error("FAILED_PRECONDITION: missing composite index");
                  const rows = sourceDocs.filter(item => item.data.status === status)
                    .sort((a, b) => Number(b.data.createdAt) - Number(a.data.createdAt))
                    .slice(0, limit);
                  materialDocumentReads += rows.length;
                  return { docs: rows.map(item => ({
                    id: item.id,
                    data: () => ({ ...item.data })
                  })) };
                }
              };
            }
          };
        }
      };
    },
    orderBy(_field: string, _direction: string) {
      unfilteredQueries += 1;
      throw Error("Unfiltered material query is forbidden in this test");
    }
  };
  const exportsObj: { exports: Record<string, any> } = { exports: {} };
  const source = ts.transpileModule(read("app/api/search-materials/route.ts"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
    }).outputText;
  const json = (body: any, opts?: { status?: number; headers?: Record<string, string> }) =>
    ({ body, status: opts?.status || 200, headers: opts?.headers || {} });
  vm.runInNewContext(source, {
    module: exportsObj, exports: exportsObj.exports,
    Date, Promise, Map, Set, Number, process: { env: {} },
    require(name: string) {
      if (name === "next/server") return { NextResponse: { json } };
      if (name === "../../../server/sharedReadCache") return { MATERIAL_SEARCH_TAG: "materials" };
      if (name === "next/cache") return { unstable_cache(fn: () => Promise<any>, keys: string[], options: any) {
        assert.equal(options.revalidate, 30);
        assert.ok(options.tags.includes("materials"));
        const key = keys.join(":");
        return () => {
          if (!shared.has(key)) {
            const pending = fn();
            shared.set(key, pending);
            void pending.catch(() => { if (shared.get(key) === pending) shared.delete(key); });
          }
          return shared.get(key);
        };
      } };
      if (name === "../../../server/firebase") return {
        firestore: () => ({ collection: (key: string) => {
          assert.equal(key, "courseMaterials");
          return collection;
        }, getAll: async (...refs: any[]) => {
          const options = refs.pop();
          assert.equal(options.fieldMask.join(","), "status");
          validationReads += refs.length;
          return refs.reverse().map(ref => {
            const row = sourceDocs.find(item => item.id === ref.id);
            return { id: ref.id, exists: Boolean(row), get: (field: string) => row?.data[field] };
          });
        } }),
        firebaseAuth: () => ({ getUser: async () => ({
          email: "student@aucegypt.edu", emailVerified: true
        }) })
      };
      if (name === "../../../server/session") return {
        optionalSessionUser: async () => {
          sessionChecks += 1;
          return authenticated ? { uid: "student", email: "student@aucegypt.edu", verifiedUserRecord: { email: "student@aucegypt.edu", emailVerified: true } } : null;
        }
      };
      if (name === "../../../server/security") return {
        consumeRateLimit: async () => {},
        RateLimitError: class RateLimitError extends Error {}
      };
      throw Error("Unexpected import " + name);
    }
  });
  return {
    get: async (query = "") => exportsObj.exports.GET({
      nextUrl: { searchParams: new URLSearchParams(query) }
    }),
    setAuthenticated(value: boolean) { authenticated = value; },
    reject(id: string) { const row = sourceDocs.find(item => item.id === id); if(row) row.data.status = "rejected"; },
    get validationReads() { return validationReads; },
    get reads() { return materialDocumentReads; },
    get calls() { return calls; },
    get unfilteredQueries() { return unfilteredQueries; },
    get sessionChecks() { return sessionChecks; }
  };
}

test("material search only queries approved materials, and reuses shared data cache", async () => {
  const app = harness();
  const first = await app.get("q=physics");
  const second = await app.get("q=physics");
  assert.equal(first.status, 200);
  assert.equal(first.body.materials.length, 20);
  assert.equal(second.status, 200);
  assert.equal(app.reads, 100);
  assert.equal(app.validationReads, 40);
  assert.equal(app.sessionChecks, 2);
  assert.deepEqual(app.calls.map(call => ({ ...call })), [
    { status: "approved", field: "createdAt", limit: 100 }
  ]);
  assert.equal(app.unfilteredQueries, 0);
});

test("material search cannot silently run a 100-document unfiltered fallback", async () => {
  const app = harness(false);
  const response = await app.get("q=physics");
  assert.equal(response.status, 500);
  assert.equal(app.reads, 0);
  assert.equal(app.unfilteredQueries, 0);
});

test("separate instances reuse the search index but still validate approval and authentication", async () => {
  const shared = new Map<string, Promise<any>>();
  const first = harness(true, shared);
  const second = harness(true, shared);
  const initial = await first.get("q=physics");
  assert.equal(initial.status, 200);
  const removed = initial.body.materials[0].id;
  second.reject(removed);
  const next = await second.get("q=physics");
  assert.equal(next.status, 200);
  assert.equal(second.reads, 0);
  assert.equal(next.body.materials.length, 20);
  assert.ok(!next.body.materials.some((row: any) => row.id === removed));
  assert.equal(second.validationReads, 21);
  second.setAuthenticated(false);
  const guest = await second.get("q=physics");
  assert.equal(guest.body.materialsLocked, true);
  assert.equal(second.validationReads, 21);
});
