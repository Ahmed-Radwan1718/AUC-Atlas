import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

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


// Regression: reuse the verified record inside a single request, never across requests.
test("legacy session context reuses the authoritative user and still checks revocation on every call", async () => {
  const vm = await import("node:vm");
  const crypto = await import("node:crypto");
  const source = readFileSync(path.join(authDirectory, "_lib/securityHelpers.ts"), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText;
  let userReads = 0;
  let sessionReads = 0;
  let verified = true;
  let revoked = false;
  let tokenEmail: string | undefined = "student@aucegypt.edu";
  const revocationChecks: boolean[] = [];
  const record = { uid: "student", email: "student@aucegypt.edu", get emailVerified() { return verified; } };
  const auth = {
    verifySessionCookie: async (_token: string, checkRevoked: boolean) => {
      revocationChecks.push(checkRevoked);
      return { uid: "student", email: tokenEmail };
    },
    getUser: async () => { userReads++; return record; }
  };
  const admin = {
    auth: () => auth,
    firestore: () => ({
      collection: () => ({
        doc: () => ({
          collection: () => ({
            doc: (hash: string) => ({
              get: async () => {
                sessionReads++;
                return { exists: true, data: () => ({
                  uid: "student", sessionId: hash, expiresAt: Date.now() + 60000,
                  lastSeenAt: Date.now(), revokedAt: revoked ? Date.now() : null
                }) };
              }
            })
          })
        })
      })
    })
  };
  const module = { exports: {} as Record<string, any> };
  vm.runInNewContext(compiled, {
    module, exports: module.exports, process: { env: { NODE_ENV: "test" } },
    require(id: string) {
      if (id === "crypto") return crypto;
      if (id === "./firebaseAdmin") return { default: admin };
      if (id === "./aucIdClaims" || id === "./totpEncryption") return {};
      if (id === "../../professorEmails") return { assertStudentAccountEmail() {} };
      throw Error("Unexpected import " + id);
    }
  });
  const { getSiteSessionContext, getSiteSessionUser } = module.exports;
  const request = { headers: { cookie: "auc_atlas_session=token; auc_atlas_session_id=" + "a".repeat(64) } };
  const context = await getSiteSessionContext(request, { checkRevoked: true });
  assert.equal(context.userRecord, record);
  assert.equal(context.decodedUser.uid, "student");
  assert.equal(userReads, 1);
  tokenEmail = undefined;
  assert.equal((await getSiteSessionUser(request, { checkRevoked: true })).uid, "student");
  assert.equal(userReads, 2, "Missing token email must not cause a second lookup");
  revoked = true;
  await assert.rejects(getSiteSessionContext(request, { checkRevoked: true }), /account-session-invalid/);
  assert.equal(sessionReads, 3);
  assert.deepEqual(revocationChecks, [true, true, true]);
  verified = false;
  revoked = false;
  await assert.rejects(getSiteSessionContext(request, { checkRevoked: true }), /verify your AUC email/);
  assert.equal(userReads, 4);
  const me = readFileSync(path.join(authDirectory, "routes/me.ts"), "utf8");
  assert.match(me, /const \{ decodedUser, userRecord \} = await getSiteSessionContext/);
});
