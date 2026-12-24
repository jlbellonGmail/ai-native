// M4.3: PAR-GOVERNANCE-MODES, PAR-MERGE-GATE-TRUST, PAR-POST-MERGE, PAR-PR-GATE,
// PAR-SUPPLY-CHAIN, PAR-PROPORTIONAL-GATES, PAR-AGENT-IDENTITY, PAR-BRANCH-PROTECTION,
// PAR-SINGLE-HITL, PAR-HUMAN-MERGE and P45 enforcement (reviewer-independence).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { requiredApprovals, evaluateApprovals } from "./governance-modes.mjs";
import { evaluateMergeGate as evaluateMergeGateRaw, evaluateRequiredChecks, evaluateAcceptance, approvalEvidence, readVerdict, terminalReview } from "./merge-gate.mjs";
// v4.1.0: the trusted config requires an acceptance verdict; tests about the required-check logic pass an explicit
// PASS verdict for the PR head (tests below cover the acceptance decision itself, including a missing verdict)
// a PASS is bound to the analysis of the publishing run attempt (review 01a26c56)
const RUN = { id: "42", attempt: "1" };
const passVerdict = (sha) => ({ schemaVersion: 1, headSha: sha, status: "PASS", reasons: [], findings: [], digest: "d", analysisRun: { ...RUN } });
const evaluateMergeGate = (o) => evaluateMergeGateRaw({ acceptance: evaluateAcceptance(passVerdict(o.pr.headSha), { headSha: o.pr.headSha, run: RUN }), ...o });
import { evaluatePostMerge } from "./post-merge.mjs";
import { checkWorkflow, checkWorkflows, scanSecrets } from "./supply-chain.mjs";
import { checkProportionality, gatesForLevel } from "./proportional.mjs";
import { checkIdentities, checkCommitIdentities } from "./agent-identity.mjs";
import { evaluateDocsGate } from "./docs-gate.mjs";
import { checkEventLog } from "./reviewer-independence.mjs";
import { resolveRuleset, verifyRuleset } from "./ruleset.mjs";
import { runPrGate } from "./pr-gate.mjs";

const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");
const config = JSON.parse(read("governance/gates/gates.json"));
const policy = JSON.parse(read("core/security-policy.json"));
const sdd = JSON.parse(read("contracts/sdd-levels.json"));
const HEAD = "a".repeat(40);

// ---------- PAR-GOVERNANCE-MODES + P45 (approval independence)
test("PAR-GOVERNANCE-MODES: SingleMaintainer needs 0 approvals, MultiMaintainer >= 1, unknown mode throws", () => {
  assert.equal(requiredApprovals("SingleMaintainer"), 0);
  assert.equal(requiredApprovals("MultiMaintainer"), 1);
  assert.throws(() => requiredApprovals("Whatever"));
  const none = { reviews: [], prAuthor: "dev", headSha: HEAD };
  assert.equal(evaluateApprovals({ mode: "SingleMaintainer", ...none }).ok, true);
  assert.equal(evaluateApprovals({ mode: "MultiMaintainer", ...none }).ok, false);
});

test("P45: author, commit-author, bot and stale approvals never count", () => {
  const reviews = [
    { user: "dev", state: "APPROVED", commitId: HEAD },
    { user: "pair", state: "APPROVED", commitId: HEAD },
    { user: "ai-native-worker[bot]", state: "APPROVED", commitId: HEAD },
    { user: "late", state: "APPROVED", commitId: "b".repeat(40) },
  ];
  const r = evaluateApprovals({ mode: "MultiMaintainer", reviews, prAuthor: "dev", commitAuthors: ["pair"], headSha: HEAD, botLogins: config.worker.botLogins });
  assert.deepEqual(r.approvals, []);
  assert.equal(r.rejected.length, 4);
  assert.equal(r.ok, false);
  const good = evaluateApprovals({ mode: "MultiMaintainer", reviews: [{ user: "other", state: "APPROVED", commitId: HEAD }], prAuthor: "dev", headSha: HEAD });
  assert.equal(good.ok, true);
});

test("P45: only the latest review per user counts; changes requested blocks", () => {
  const reviews = [
    { user: "r", state: "APPROVED", commitId: HEAD },
    { user: "r", state: "CHANGES_REQUESTED", commitId: HEAD },
  ];
  const r = evaluateApprovals({ mode: "MultiMaintainer", reviews, prAuthor: "dev", headSha: HEAD });
  assert.equal(r.ok, false);
  assert.equal(r.changesRequested, true);
});

// ---------- P45 enforcement on events.jsonl
const sha = (s) => `sha256:${createHash("sha256").update(s, "utf8").digest("hex")}`;
function log(events) {
  const lines = [];
  let prev = "genesis";
  for (const e of events) {
    const line = JSON.stringify({ schemaVersion: 1, unitId: "M9", timestamp: "2026-01-01T00:00:00.000Z", prevHash: prev, ...e });
    lines.push(line);
    prev = sha(line);
  }
  return lines.join("\n") + "\n";
}
const review = (over = {}) => ({ eventType: "review", stage: "code", verdict: "approve", reviewInvocationId: `review-${"1".repeat(32)}`, nonce: "n1", inputDigest: sha("x"), tool: "claude", toolSessionId: null, parentInvocationId: null, findings: [], ...over });

test("P45: well-formed append-only review log passes; appended event keeps base as prefix", () => {
  const base = log([review()]);
  const head = log([review(), review({ reviewInvocationId: `review-${"2".repeat(32)}`, nonce: "n2" })]);
  assert.deepEqual(checkEventLog("runs/M9/events.jsonl", base, head), []);
  assert.deepEqual(checkEventLog("runs/M9/events.jsonl", null, base), []);
});

