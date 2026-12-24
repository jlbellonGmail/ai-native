import test from "node:test";
import assert from "node:assert/strict";
import { authorizationText, releaseDecision } from "./release-decision.mjs";

// Tests use an isolated real Git repository and simulated GitHub responses only.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function fixture(t, score = 77) {
  const root = mkdtempSync(join(tmpdir(), "rdec-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...a) => execFileSync("git", a, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q");
  git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "base");
  const candidate = git("rev-parse", "HEAD");
  const text = `---\ntargetRepo: jlbellonGmail/ai-native\ntargetCommit: ${candidate}\nplatform:\n  version: v4.1.0\n  commit: ${candidate}\nauditMethod: "1.2"\nprofile: PLATFORM\ndate: "2026-12-24T00:00:00Z"\nscope: fixture\nscore: ${score}\nisMergeGate: false\n---\n# Fixture\n`;
  const report = { name: "AUDIT-PLATFORM-fixture.md", text };
  const pr = { merged: true, merge_commit_sha: candidate, base: { ref: "main", repo: { full_name: "jlbellonGmail/ai-native" } }, merged_by: { type: "User", login: "jlbellonGmail" }, merged_at: "2026-12-24T01:00:00Z" };
  const args = { root, candidate, scopeBase: candidate, tag: "v4.1.0", repo: "jlbellonGmail/ai-native", reports: [report], profiles: { PLATFORM: "Activo" } };
  return { args, pr, report };
}

test("low audit remains FAIL without a real owner authorization", (t) => {
  const f = fixture(t);
  const gh = () => ({status: 0, stdout: JSON.stringify(f.pr)});
  const result = releaseDecision({...f.args, gh});
  assert.equal(result.allowed, false);
  assert.equal(result.gate.status, "FAIL");
});
test("scope and absent audit fail closed", (t) => {
  const f = fixture(t);
  const gh = () => { throw Error("must not query"); };
  assert.equal(releaseDecision({...f.args, tag: "v4.1.1", gh}).allowed, false);
  assert.equal(releaseDecision({...f.args, reports: [], gh}).allowed, false);
});
test("a lower score cannot use this exception", (t) => {
  const f = fixture(t, 76);
  assert.equal(releaseDecision({...f.args, gh: () => { throw Error("must not query"); }}).allowed, false);
});
test("wrong merge identity and failed API reject", (t) => {
  const f = fixture(t);
  f.pr.merged_by.login = "other";
  assert.equal(releaseDecision({...f.args, gh: () => ({status:0,stdout:JSON.stringify(f.pr)})}).allowed, false);
  assert.equal(releaseDecision({...f.args, gh: () => ({status:1,stderr:"unavailable"})}).allowed, false);
});
test("a different candidate base cannot use the exception", (t) => {
  const f = fixture(t);
  const r = releaseDecision({...f.args, scopeBase: "0".repeat(40), gh: () => { throw Error("must not query"); }});
  assert.equal(r.allowed, false);
  assert.match(r.reason, /scoped base/);
});
test("product changes outside the policy cannot use the exception", (t) => {
  const f = fixture(t);
  writeFileSync(join(f.args.root, "product.mjs"), "export const changed = true;\n");
  const git = (...a) => execFileSync("git", a, { cwd: f.args.root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("add", "product.mjs");
  git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "product");
  const candidate = git("rev-parse", "HEAD");
  const r = releaseDecision({...f.args, candidate, gh: () => { throw Error("must not query"); }});
  assert.equal(r.allowed, false);
});
test("only exact owner authorization after the merge permits an exception", (t) => {
  const f = fixture(t);
  const comment = { id: 12, user: { type: "User", login: "jlbellonGmail" }, created_at: "2026-12-24T02:00:00Z", body: authorizationText(f.args.candidate, f.report) };
  const run = (c) => releaseDecision({...f.args, gh: (args) => ({status: 0, stdout: JSON.stringify(args.at(-1).includes("/comments?") ? [[c]] : f.pr)})});
  const ok = run(comment);
  assert.equal(ok.allowed, true);
  assert.equal(ok.status, "EXCEPTION_AUTHORIZED");
  assert.equal(ok.gate.status, "FAIL");
  for (const change of [{body: comment.body.replace(f.args.candidate, "0".repeat(40))}, {created_at: "2026-12-23T00:00:00Z"}, {user: {type:"Bot", login:"jlbellonGmail"}}]) {
    assert.equal(run({...comment, ...change}).allowed, false);
  }
});
