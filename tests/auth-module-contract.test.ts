import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import vm from "node:vm";

const authDirectory = fileURLToPath(new URL("../server/auth-legacy/", import.meta.url));

function typescriptFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const location = path.join(directory, entry.name);
    if (entry.isDirectory()) return typescriptFiles(location);
    return entry.isFile() && location.endsWith(".ts") ? [location] : [];
  });
}

test("Firebase Admin default export is imported correctly throughout authentication", () => {
  const firebaseSource = readFileSync(path.join(authDirectory, "_lib/firebaseAdmin.ts"), "utf8");
  assert.match(firebaseSource, /export\s+default\s+admin\s*;/);

  let importCount = 0;
  for (const filename of typescriptFiles(authDirectory)) {
    const source = ts.createSourceFile(
      filename, readFileSync(filename, "utf8"), ts.ScriptTarget.Latest, true
    );

    function visit(node: ts.Node): void {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "require" &&
        node.arguments.length === 1 &&
        ts.isStringLiteral(node.arguments[0]) &&
        /(?:^|\/)firebaseAdmin(?:\.ts)?$/.test(node.arguments[0].text)
      ) {
        importCount += 1;
        assert.ok(
          ts.isPropertyAccessExpression(node.parent) &&
            node.parent.expression === node &&
            node.parent.name.text === "default",
          filename + " must access the Firebase Admin default export"
        );
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  assert.ok(importCount >= 4, "Expected Firebase Admin to be imported by backend modules");
});


test("session verification reuses only the current request's authoritative user record", async () => {
  const source = ts.transpileModule(
    readFileSync(new URL("../server/session.ts", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }
  ).outputText;
  const module = { exports: {} as Record<string, any> };
  const token = { uid: "student", email: "student@aucegypt.edu" };
  let record = { uid: token.uid, email: token.email, emailVerified: true, disabled: false };
  let authReads = 0, sessionReads = 0, sessionWrites = 0, verifications = 0;
  let revoked = false, tokenRevoked = false;
  let lastSeenAt = new Date();
  let transactionQueue = Promise.resolve();
  const verify = async (_value: string, checkRevoked: boolean) => {
    assert.equal(checkRevoked, true);
    verifications++;
    if (tokenRevoked) throw Error("revoked token");
    return token;
  };
  const sessionId = "a".repeat(64);
  const ref = {
    async get() {
      sessionReads++;
      return { exists: true, data: () => ({
        uid: token.uid, sessionId, expiresAt: new Date(Date.now() + 60000),
        lastSeenAt, revokedAt: revoked ? new Date() : null
      }) };
    },
    async set() { sessionWrites++; }
  };
  const db = { collection: (_name: string) => ({ doc: (_uid: string) => ({
    collection: (_name: string) => ({ doc: (_hash: string) => ref })
  }) }), runTransaction(callback: any) {
    const result = transactionQueue.then(() => callback({
      get: () => ref.get(),
      update: (_ref: any, data: any) => { sessionWrites++; lastSeenAt = data.lastSeenAt; }
    }));
    transactionQueue = result.then(() => undefined, () => undefined);
    return result;
  } };
  vm.runInNewContext(source, {
    module, exports: module.exports, Date, process: { env: {} },
    require(id: string) {
      if (id === "firebase-admin/firestore") return { Timestamp: class Timestamp {}, FieldValue: { serverTimestamp: () => new Date() } };
      if (id === "./firebase") return {
        firebaseAuth: () => ({ verifySessionCookie: verify, verifyIdToken: verify,
          getUser: async () => { authReads++; return record; } }),
        firestore: () => db
      };
      if (id === "./security") return { sessionHash: () => sessionId };
      if (id === "./professorEmails") return { isProfessorEmail: () => false };
      throw Error("Unexpected import " + id);
    }
  });
  const request = { cookies: { get: (name: string) => ({
    value: name.endsWith("_id") ? sessionId : "test-session"
  }) } };
  const first = await module.exports.optionalSessionUser(request);
  assert.ok(first);
  assert.equal(first.verifiedUserRecord, record);
  assert.equal(authReads, 1);
  assert.equal(sessionReads, 1);
  assert.equal(sessionWrites, 0);
  assert.ok(!Object.keys(first).includes("verifiedUserRecord"));
  assert.ok(!JSON.stringify(first).includes("verifiedUserRecord"));
  assert.ok(!("verifiedUserRecord" in token));
  record = { ...record };
  const second = await module.exports.optionalSessionUser(request);
  assert.notEqual(first, second);
  assert.equal(second.verifiedUserRecord, record);
  assert.equal(authReads, 2);
  assert.equal(verifications, 2);
  lastSeenAt = new Date(Date.now() - 10 * 60 * 1000);
  const simultaneous = await Promise.all([module.exports.optionalSessionUser(request), module.exports.optionalSessionUser(request)]);
  assert.ok(simultaneous.every(Boolean));
  assert.equal(sessionWrites, 1, "simultaneous stale sessions must touch only once");
  revoked = true;
  assert.equal(await module.exports.optionalSessionUser(request), null);
  revoked = false;
  record = { ...record, emailVerified: false };
  assert.equal(await module.exports.optionalSessionUser(request), null);
  tokenRevoked = true;
  const before = authReads;
  assert.equal(await module.exports.optionalSessionUser(request), null);
  assert.equal(authReads, before);
});


test("admin dashboard batches profile reads and preserves the full legacy-compatible lists", async () => {
  const source = ts.transpileModule(
    readFileSync(new URL("../server/auth-legacy/routes/admin.ts", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }
  ).outputText;
  const module = { exports: {} as Record<string, any> };
  const records = Array.from({length: 205}, (_,i) => ({
    uid: "user-" + i, email: "student" + i + "@aucegypt.edu",
    displayName: "Auth name " + i, disabled: i === 2, emailVerified: true,
    customClaims: i === 3 ? { admin: true } : {},
    metadata: { creationTime: new Date(2026, 0, 1, 0, i).toISOString() }
  }));
  const profiles = new Map([
    ["user-1", { fullName: "Profile name", major: "Engineering", aucIdLookupKey: "900123456" }],
    ["user-2", { moderation: { reason: "Test reason" } }]
  ]);
  const rows: Record<string, any[]> = {
    professorReviews: [
      { id: "legacy-review", courseTaken: "MATH 2010", authorUserId: "user-1", studentNote: "Legacy note", createdAtIso: "2026-01-01T00:00:00Z" }
    ],
    courseMaterials: [
      { id: "legacy-material", category: "Notes", fileName: "notes.pdf", uploaderUid: "user-1" },
      { id: "rejected-material", status: "rejected" }
    ],
    contentReports: [{ id: "report", status: "open", targetSnapshot: { title: "Test title" } }]
  };
  let batches: number[] = [], authCalls = 0, allowed = true, fullReads = 0, sessionCounts = 0;
  const masks: Record<string, string[]> = {};
  function collection(name: string, condition?: [string, unknown]): any {
    const selected = () => (rows[name] || []).filter(row => !condition || row[condition[0]] === condition[1]);
    return {
      doc(id: string) { return {
        id, async get() { return { exists: profiles.has(id), data: () => profiles.get(id) }; },
        collection(sub: string) {
          assert.equal(sub, "sessions");
          return { count: () => ({ get: async () => { sessionCounts++; return { data: () => ({ count: 12 }) }; } }) };
        }
      }; },
      where(field: string, op: string, value: unknown) { assert.equal(op, "=="); return collection(name, [field,value]); },
      limit() { return this; },
      count() { return { get: async () => ({ data: () => ({ count: selected().length }) }) }; },
      select(...fields: string[]) {
        masks[name] = fields;
        return { get: async () => ({ docs: selected().map(row => ({
          id: row.id, data: () => Object.fromEntries(fields.filter(key => key in row).map(key => [key,row[key]]))
        })) }) };
      },
      async get() { fullReads++; throw Error("Unprojected collection read"); }
    };
  }
  const db = {
    collection,
    async getAll(...args: any[]) {
      const options = args.pop();
      assert.ok(options.fieldMask.includes("aucIdLookupKey"));
      assert.ok(options.fieldMask.includes("moderation.reason"));
      batches.push(args.length);
      // BatchGet does not promise the original order, and profiles may be missing.
      return args.reverse().map(ref => ({
        id: ref.id, exists: profiles.has(ref.id), data: () => profiles.get(ref.id)
      }));
    }
  };
  vm.runInNewContext(source, {
    module, exports: module.exports, process: { env: {} },
    require(id: string) {
      if (id.endsWith("/firebaseAdmin")) return { default: {
        firestore: () => db,
        auth: () => ({
          async listUsers(_limit: number, token?: string) {
            return token ? { users: records.slice(100) } : { users: records.slice(0,100), pageToken: "next" };
          },
          async getUser(uid: string) { authCalls++; return records.find(row => row.uid === uid); }
        })
      } };
      if (id.endsWith("/adminHelpers")) return {
        ensureAdminUser: async () => ({ uid: "user-0", email: records[0].email }),
        requireFreshAdminAccess: async () => {
          if (!allowed) throw Object.assign(Error("Forbidden"), { statusCode: 403 });
        },
        isAdminUid: async (uid: string, record: any) => {
          assert.equal(record.uid, uid); return record.customClaims.admin === true;
        }
      };
      if (id.endsWith("/courseMaterialStorage")) return {};
      throw Error("Unexpected import " + id);
    }
  });
  async function call(method: string, section: string, body: any = {}) {
    let status = 200, result: any;
    const res = { setHeader() {}, status(code: number) { status = code; return this; },
      json(value: any) { result = value; return this; } };
    await module.exports.default({ method, query: { section }, body },res);
    assert.equal(status, allowed ? 200 : 403);
    return result;
  }
  const users = await call("GET","users");
  assert.deepEqual(batches,[100,100,5]);
  assert.equal(users.users.length,205);
  assert.equal(users.stats.bannedUsers,1);
  assert.equal(users.stats.materials,1);
  assert.equal(users.users[0].uid,"user-204");
  assert.equal(users.users.find((u: any)=>u.uid==="user-1").displayName,"Profile name");
  assert.equal(users.users.find((u: any)=>u.uid==="user-2").banReason,"Test reason");
  assert.equal(users.users.find((u: any)=>u.uid==="user-3").isAdmin,true);
  assert.equal(users.users.find((u: any)=>u.uid==="user-4").displayName,"Auth name 4");
  const reviews = await call("GET","reviews");
  assert.equal(reviews.reviews[0].courseCode,"MATH 2010");
  assert.equal(reviews.reviews[0].authorUid,"user-1");
  const materials = await call("GET","materials");
  assert.equal(materials.materials.length,1);
  assert.equal(materials.materials[0].materialType,"Notes");
  const reports = await call("GET","reports");
  assert.equal(reports.reports[0].targetSnapshot.title,"Test title");
  assert.ok(masks.professorReviews.includes("createdAtIso"));
  assert.ok(masks.courseMaterials.includes("category"));
  const lookup = await call("POST","users",{action:"lookupUser",uid:"user-3"});
  assert.equal(lookup.user.activeSessionRecords,12);
  assert.equal(lookup.user.isAdmin,true);
  assert.equal(authCalls,1);
  assert.equal(sessionCounts,1);
  assert.equal(fullReads,0);
  allowed = false;
  await call("GET","users");
  assert.equal(batches.length,3);
});
