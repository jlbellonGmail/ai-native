import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { approvedDowngradeLookup } from "./item-approvals.mjs";
import { approvalToken } from "./approval-binding.mjs";
import { canonical, sha256 } from "./evidence.mjs";

const headSha = "a".repeat(40), baseSha = "b".repeat(40), slug = "002-native-acceptance";
const finding = { kind: "NON_SUT_CLASS_WIDENED", detail: "CONTRIBUTING.md" };
const item = { kind: "DOWNGRADE", id: `${finding.kind}:${finding.detail}`, justificationDigest: sha256(canonical(finding)) };
function fixture(over = {}) {
  const verdict = { schemaVersion: 1, status: "NEEDS_HUMAN", headSha, baseSha, findings: [finding], analysisRun: { id: "12", attempt: "1" }, ...over };
  const verdictBytes = Buffer.from(JSON.stringify(verdict));
  const verdictSha256 = createHash("sha256").update(verdictBytes).digest("hex");
  const repo = "owner/repo", runId = "12", attempt = "1", environment = "review";
  const comment = approvalToken({ repo, runId, attempt, headSha, verdictSha256 }).token;
  return { verdictBytes, verdictSha256, headSha, baseSha, slug, repo, runId, attempt, environment, humanResult: "success", reviewers: ["reviewer"], author: "author", environmentConfig: { name: environment, protection_rules: [{ type: "required_reviewers", reviewers: [{ type: "User", reviewer: { login: "reviewer" } }] }] }, approvals: [{ state: "approved", environments: [{ name: environment }], user: { type: "User", login: "reviewer" }, comment }] };
}

test("only the exact item in an authenticated, head- and base-bound verdict is approved", () => {
  const result = approvedDowngradeLookup(fixture());
  assert.equal(result.ok, true);
  assert.equal(result.approves(item), true);
  for (const changed of [{ ...item, id: "OTHER:x" }, { ...item, justificationDigest: "0".repeat(64) }, { ...item, kind: "NOT_APPLICABLE" }]) assert.equal(result.approves(changed), false);
  assert.equal(approvedDowngradeLookup(fixture({ findings: [{ ...finding, slug: "003-other" }] })).approves(item), false);
});

test("missing or mismatched provenance, human approval, verdict or attempt fails closed", () => {
  const f = fixture();
  for (const changed of [{ verdictSha256: "0".repeat(64) }, { headSha: "c".repeat(40) }, { baseSha: "c".repeat(40) }, { slug: "../other" }, { humanResult: "skipped" }, { approvals: [] }, { author: "reviewer" }, { attempt: "2" }, { environmentConfig: null }]) {
    const result = approvedDowngradeLookup({ ...f, ...changed });
    assert.equal(result.ok, false, JSON.stringify(changed));
    assert.equal(result.approves(item), false);
  }
  assert.equal(approvedDowngradeLookup(fixture({ status: "PASS" })).ok, false);
  assert.equal(approvedDowngradeLookup(fixture({ analysisRun: { id: "12", attempt: "2" } })).ok, false);
});