test("P45 / PAR-REVIEW-TAMPER-EVIDENT: rewritten history, broken chain, forged ids and reused nonces are findings", () => {
  const base = log([review()]);
  const rewritten = log([review({ verdict: "reject" })]);
  assert.ok(checkEventLog("p", base, rewritten).some((f) => f.code === "HISTORY_REWRITTEN"));
  const broken = base.replace(/"prevHash":"genesis"/, `"prevHash":"sha256:${"0".repeat(64)}"`);
  assert.ok(checkEventLog("p", null, broken).some((f) => f.code === "CHAIN_BROKEN"));
  assert.ok(checkEventLog("p", null, log([review({ reviewInvocationId: "builder-session-1" })])).some((f) => f.code === "REVIEW_ID_INVALID"));
  assert.ok(checkEventLog("p", null, log([review(), review({ reviewInvocationId: `review-${"3".repeat(32)}` })])).some((f) => f.code === "REVIEW_NONCE"));
  assert.ok(checkEventLog("p", null, log([review({ toolSessionId: `review-${"1".repeat(32)}` })])).some((f) => f.code === "REVIEW_NOT_INDEPENDENT"));
});

// ---------- PAR-MERGE-GATE-TRUST (+ P44 source pinning)
const goodChecks = config.requiredChecks.map((c) => ({ name: c.name, status: "completed", conclusion: "success", appSlug: c.appSlug }));
const pr = { state: "open", draft: false, author: "dev", headSha: HEAD, commitAuthors: [] };

test("PAR-MERGE-GATE-TRUST: all required checks from the expected sources -> success on that exact SHA", () => {
  const v = evaluateMergeGate({ config, pr, reviews: [], checkRuns: goodChecks });
  assert.equal(v.conclusion, "success");
  assert.equal(v.verifiedSha, HEAD);
});

test("P44: a same-named trust-gate emitted by github-actions is ignored and fails the merge-gate", () => {
  const forged = goodChecks.map((c) => (c.name === "ai-native/trust-gate" ? { ...c, appSlug: "github-actions" } : c));
  const v = evaluateMergeGate({ config, pr, reviews: [], checkRuns: forged });
  assert.equal(v.conclusion, "failure");
  assert.ok(v.findings.some((f) => f.code === "CHECK_WRONG_SOURCE"));
  assert.ok(v.findings.some((f) => f.code === "CHECK_MISSING"));
});

test("PAR-MERGE-GATE-TRUST: pending, failed, draft and closed PRs are not mergeable", () => {
  const pend = goodChecks.map((c, i) => (i === 0 ? { ...c, status: "in_progress", conclusion: null } : c));
  assert.ok(evaluateRequiredChecks(config.requiredChecks, pend).some((f) => f.code === "CHECK_PENDING"));
  const failed = goodChecks.map((c, i) => (i === 1 ? { ...c, conclusion: "failure" } : c));
  assert.ok(evaluateMergeGate({ config, pr, reviews: [], checkRuns: failed }).findings.some((f) => f.code === "CHECK_FAILED"));
  assert.ok(evaluateMergeGate({ config, pr: { ...pr, draft: true }, reviews: [], checkRuns: goodChecks }).findings.some((f) => f.code === "PR_DRAFT"));
  assert.ok(evaluateMergeGate({ config, pr: { ...pr, state: "closed" }, reviews: [], checkRuns: goodChecks }).findings.some((f) => f.code === "PR_NOT_OPEN"));
});

