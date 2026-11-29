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