test("PAR-SINGLE-HITL / PAR-HUMAN-MERGE: gates never merge; the merge-gate workflow has no merge capability", () => {
  for (const f of ["merge-gate.mjs", "post-merge.mjs", "trust-gate.mjs", "pr-gate.mjs"]) {
    const src = read(`runtime/gates/${f}`);
    assert.doesNotMatch(src, /pulls\/\$\{[^}]+\}\/merge|"pr", "merge"|gh pr merge|\/merge["'`]/, `${f} must not call a merge endpoint`);
  }
  for (const f of ["merge-gate.yml", "post-merge.yml", "trust-gate.yml", "pr-gate.yml"]) {
    const yml = read(`.github/workflows/${f}`);
    assert.doesNotMatch(yml, /contents:\s*write|pull-requests:\s*write/, `${f} must not hold write on contents/PRs`);
  }
  assert.equal(policy.matrix.builder.MERGE, "deny");
  assert.equal(policy.matrix.reviewer.MERGE, "deny");
  assert.equal(policy.matrix.human.MERGE, "allow");
});

// ---------- PAR-POST-MERGE (human merge, read-only)
const merged = { merged: true, mergedBy: "jlbellonGmail", mergeCommitSha: "c".repeat(40), headSha: HEAD, baseRef: "main" };
const gateRun = { name: "ai-native/merge-gate", conclusion: "success", appSlug: "ai-native-trust" };

test("PAR-HUMAN-MERGE / PAR-POST-MERGE: human merge with a green App merge-gate passes", () => {
  assert.equal(evaluatePostMerge({ config, pr: merged, checkRuns: [gateRun], mergeCommitOnMain: true }).ok, true);
});

test("PAR-HUMAN-MERGE: merge by a bot/worker or a non-maintainer, or without gate evidence, fails", () => {
  const byBot = evaluatePostMerge({ config, pr: { ...merged, mergedBy: "ai-native-worker[bot]" }, checkRuns: [gateRun], mergeCommitOnMain: true });
  assert.ok(byBot.findings.some((f) => f.code === "MERGED_BY_BOT"));
  const stranger = evaluatePostMerge({ config, pr: { ...merged, mergedBy: "someone" }, checkRuns: [gateRun], mergeCommitOnMain: true });
  assert.ok(stranger.findings.some((f) => f.code === "MERGED_BY_NOT_HUMAN_MAINTAINER"));
  const noEvidence = evaluatePostMerge({ config, pr: merged, checkRuns: [{ ...gateRun, appSlug: "github-actions" }], mergeCommitOnMain: true });
  assert.ok(noEvidence.findings.some((f) => f.code === "NO_MERGE_GATE_EVIDENCE"));
  assert.ok(evaluatePostMerge({ config, pr: merged, checkRuns: [gateRun], mergeCommitOnMain: false }).findings.some((f) => f.code === "MERGE_COMMIT_NOT_ON_BASE"));
  assert.equal(evaluatePostMerge({ config, pr: { ...merged, merged: false }, checkRuns: [], mergeCommitOnMain: false }).ok, true);
});

test("PAR-POST-MERGE: post-merge workflow and script are read-only", () => {
  const yml = read(".github/workflows/post-merge.yml");
  assert.match(yml, /permissions:\n  contents: read\n  pull-requests: read\n  checks: read/);
  assert.doesNotMatch(yml, /git push|gh release|git tag|gh pr comment|--method (POST|PUT|PATCH|DELETE)/);
  const src = read("runtime/gates/post-merge.mjs");
  assert.doesNotMatch(src, /--method|"push"|"tag"|writeFile/);
});

// ---------- PAR-SUPPLY-CHAIN
test("PAR-SUPPLY-CHAIN: permissions, SHA pinning, pull_request_target head checkout, pipe-to-shell", () => {
  const codes = (t) => checkWorkflow("w.yml", t).map((f) => f.code);
  assert.ok(codes("on: push\njobs: {}\n").includes("NO_PERMISSIONS"));
  assert.ok(codes("permissions: write-all\n").includes("WRITE_ALL"));
  assert.ok(codes("permissions:\n  contents: read\njobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4\n").includes("UNPINNED_ACTION"));
  const prt = "on:\n  pull_request_target:\npermissions:\n  contents: read\njobs:\n  a:\n    steps:\n      - uses: actions/checkout@" + "a".repeat(40) + "\n        with:\n          ref: ${{ github.event.pull_request.head.sha }}\n";
  assert.ok(codes(prt).includes("PRT_CHECKOUT_HEAD"));
  assert.ok(codes("permissions:\n  contents: read\nrun: curl -s https://x | sh\n").includes("PIPE_TO_SHELL"));
});

test("PAR-SUPPLY-CHAIN: every real workflow in this repo satisfies the policy", () => {
  const wf = {};
  for (const n of readdirSync(new URL("../../.github/workflows/", import.meta.url)).filter((f) => /\.ya?ml$/.test(f))) wf[n] = read(`.github/workflows/${n}`);
  assert.deepEqual(checkWorkflows(wf), []);
});

test("PAR-SUPPLY-CHAIN: secret-shape scan", () => {
  assert.equal(scanSecrets("a", "token ghp_" + "a".repeat(36)).length, 1);
  assert.equal(scanSecrets("a", "-----BEGIN RSA " + "PRIVATE KEY-----").length, 1);
  assert.equal(scanSecrets("a", "nothing here").length, 0);
});

// ---------- PAR-PROPORTIONAL-GATES
test("PAR-PROPORTIONAL-GATES: gates grow with the level, baseline always present, consistent with sdd-levels.json", () => {
  assert.deepEqual(checkProportionality(config, sdd), []);
  assert.ok(gatesForLevel(config, "FULL").length > gatesForLevel(config, "LIGHT").length);
  assert.throws(() => gatesForLevel(config, "NOPE"));
  const broken = { gatesByLevel: { LIGHT: ["ci"], STANDARD: ["ci", "trust-gate", "pr-gate"], FULL: ["ci", "trust-gate", "pr-gate", "spec-review"] } };
  const codes = checkProportionality(broken, sdd).map((f) => f.code);
  assert.ok(codes.includes("BASELINE_MISSING"));
  assert.ok(codes.includes("REVIEW_GATE_MISSING"));
});

// ---------- PAR-AGENT-IDENTITY
test("PAR-AGENT-IDENTITY: separated identities with minimum permissions; builder has no MERGE/TAG/ADMIN", () => {
  assert.deepEqual(checkIdentities(config, policy), []);
  const same = { ...config, worker: { ...config.worker, appSlug: config.trustGate.appSlug } };
  assert.ok(checkIdentities(same, policy).some((f) => f.code === "IDENTITY_NOT_SEPARATED"));
  const powerful = { ...config, trustApp: { permissions: { ...config.trustApp.permissions, contents: "write" } } };
  assert.ok(checkIdentities(powerful, policy).some((f) => f.code === "TRUST_CAN_WRITE"));
  const admin = { ...config, worker: { ...config.worker, permissions: { ...config.worker.permissions, administration: "write" } } };
  assert.ok(checkIdentities(admin, policy).some((f) => f.code === "FORBIDDEN_PERMISSION"));
  const lax = { matrix: { builder: { MERGE: "allow", TAG: "deny", ADMIN: "deny" } } };
  assert.ok(checkIdentities(config, lax).some((f) => f.code === "BUILDER_CAPABILITY"));
  assert.equal(checkCommitIdentities(["jlbellonGmail", "ai-native-worker[bot]"], config).length, 0);
  assert.equal(checkCommitIdentities(["evil-app[bot]"], config)[0].code, "UNKNOWN_BOT_COMMITTER");
});

// ---------- docs gate
test("docs gate: behaviour-bearing change needs a documentation/governance change", () => {
  assert.equal(evaluateDocsGate(["runtime/x.mjs"], config.docGate).ok, false);
  assert.equal(evaluateDocsGate(["runtime/x.mjs", "governance/SESSION-CONTEXT.md"], config.docGate).ok, true);
  assert.equal(evaluateDocsGate(["notes.txt"], config.docGate).ok, true);
});

// ---------- PAR-BRANCH-PROTECTION
const template = JSON.parse(read("governance/rulesets/main.json"));
const desired = resolveRuleset(template, 4242);

test("PAR-BRANCH-PROTECTION: desired ruleset has no bypass, requires the App-sourced checks, and resolves the App id", () => {
  assert.deepEqual(desired.bypass_actors, []);
  assert.equal(desired.rules.find((r) => r.type === "required_status_checks").parameters.strict_required_status_checks_policy, true);
  const checks = desired.rules.find((r) => r.type === "required_status_checks").parameters.required_status_checks;
  assert.equal(checks.find((c) => c.context === "ai-native/trust-gate").integration_id, 4242);
  assert.equal(checks.find((c) => c.context === "ai-native/merge-gate").integration_id, 4242);
  assert.equal(JSON.stringify(desired).includes("@TRUST_APP_ID@"), false);
  assert.deepEqual(verifyRuleset(structuredClone(desired), desired, config), []);
});

test("PAR-BRANCH-PROTECTION: weakened live rulesets are detected", () => {
  const f = (mutate) => { const l = structuredClone(desired); mutate(l); return verifyRuleset(l, desired, config).map((x) => x.code); };
  assert.deepEqual(verifyRuleset(null, desired, config).map((x) => x.code), ["RULESET_MISSING"]);
  assert.ok(f((l) => (l.enforcement = "disabled")).includes("NOT_ACTIVE"));
  assert.ok(f((l) => { l.rules.find((r) => r.type === "required_status_checks").parameters.strict_required_status_checks_policy = false; }).includes("STATUS_CHECK_FRESHNESS"));
  assert.ok(f((l) => (l.bypass_actors = [{ actor_id: 5, actor_type: "RepositoryRole" }])).includes("BYPASS_ACTORS"));
  assert.ok(f((l) => (l.rules = l.rules.filter((r) => r.type !== "non_fast_forward"))).includes("RULE_MISSING"));
  const rsc = (l) => l.rules.find((r) => r.type === "required_status_checks").parameters.required_status_checks;
  assert.ok(f((l) => delete rsc(l).find((c) => c.context === "ai-native/trust-gate").integration_id).includes("CHECK_SOURCE"));
  assert.ok(f((l) => delete rsc(l).find((c) => c.context === "ai-native/trust-gate").integration_id).includes("RESERVED_CHECK_ANY_SOURCE"));
  assert.ok(f((l) => (l.rules.find((r) => r.type === "required_status_checks").parameters.required_status_checks = rsc(l).filter((c) => c.context !== "pin-check"))).includes("CHECK_NOT_REQUIRED"));
});

// ---------- PAR-PR-GATE
test("PAR-PR-GATE: aggregate gate passes on this repo and reports product tests as NOT_APPLICABLE", () => {
  const report = runPrGate({ root: new URL("../../", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1") });
  assert.equal(report.status, "PASS");
  assert.equal(report.productTests, "NOT_APPLICABLE");
});

// ---------- P43 / B31: script injection
import { findScriptInjection } from "./supply-chain.mjs";

test("P43: the detector flags the real B31 lines of the v2.0.5 workflows (compact fixtures) (and nothing else)", () => {
  const hitl = findScriptInjection(read("evaluation/fixtures/supply-chain/v2.0.5-post-hitl-merge-gate.yml"));
  const merge = findScriptInjection(read("evaluation/fixtures/supply-chain/v2.0.5-post-merge-close-feature.yml"));
  assert.deepEqual(hitl.map((h) => h.line), [42]);
  assert.deepEqual(merge.map((h) => h.line), [25]);
  for (const f of ["supply-chain/v2.0.5-ci.yml", "supply-chain/v2.0.5-docs.yml", "migrate/guard-develop-branch.yml"]) assert.deepEqual(findScriptInjection(read(`evaluation/fixtures/${f}`)), [], f);
});

test("P43: PR fixture with a malicious branch -- interpolation is flagged, the env: form is not", () => {
  const bad = `permissions:\n  contents: read\njobs:\n  a:\n    steps:\n      - run: |\n          ref='\${{ github.event.pull_request.head.ref }}'\n          echo "$ref"\n`;
  const inline = `permissions:\n  contents: read\njobs:\n  a:\n    steps:\n      - run: echo \${{ github.head_ref }}\n`;
  const script = `permissions:\n  contents: read\njobs:\n  a:\n    steps:\n      - uses: actions/github-script@${"a".repeat(40)}\n        with:\n          script: |\n            core.info("\${{ github.event.pull_request.title }}")\n`;
  const safe = `permissions:\n  contents: read\njobs:\n  a:\n    steps:\n      - env:\n          REF: \${{ github.event.pull_request.head.ref }}\n        run: |\n          echo "$REF"\n`;
  const codes = (t) => checkWorkflow("w.yml", t).map((f) => f.code);
  assert.ok(codes(bad).includes("SCRIPT_INJECTION"));
  assert.ok(codes(inline).includes("SCRIPT_INJECTION"));
  assert.ok(codes(script).includes("SCRIPT_INJECTION"));
  assert.equal(codes(safe).includes("SCRIPT_INJECTION"), false);
  // a trusted expression in a run: body is fine
  assert.equal(findScriptInjection("jobs:\n  a:\n    steps:\n      - run: echo ${{ github.sha }} ${{ runner.os }}\n").length, 0);
});

test("P43: detector covers multi-line scalars, reversed block indicators, case, and ref/ref_name", () => {
  const wf = (body) => `jobs:\n  a:\n    steps:\n${body}`;
  assert.equal(findScriptInjection(wf("      - run: |2-\n          echo ${{ github.head_ref }}\n")).length, 1);
  assert.equal(findScriptInjection(wf("      - run: >-\n          echo\n          ${{ github.event.pull_request.title }}\n")).length, 1);
  assert.equal(findScriptInjection(wf("      - run: echo start\n          ${{ github.event.issue.body }}\n")).length, 1, "continuation of a plain scalar");
  assert.equal(findScriptInjection(wf("      - run: echo ${{ GitHub.Head_Ref }}\n")).length, 1);
  assert.equal(findScriptInjection(wf("      - run: echo ${{ github.ref_name }}\n")).length, 1);
  assert.equal(findScriptInjection(wf("      - run: echo ${{ github.ref }}\n")).length, 1);
  // not part of a script body
  assert.equal(findScriptInjection("concurrency:\n  group: ${{ github.workflow }}-${{ github.ref }}\n").length, 0);
});

// ---------- audit finding H1 (CRITICAL): a pull_request_review workflow runs the PR's own file with secrets

test("the real merge-gate.yml no longer has a pull_request_review trigger, and no real workflow leaks a secret to a PR event", () => {
  const text = read(".github/workflows/merge-gate.yml");
  assert.doesNotMatch(text.split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n"), /pull_request_review/);
  assert.match(text, /pull_request_target:/);
  for (const n of readdirSync(new URL("../../.github/workflows/", import.meta.url)).filter((f) => /\.ya?ml$/.test(f))) {
    assert.deepEqual(checkWorkflow(n, read(`.github/workflows/${n}`)).filter((f) => f.code === "SECRETS_IN_PR_EVENT"), [], n);
  }
});

test("post-merge reads the gate config from the BASE the PR was merged onto, not from the merged PR (PAR-CONFIG-FROM-BASE)", () => {
  assert.match(read(".github/workflows/post-merge.yml"), /ref: \$\{\{ github\.event\.pull_request\.base\.sha \}\}/);
  assert.doesNotMatch(read(".github/workflows/post-merge.yml"), /base\.ref \}\}/);
});

// D7: `neutral` never counts as PASS. GitHub branch protection does, so the merge-gate is the one that blocks it.
const neutralTrust = goodChecks.map((c) => (c.name === "ai-native/trust-gate" ? { ...c, conclusion: "neutral" } : c));

test("D7: a neutral trust-gate (control plane changed) blocks the merge-gate and asks for a human", () => {
  const v = evaluateMergeGate({ config, pr, reviews: [], checkRuns: neutralTrust });
  assert.equal(v.conclusion, "failure");
  assert.equal(v.needsHuman, true);
  assert.deepEqual([...new Set(v.findings.map((f) => f.code))], ["HUMAN_REVIEW_REQUIRED"]);
});

test("D7: neutral on any other required check is a hard failure, never reviewable", () => {
  for (const i of [0, 1, 2, 3]) {
    const checks = goodChecks.map((c, k) => (k === i ? { ...c, conclusion: "neutral" } : c));
    if (checks[i].name === "ai-native/trust-gate") continue;
    for (const humanReviewed of [false, true]) {
      const v = evaluateMergeGate({ config, pr, reviews: [], checkRuns: checks, humanReviewed });
      assert.equal(v.conclusion, "failure", checks[i].name);
      assert.equal(v.needsHuman, false);
      assert.ok(v.findings.some((f) => f.code === "CHECK_NEUTRAL"));
    }
  }
});

test("D7: only an explicit human review (set by the workflow after the Environment approval) lets the trust-gate neutral through", () => {
  const v = evaluateMergeGate({ config, pr, reviews: [], checkRuns: neutralTrust, humanReviewed: true, expectedHeadSha: pr.headSha });
  assert.equal(v.conclusion, "success");
  assert.equal(v.needsHuman, false);
});

test("D7: a neutral by the wrong source cannot be reviewed into a pass (no bypass by check name)", () => {
  const forged = neutralTrust.map((c) => (c.name === "ai-native/trust-gate" ? { ...c, appSlug: "github-actions" } : c));
  const v = evaluateMergeGate({ config, pr, reviews: [], checkRuns: forged, humanReviewed: true, expectedHeadSha: pr.headSha });
  assert.equal(v.conclusion, "failure");
  assert.ok(v.findings.some((f) => f.code === "CHECK_WRONG_SOURCE"));
  assert.ok(v.findings.some((f) => f.code === "CHECK_MISSING"));
  assert.equal(v.needsHuman, false);
});

test("D7: a human review does not hide other failures next to the neutral", () => {
  const checks = neutralTrust.map((c, i) => (i === 0 ? { ...c, conclusion: "failure" } : c));
  const v = evaluateMergeGate({ config, pr: { ...pr, draft: true }, reviews: [], checkRuns: checks, humanReviewed: true, expectedHeadSha: pr.headSha });
  assert.equal(v.conclusion, "failure");
  assert.equal(v.needsHuman, false);
});

test("D7: a pending neutral is still pending; and neutral + success from the trusted source together is not a pass", () => {
  const dup = [...goodChecks, { name: "ai-native/trust-gate", status: "completed", conclusion: "neutral", appSlug: "ai-native-trust" }];
  const v = evaluateMergeGate({ config, pr, reviews: [], checkRuns: dup });
  assert.equal(v.conclusion, "failure");
  assert.ok(v.findings.some((f) => f.code === "HUMAN_REVIEW_REQUIRED"));
  const pending = goodChecks.map((c) => (c.name === "ai-native/trust-gate" ? { ...c, status: "in_progress", conclusion: null } : c));
  const p = evaluateMergeGate({ config, pr, reviews: [], checkRuns: pending, humanReviewed: true, expectedHeadSha: pr.headSha });
  assert.ok(p.findings.some((f) => f.code === "CHECK_PENDING"));
  assert.equal(p.needsHuman, false);
});

test("D7: a human review is void if the PR head moved after the approval (re-run of an old approval, late push)", () => {
  const v = evaluateMergeGate({ config, pr, reviews: [], checkRuns: neutralTrust, humanReviewed: true, expectedHeadSha: "d".repeat(40) });
  assert.equal(v.conclusion, "failure");
  assert.ok(v.findings.some((f) => f.code === "HEAD_CHANGED"));
  assert.ok(v.findings.some((f) => f.code === "HUMAN_REVIEW_REQUIRED"));
  const missing = evaluateMergeGate({ config, pr, reviews: [], checkRuns: neutralTrust, humanReviewed: true });
  assert.equal(missing.conclusion, "failure", "a human review without the head it was given for is not valid");
  const ok = evaluateMergeGate({ config, pr, reviews: [], checkRuns: neutralTrust, humanReviewed: true, expectedHeadSha: pr.headSha });
  assert.equal(ok.conclusion, "success");
});

test("D7: the merge-gate workflow only finalizes after the human-review Environment and binds the run to the event head", () => {
  const y = read(".github/workflows/merge-gate.yml");
  assert.match(y, /human-review:[\s\S]*?environment: ai-native-human-review/);
  assert.match(y, /finalize:[\s\S]*?needs: \[merge-gate, human-review\][\s\S]*?needs\.human-review\.result == 'success'/);
  // the human review counts only when the job succeeded; any other ending is passed on as terminal (BLOCKED)
  assert.match(y.slice(y.indexOf("finalize:")), /HUMAN_REVIEWED: \$\{\{ needs\.human-review\.result == 'success' \}\}\n {10}HUMAN_REVIEW_RESULT: \$\{\{ needs\.human-review\.result \}\}[\s\S]*?EXPECTED_HEAD_SHA: \$\{\{ github\.event\.pull_request\.head\.sha \}\}/);
  assert.match(y, /finalize:[\s\S]*?if: \$\{\{ !cancelled\(\) && github\.event\.pull_request\.base\.ref == 'main' && needs\.merge-gate\.result == 'success' && needs\.merge-gate\.outputs\.needs_human == 'true' && /);
  assert.equal((y.match(/environment: ai-native-trust/g) ?? []).length, 2);
});

// ---- v4.1.0 acceptance governance through the existing merge-gate publisher (002 RF-25/RF-31/RF-35) ----
const goodFor = (sha) => config.requiredChecks.map((c) => ({ name: c.name, status: "completed", conclusion: "success", appSlug: c.appSlug }));
const v = (status, over = {}) => ({ schemaVersion: 1, headSha: HEAD, status, reasons: status === "PASS" ? [] : [`${status} reason`], findings: status === "NEEDS_HUMAN" ? [{ kind: "CONTRACT_CREATED", detail: "validation contract created" }] : [], digest: "abc", ...over });

test("acceptance: the trusted config requires a verdict; none, another SHA, unknown status, FAIL or BLOCKED never pass", () => {
  assert.equal(config.acceptanceGovernance.required, true);
  const missing = evaluateMergeGateRaw({ config, pr, reviews: [], checkRuns: goodFor(HEAD) });
  assert.equal(missing.conclusion, "failure");
  assert.ok(missing.findings.some((f) => f.code === "ACCEPTANCE_BLOCKED"));
  for (const [verdict, code] of [[null, "ACCEPTANCE_BLOCKED"], [v("PASS", { headSha: "f".repeat(40) }), "ACCEPTANCE_BLOCKED"], [v("MAYBE"), "ACCEPTANCE_BLOCKED"], [v("PASS", { schemaVersion: 2 }), "ACCEPTANCE_BLOCKED"], [v("FAIL"), "ACCEPTANCE_FAIL"], [v("BLOCKED"), "ACCEPTANCE_BLOCKED"]]) {
    const r = evaluateMergeGateRaw({ config, pr, reviews: [], checkRuns: goodFor(HEAD), acceptance: evaluateAcceptance(verdict, { headSha: HEAD }) });
    assert.equal(r.conclusion, "failure", JSON.stringify(verdict));
    assert.equal(r.needsHuman, false);
    assert.ok(r.findings.some((f) => f.code === code), JSON.stringify(r.findings));
  }
  const ok = evaluateMergeGateRaw({ config, pr, reviews: [], checkRuns: goodFor(HEAD), acceptance: evaluateAcceptance(v("PASS", { analysisRun: { ...RUN } }), { headSha: HEAD, run: RUN }) });
  assert.equal(ok.conclusion, "success");
});

test("review 01a26c56: a PASS from another run or another attempt (a re-run of the publishing job alone) is BLOCKED, never success", () => {
  const blockedBy = (verdict, run, re) => {
    const a = evaluateAcceptance(verdict, { headSha: HEAD, run });
    assert.equal(a.check.conclusion, "failure", JSON.stringify({ verdict: verdict.analysisRun, run }));
    assert.ok(a.findings.some((f) => f.code === "ACCEPTANCE_BLOCKED" && re.test(f.detail)), JSON.stringify(a.findings));
    const r = evaluateMergeGateRaw({ config, pr, reviews: [], checkRuns: goodFor(HEAD), acceptance: a });
    assert.equal(r.conclusion, "failure");
  };
  // the analysis ran in attempt 1; only the publishing job was re-run (attempt 2) and downloaded attempt 1's artifact
  blockedBy(v("PASS", { analysisRun: { id: "42", attempt: "1" } }), { id: "42", attempt: "2" }, /attempt 1, not from this run 42 attempt 2/);
  blockedBy(v("PASS", { analysisRun: { id: "41", attempt: "1" } }), RUN, /run 41 attempt 1/);
  blockedBy(v("PASS"), RUN, /of no recorded run/);
  blockedBy(v("PASS", { analysisRun: { ...RUN } }), null, /current run attempt is unknown/);
  blockedBy(v("PASS", { analysisRun: { ...RUN } }), { id: "42", attempt: "" }, /current run attempt is unknown/);
  // the same run attempt passes
  assert.equal(evaluateAcceptance(v("PASS", { analysisRun: { ...RUN } }), { headSha: HEAD, run: { id: 42, attempt: 1 } }).check.conclusion, "success");
});

// R-4: the approval comment must carry the token of this repository, run attempt, head and verdict bytes
const MG_BIND = { repo: "jlbellonGmail/ai-native", attempt: "1", verdictSha256: "d".repeat(64), verdictRun: { id: "42", attempt: "1" } };
const MG_TOKEN = `AI-NATIVE-APPROVE repo=jlbellonGmail/ai-native run=42 attempt=1 head=${HEAD} verdict=sha256:${"d".repeat(64)}`;

test("acceptance: NEEDS_HUMAN waits for the Environment approval of a pinned human merger, bound to the head SHA", () => {
  const pending = evaluateMergeGateRaw({ config, pr, reviews: [], checkRuns: goodFor(HEAD), acceptance: evaluateAcceptance(v("NEEDS_HUMAN"), { headSha: HEAD }) });
  assert.equal(pending.needsHuman, true);
  assert.equal(pending.conclusion, "failure");
  const a = evaluateAcceptance(v("NEEDS_HUMAN"), { headSha: HEAD });
  assert.equal(a.check.pending, true);
  const approvals = [{ state: "approved", environments: [{ name: "ai-native-human-review" }], user: { login: config.governance.humanMergers[0], id: 7 }, comment: `ok ${MG_TOKEN}` }];
  const ev = approvalEvidence({ approvals, humanMergers: config.governance.humanMergers, runId: 42, headSha: HEAD, findingsDigest: "abc", approvedAt: "2026-11-26T10:00:00Z", ...MG_BIND });
  assert.equal(ev.ok, true);
  assert.deepEqual(ev.record.reviewer, { login: config.governance.humanMergers[0], id: 7 });
  const approved = evaluateAcceptance(v("NEEDS_HUMAN"), { headSha: HEAD, humanReviewed: true, approval: ev });
  assert.deepEqual(approved.findings, []);
  assert.match(approved.check.summary, /"findingsDigest":"abc"/);
  assert.equal(evaluateMergeGateRaw({ config, pr, reviews: [], checkRuns: goodFor(HEAD), humanReviewed: true, expectedHeadSha: HEAD, acceptance: approved }).conclusion, "success");
  // an approval by anyone else (an agent, the App, another Environment) never clears it
  for (const bad of [[{ ...approvals[0], user: { login: "ai-native-worker[bot]", id: 1 } }], [{ ...approvals[0], environments: [{ name: "ai-native-trust" }] }], [{ ...approvals[0], state: "rejected" }], []]) {
    const e = approvalEvidence({ approvals: bad, humanMergers: config.governance.humanMergers, runId: 42, headSha: HEAD, findingsDigest: "abc", ...MG_BIND });
    assert.equal(e.ok, false);
    const r = evaluateAcceptance(v("NEEDS_HUMAN"), { headSha: HEAD, humanReviewed: true, approval: e });
    assert.ok(r.findings.some((f) => f.code === "ACCEPTANCE_BLOCKED"));
  }
  // a human review never turns FAIL or BLOCKED into a pass
  assert.ok(evaluateAcceptance(v("FAIL"), { headSha: HEAD, humanReviewed: true, approval: ev }).findings.length > 0);
  assert.ok(evaluateAcceptance(v("BLOCKED"), { headSha: HEAD, humanReviewed: true, approval: ev }).findings.length > 0);
});

test("R-4: the merge-gate approval is bound to repository, run, attempt, head and verdict digest; replays and mismatches are BLOCKED", () => {
  const merger = config.governance.humanMergers[0];
  const rec = (comment, over = {}) => ({ state: "approved", environments: [{ name: "ai-native-human-review" }], user: { login: merger, id: 7 }, comment, ...over });
  const ev = (approvals, over = {}) => approvalEvidence({ approvals, humanMergers: config.governance.humanMergers, runId: 42, headSha: HEAD, findingsDigest: "abc", ...MG_BIND, ...over });
  assert.equal(ev([rec(MG_TOKEN)]).ok, true);
  const swap = (k, val) => MG_TOKEN.replace(new RegExp(`${k}=\\S+`), `${k}=${val}`);
  for (const [approvals, over, re] of [
    [[rec("approved")], {}, /not bound to this verdict: its comment must contain "AI-NATIVE-APPROVE/],
    [[], {}, /no approval record/],
    // replay of an approval of another attempt, run, head, verdict or repository
    [[rec(swap("attempt", "2"))], {}, /bound to a different repository, run, attempt, head or verdict/],
    [[rec(swap("run", "41"))], {}, /bound to a different/],
    [[rec(swap("head", "e".repeat(40)))], {}, /bound to a different/],
    [[rec(swap("verdict", `sha256:${"c".repeat(64)}`))], {}, /bound to a different/],
    [[rec(swap("repo", "someone/fork"))], {}, /bound to a different/],
    // a matching approval next to a discrepant record (e.g. a rejected one naming another verdict) is a discrepancy
    [[rec(MG_TOKEN), rec(swap("verdict", `sha256:${"c".repeat(64)}`), { state: "rejected" })], {}, /bound to a different/],
    // the right token from someone who is not a pinned human merger
    [[rec(MG_TOKEN, { user: { login: "ai-native-worker[bot]", id: 1 } })], {}, /not a pinned human merger/],
    // the verdict of an earlier attempt (partial re-run) or of another run
    [[rec(MG_TOKEN)], { verdictRun: { id: "42", attempt: "2" } }, /re-run all jobs/],
    [[rec(MG_TOKEN)], { verdictRun: { id: "41", attempt: "1" } }, /not produced by this run/],
    [[rec(MG_TOKEN)], { verdictRun: null }, /not produced by this run/],
    // no verdict bytes, no binding
    [[rec(MG_TOKEN)], { verdictSha256: null }, /invalid verdict digest/],
  ]) {
    const e = ev(approvals, over);
    assert.equal(e.ok, false, JSON.stringify({ approvals, over }));
    assert.match(e.reason, re, JSON.stringify({ approvals, over }));
    assert.ok(evaluateAcceptance(v("NEEDS_HUMAN"), { headSha: HEAD, humanReviewed: true, approval: e }).findings.some((f) => f.code === "ACCEPTANCE_BLOCKED"));
  }
  // the pending check tells the human the exact token; without a token it says the approval cannot be bound
  assert.match(evaluateAcceptance(v("NEEDS_HUMAN"), { headSha: HEAD, token: MG_TOKEN }).check.summary, /must contain exactly:\n\n {4}AI-NATIVE-APPROVE repo=jlbellonGmail\/ai-native run=42 attempt=1 /);
  assert.match(evaluateAcceptance(v("NEEDS_HUMAN"), { headSha: HEAD }).check.summary, /cannot be bound/);
});

test("acceptance: the verdict file is read bounded and never through a symlink", async () => {
  const { mkdtempSync, writeFileSync, symlinkSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const d = mkdtempSync(join(tmpdir(), "verdict-"));
  try {
    writeFileSync(join(d, "v.json"), JSON.stringify(v("PASS")));
    assert.equal(readVerdict(join(d, "v.json")).status, "PASS");
    assert.equal(readVerdict(join(d, "missing.json")), null);
    writeFileSync(join(d, "big.json"), "x".repeat(1024 * 1024 + 1));
    assert.equal(readVerdict(join(d, "big.json")), null);
    writeFileSync(join(d, "bad.json"), "{ nope");
    assert.equal(readVerdict(join(d, "bad.json")), null);
    if (process.platform !== "win32") {
      symlinkSync(join(d, "v.json"), join(d, "link.json"));
      assert.equal(readVerdict(join(d, "link.json")), null);
    }
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("acceptance workflow boundary: acceptance-analyze holds no secret and no Environment; holders read only the verdict", () => {
  const wf = read(".github/workflows/merge-gate.yml");
  const jobs = Object.fromEntries(wf.slice(wf.indexOf("\njobs:")).split(/\n(?= {2}[A-Za-z0-9_-]+:\s*$)/m).slice(1).map((j) => [j.trim().split(":")[0], j]));
  const analyze = jobs["acceptance-analyze"];
  assert.ok(analyze, "acceptance-analyze job exists");
  assert.doesNotMatch(analyze, /secrets\./i);
  assert.doesNotMatch(analyze, /\n {4}environment:/);
  assert.match(analyze, /ref: \$\{\{ github\.event\.pull_request\.base\.sha \}\}/);
  assert.match(analyze, /runtime\/acceptance\/verdict\.mjs/);
  for (const holder of ["merge-gate", "finalize"]) {
    const j = jobs[holder];
    assert.match(j, /name: acceptance-verdict/);
    assert.match(j, /ACCEPTANCE_VERDICT: acceptance-verdict\/verdict\.json/);
    assert.doesNotMatch(j, /refs\/pull|refs\/candidate|gh run download|verdict\.mjs/, `${holder} must not read candidate data`);
  }
});

test("R-4 (Codex review of 8248c5b): one unambiguous bound record; malformed bindings refused; earlier attempts are history; evidence is the authorised record", () => {
  const merger = config.governance.humanMergers[0];
  const env = (name) => [{ name }];
  const rec = (comment, over = {}) => ({ state: "approved", environments: env("ai-native-human-review"), user: { login: merger, id: 7 }, comment, ...over });
  const ev = (approvals, over = {}) => approvalEvidence({ approvals, humanMergers: config.governance.humanMergers, runId: 42, headSha: HEAD, findingsDigest: "abc", ...MG_BIND, ...over });
  for (const [approvals, re] of [
    // a valid token next to a malformed binding in the same Environment's records
    [[rec(MG_TOKEN), rec("AI-NATIVE-APPROVE repo=jlbellonGmail/ai-native run=42", { state: "rejected" })], /malformed/],
    [[rec(`${MG_TOKEN} AI-NATIVE-APPROVE garbage`)], /malformed/],
    // an "earlier attempt" token whose head or verdict is malformed is not history (Codex re-review of f990a27)
    [[rec(MG_TOKEN.replace("attempt=1", "attempt=0")), rec(MG_TOKEN)], /malformed/],
    // two records carry the token (two approvals, or an approval and a rejection): ambiguous
    [[rec(MG_TOKEN), rec(MG_TOKEN)], /2 records .* carry this verdict's token: the approval is ambiguous/],
    [[rec(MG_TOKEN), rec(MG_TOKEN, { state: "rejected" })], /ambiguous/],
    // the only record with the token was a rejection
    [[rec(MG_TOKEN, { state: "rejected" }), rec("ok")], /is 'rejected', not approved/],
  ]) {
    const e = ev(approvals);
    assert.equal(e.ok, false, JSON.stringify(approvals));
    assert.match(e.reason, re, JSON.stringify(approvals));
  }
  // a full re-run (attempt 2): the attempt-1 approval is history, the attempt-2 token approves
  const t2 = MG_TOKEN.replace("attempt=1", "attempt=2");
  const second = ev([rec(MG_TOKEN), rec(t2)], { attempt: "2", verdictRun: { id: "42", attempt: "2" } });
  const badHistory = ev([rec(MG_TOKEN.replace(/head=\S+/, "head=nothex")), rec(t2)], { attempt: "2", verdictRun: { id: "42", attempt: "2" } });
  assert.equal(badHistory.ok, false);
  assert.match(badHistory.reason, /malformed/);
  assert.equal(second.ok, true, second.reason);
  assert.equal(second.record.token, t2);
  // the evidence names the authorised approver, even when a record of ANOTHER Environment carries the same token first
  const other = { state: "approved", environments: env("ai-native-trust"), user: { login: "someone-else", id: 99 }, comment: MG_TOKEN };
  const named = ev([other, rec(MG_TOKEN)]);
  assert.equal(named.ok, true, named.reason);
  assert.deepEqual(named.record.reviewer, { login: merger, id: 7 });
});

test("R-4: a rejected, failed or timed-out human review publishes BLOCKED, never a pending check", () => {
  const pending = { needsHuman: true, conclusion: "failure", title: "pending", findings: [{ code: "ACCEPTANCE_HUMAN_REVIEW", detail: "x" }] };
  for (const ended of ["failure", "cancelled"]) {
    const t = terminalReview(pending, ended);
    assert.equal(t.needsHuman, false);
    assert.equal(t.conclusion, "failure");
    assert.ok(t.findings.some((f) => f.code === "HUMAN_REVIEW_NOT_APPROVED"));
    const a = evaluateAcceptance(v("NEEDS_HUMAN"), { headSha: HEAD, reviewEnded: ended, token: MG_TOKEN });
    assert.equal(a.check.pending, false);
    assert.equal(a.check.conclusion, "failure");
  }
  assert.equal(terminalReview(pending, null), pending);
  const done = { needsHuman: false, conclusion: "success", title: "ok", findings: [] };
  assert.equal(terminalReview(done, "failure"), done, "only a pending verdict becomes terminal");
});
