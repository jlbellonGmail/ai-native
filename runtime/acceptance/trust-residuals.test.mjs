// Residuals R-2 and R-3 of v4.1.0 (PR #190 body; V4.1.0-STATE.md), closed in the trusted verdict path (R-1 is closed
// structurally by BASE-pinned cases: runtime/acceptance/case-pinning.test.mjs):
//   R-2 the verdict judges an older BASE than the merge produces, or the check is not strict -> BLOCKED
//   R-3 a consumer whose caller workflow, Environment and reviewers are candidate-editable -> BLOCKED
// Adversarial: each attack below would PASS without the control and must not PASS with it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyze } from "./verdict.mjs";
import { closureRun } from "./ci-closure.mjs";
import { codeownersFor, codeownersPattern, targetProtection, mayMatchWorkflow, coversAllWorkflows, workflowOwnershipGap, nonCanonicalLine } from "./target-protection.mjs";
import { makeConsumer, git, put, BUGGY_SRC, GOOD_SRC, CONTRACT } from "./acceptance.fixture.mjs";

const CALLER = ".github/workflows/l3.yml";

/** A consumer whose `main` already holds the feature, its contract and its cases; `candidate` branches from it. */
function established() {
  const dir = makeConsumer();
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "feature with acceptance");
  git(dir, "checkout", "-q", "main");
  git(dir, "merge", "-q", "--ff-only", "feature/001-slugify");
  git(dir, "checkout", "-q", "-b", "candidate");
  return dir;
}
const commit = (dir, msg) => { git(dir, "add", "-A"); git(dir, "commit", "-qm", msg); return git(dir, "rev-parse", "HEAD"); };

// `cache` (a Map) reuses one closure per (head, main tip): the closure is the slow part, the analysis is not
async function verdictOf(dir, { protection = null, base = git(dir, "rev-parse", "main"), cache = null } = {}) {
  const head = git(dir, "rev-parse", "HEAD");
  const key = `${head}:${git(dir, "rev-parse", "main")}`;
  let c = cache?.get(key);
  if (!c) {
    const out = mkdtempSync(join(tmpdir(), "r1-closure-"));
    const r = await closureRun({ project: dir, base: "main", outDir: out, log: () => {} });
    c = { out, log: r.anchors.join("\n") };
    cache?.set(key, c);
  }
  try {
    const p = protection && !protection.missing && !("expectedBaseTip" in protection) ? { ...protection, expectedBaseTip: git(dir, "rev-parse", "main") } : protection;
    return analyze({ repo: dir, base, head, closureDir: c.out, closureLog: c.log, run: { path: ".github/workflows/ci.yml", event: "pull_request", headSha: head, id: 1, attempt: 1 }, protection: p });
  } finally { if (!cache) rmSync(c.out, { recursive: true, force: true }); }
}
const dropCache = (cache) => { for (const c of cache.values()) rmSync(c.out, { recursive: true, force: true }); };
const kinds = (v) => v.findings.map((f) => f.kind);
// the fixture runner is at the restricted tier, so every closure also carries CLOSURE_NOT_ISOLATED (a human finding
// unrelated to these attacks); "clean" = no reason and no finding other than that one
// and, since R-1 is structural, CASES_NOT_PINNED: these R-2/R-3 fixtures do not pin cases at BASE (case-pinning.test.mjs
// covers pinned features), so their feature is judged by its own cases and is a human finding
const clean = (v) => v.status === "NEEDS_HUMAN" && v.reasons.length === 0 && kinds(v).every((k) => k === "CLOSURE_NOT_ISOLATED" || k === "CASES_NOT_PINNED");

// ---- R-1 -----------------------------------------------------------------------------------------------------------

// ---- R-2 / R-3 -----------------------------------------------------------------------------------------------------

const APP = 5170488; // a pinned App (the platform's trust App in this repository)
const CTX = "l3 / acceptance-governance";
const strictRules = (context, { integration = context === "ai-native/merge-gate" ? APP : 15368, strict = true, pr = {} } = {}) => [
  { type: "pull_request", parameters: { required_approving_review_count: 1, require_code_owner_review: true, dismiss_stale_reviews_on_push: true, ...pr } },
  { type: "required_status_checks", parameters: { strict_required_status_checks_policy: strict, required_status_checks: [{ context, integration_id: integration }] } },
];
const OWNERS = { path: ".github/CODEOWNERS", text: "# owners\n* @acme/devs\n/.github/ @acme/maintainers\n" };
const NO_ERRORS = { errors: [] };
const WORKFLOWS = [".github/workflows/l3.yml", ".github/workflows/ci.yml"];

test("R-2 rules: THIS gate's exact check, from its expected source, required by a strict rule; anything else is BLOCKED", () => {
  const platform = (rules, over = {}) => targetProtection({ rules, requiredContext: "ai-native/merge-gate", mode: "platform", appId: APP, ...over });
  assert.deepEqual(platform(strictRules("ai-native/merge-gate")), { ok: true, reasons: [] });
  for (const [rules, re, over] of [
    [null, /could not be read/],
    [{ message: "Not Found" }, /could not be read/],
    [[null], /could not be read/],
    [[], /does not require the check 'ai-native\/merge-gate'/],
    [strictRules("pr-gate"), /does not require the check/],
    [strictRules("ai-native/merge-gate", { strict: false }), /without "Require branches to be up to date/],
    // Codex review of 8248c5b: the source matters. "Any source" or GitHub Actions (which any workflow can post as)
    // is not the pinned App
    [strictRules("ai-native/merge-gate", { integration: null }), /from the trust App 5170488/],
    [strictRules("ai-native/merge-gate", { integration: 15368 }), /from the trust App 5170488/],
    [strictRules("ai-native/merge-gate", { integration: "5170488" }), /from the trust App 5170488/],
    // Codex re-review of f990a27: a strict rule pinned to ANOTHER App does not require the trust App's check
    [strictRules("ai-native/merge-gate", { integration: 4242 }), /from the trust App 5170488/],
    [strictRules("ai-native/merge-gate"), /trust App id is not configured at BASE/, { appId: null }],
    [strictRules("ai-native/merge-gate"), /trust App id is not configured at BASE/, { appId: 15368 }],
    [strictRules("ai-native/merge-gate"), /unknown protection mode/, { mode: "bogus" }],
    [strictRules("ai-native/merge-gate"), /unknown protection mode/, { mode: undefined }],
    [strictRules("ai-native/merge-gate"), /exact check name is unknown/, { requiredContext: "" }],
  ]) {
    const t = platform(rules, over);
    assert.equal(t.ok, false, JSON.stringify({ rules, over }));
    assert.match(t.reasons.join("\n"), re, JSON.stringify({ rules, over }));
  }
  // consumers: the run's own "<caller job> / acceptance-governance", exactly; another caller job's check does not count
  const consumer = (rules, ctx = CTX) => targetProtection({ rules, requiredContext: ctx, mode: "consumer", callerPath: CALLER, codeowners: OWNERS, codeownersErrors: NO_ERRORS, workflowFiles: WORKFLOWS });
  assert.equal(consumer(strictRules(CTX)).ok, true);
  for (const rules of [strictRules("other / acceptance-governance"), strictRules("acceptance-governance"), strictRules(CTX, { integration: null }), strictRules(CTX, { integration: APP })]) {
    assert.equal(consumer(rules).ok, false, JSON.stringify(rules));
  }
});

test("R-3 rules: code-owner review dismissed on push, CODEOWNERS owning the caller and every CODEOWNERS location, no GitHub errors", () => {
  const ok = targetProtection({ rules: strictRules(CTX), requiredContext: CTX, mode: "consumer", callerPath: CALLER, codeowners: OWNERS, codeownersErrors: NO_ERRORS, workflowFiles: WORKFLOWS });
  assert.deepEqual(ok, { ok: true, reasons: [] });
  const consumer = (over) => targetProtection({ rules: strictRules(CTX), requiredContext: CTX, mode: "consumer", callerPath: CALLER, codeowners: OWNERS, codeownersErrors: NO_ERRORS, workflowFiles: WORKFLOWS, ...over });
  for (const [over, re] of [
    [{ rules: [strictRules(CTX)[1]] }, /does not require a code-owner review/],
    [{ rules: strictRules(CTX, { pr: { required_approving_review_count: 0 } }) }, /does not require a code-owner review/],
    // a JSON `true` is not a count (Codex review of 8248c5b)
    [{ rules: strictRules(CTX, { pr: { required_approving_review_count: true } }) }, /does not require a code-owner review/],
    [{ rules: strictRules(CTX, { pr: { require_code_owner_review: "true" } }) }, /does not require a code-owner review/],
    // an owner's approval of one caller edit must not survive a rewrite of the caller
    [{ rules: strictRules(CTX, { pr: { dismiss_stale_reviews_on_push: false } }) }, /not dismissed on a new push/],
    [{ codeowners: null }, /no CODEOWNERS file/],
    [{ codeowners: { path: "elsewhere/CODEOWNERS", text: "* @a\n" } }, /no CODEOWNERS file/],
    [{ codeowners: { path: ".github/CODEOWNERS", text: null } }, /\(\.github\/CODEOWNERS\) could not be read/],
    // the last matching line wins: an owner-less line for the workflows directory unsets the owners
    [{ codeowners: { path: ".github/CODEOWNERS", text: "* @acme/devs\n/.github/workflows/\n" } }, /assigns no owner to \.github\/workflows\/l3\.yml/],
    [{ codeowners: { path: ".github/CODEOWNERS", text: "/.github/ @acme/devs\n" } }, /assigns no owner to CODEOWNERS/],
    // `/.github/*` owns .github/CODEOWNERS but not the nested caller workflow
    [{ codeowners: { path: ".github/CODEOWNERS", text: "/.github/* @acme/devs\n/CODEOWNERS @acme/devs\n/docs/ @acme/devs\n" } }, /assigns no owner to \.github\/workflows\/l3\.yml/],
    // root CODEOWNERS owns itself and the caller, but not the higher-priority .github/CODEOWNERS a PR could add
    [{ codeowners: { path: "CODEOWNERS", text: "/CODEOWNERS @acme/devs\n/.github/workflows/ @acme/devs\n/docs/ @acme/devs\n" } }, /assigns no owner to \.github\/CODEOWNERS/],
    // GitHub's own validation: an owner without write access, an invalid line, or an unreadable answer
    [{ codeownersErrors: { errors: [{ kind: "Unknown owner", message: "Unknown owner on line 2: make sure @ghost exists and has write access" }] } }, /1 CODEOWNERS error.*@ghost/],
    [{ codeownersErrors: null }, /validation could not be read/],
    [{ codeownersErrors: { errors: "none" } }, /validation could not be read/],
    [{ callerPath: "../x.yml" }, /caller workflow path of this run is unknown/],
    // Codex review of f536e04: every workflow, and a NEW one, must be owned (another workflow job could post the
    // same required check name from GitHub Actions when the genuine caller does not run)
    [{ workflowFiles: null }, /workflows at the target tip could not be listed/],
    [{ codeowners: { path: ".github/CODEOWNERS", text: "/.github/workflows/l3.yml @acme/devs\n/.github/CODEOWNERS @acme/devs\n/CODEOWNERS @acme/devs\n/docs/ @acme/devs\n" } }, /assigns no owner to \.github\/workflows\/ci\.yml/],
    [{ codeowners: { path: ".github/CODEOWNERS", text: "/.github/workflows/l3.yml @acme/devs\n/.github/workflows/ci.yml @acme/devs\n/.github/CODEOWNERS @acme/devs\n/CODEOWNERS @acme/devs\n/docs/ @acme/devs\n" } }, /no line with owners covers every file under \.github\/workflows\//],
  ]) {
    const t = consumer(over);
    assert.equal(t.ok, false, JSON.stringify(over));
    assert.match(t.reasons.join("\n"), re, JSON.stringify(over));
  }
});

test("R-3 CODEOWNERS patterns follow GitHub's rules (anchoring, directories, globs, last match)", () => {
  const m = (pattern, path) => codeownersPattern(pattern).test(path);
  assert.ok(m("*", ".github/workflows/l3.yml"));
  assert.ok(m("/.github/", ".github/workflows/l3.yml"));
  assert.ok(m(".github/", "x/.github/a.yml"), "a trailing-slash pattern without another slash matches at any depth");
  assert.ok(!m("/.github/", "x/.github/a.yml"));
  assert.ok(m("/.github/workflows/*.yml", ".github/workflows/l3.yml"));
  assert.ok(!m("/.github/workflows/*.yml", ".github/workflows/sub/l3.yml"));
  assert.ok(m("**/workflows/", ".github/workflows/l3.yml"));
  assert.ok(m(".github/**", ".github/workflows/l3.yml"));
  assert.ok(m("/.github/workflows/l3.yml", ".github/workflows/l3.yml"));
  assert.ok(!m("/.github/workflows/l3.yaml", ".github/workflows/l3.yml"));
  // Codex re-review of f990a27: a single-level wildcard in the last segment does not reach nested files (GitHub)
  assert.ok(!m("/.github/*", ".github/workflows/l3.yml"));
  assert.ok(m("/.github/*", ".github/CODEOWNERS"));
  assert.ok(!m("docs/*", "docs/build-app/troubleshooting.md"));
  assert.ok(m("docs/*", "docs/getting-started.md"));
  assert.ok(m("*", "deep/nested/file.txt"), "a bare * is unanchored and matches any file");
  assert.deepEqual(codeownersFor("/.github/* @acme/devs\n", ".github/workflows/l3.yml"), []);
  assert.equal(codeownersPattern("!x"), null);
  assert.deepEqual(codeownersFor("* @a\n.github/ @b @c # inline comment\n", ".github/workflows/l3.yml"), ["@b", "@c"]);
  assert.deepEqual(codeownersFor("* @a\n/.github/workflows/l3.yml\n", ".github/workflows/l3.yml"), []);
  assert.deepEqual(codeownersFor("* not-an-owner\n", "x"), []);
});

test("R-2/R-3 in the analyzer: a stale candidate, a moved tip, a non-strict target or an unprotected consumer caller is BLOCKED", async () => {
  const dir = established();
  const cache = new Map();
  try {
    put(dir, ".github/CODEOWNERS", "* @acme/maintainers\n");
    put(dir, CALLER, "on: pull_request\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "owners");
    git(dir, "checkout", "-q", "main");
    git(dir, "merge", "-q", "--ff-only", "candidate");
    git(dir, "checkout", "-q", "candidate");
    put(dir, "src/slugify.mjs", `${GOOD_SRC}\n// refactor\n`);
    commit(dir, "refactor");
    const head = git(dir, "rev-parse", "HEAD");
    const platform = { rules: strictRules("ai-native/merge-gate"), requiredContext: "ai-native/merge-gate", mode: "platform", appId: APP };
    assert.ok(clean(await verdictOf(dir, { cache, protection: platform })));
    // the live tip read by the workflow must be the evaluated base: an event or re-run that carries an older base.sha
    // (or an unreadable tip) is BLOCKED
    for (const tip of ["f".repeat(40), null]) {
      const v = await verdictOf(dir, { cache, protection: { ...platform, expectedBaseTip: tip } });
      assert.equal(v.status, "BLOCKED");
      assert.match(v.reasons.join("\n"), /re-run on the current tip/);
    }
    assert.ok(clean(await verdictOf(dir, { cache, protection: { ...platform, expectedBaseTip: git(dir, "rev-parse", "main") } })));
    // R-2: the target branch moves on (a stricter case set lands); the candidate does not contain it
    git(dir, "checkout", "-q", "main");
    put(dir, "docs/x.md", "new policy\n");
    commit(dir, "base moves");
    git(dir, "checkout", "-q", "candidate");
    const stale = await verdictOf(dir, { cache, protection: platform });
    assert.equal(stale.status, "BLOCKED");
    assert.match(stale.reasons.join("\n"), /does not contain the current tip of the target branch/);
    // without the precondition (old behaviour: merge-base) the same stale head passes: the control is what blocks it
    assert.ok(clean(await verdictOf(dir, { cache, base: git(dir, "merge-base", "main", head) })));
    git(dir, "merge", "-q", "--no-edit", "main");
    const updated = await verdictOf(dir, { cache, protection: platform });
    assert.ok(clean(updated), JSON.stringify(updated.reasons));
    // a non-strict target, unreadable rules, protection inputs missing from the CLI
    for (const protection of [{ ...platform, rules: strictRules("ai-native/merge-gate", { strict: false }) }, { ...platform, rules: null }, { missing: true }]) {
      const v = await verdictOf(dir, { cache, protection });
      assert.equal(v.status, "BLOCKED", JSON.stringify(protection));
    }
    // R-3: a consumer whose rules do not require code-owner review is BLOCKED, whatever its closure says
    const v3 = (rules, extra = {}) => analyze({ repo: dir, base: git(dir, "rev-parse", "main"), head: git(dir, "rev-parse", "HEAD"), closureWorkflow: CALLER, protection: { rules, requiredContext: CTX, mode: "consumer", codeownersErrors: NO_ERRORS, expectedBaseTip: git(dir, "rev-parse", "main"), ...extra } });
    assert.deepEqual(v3(strictRules(CTX)).reasons.filter((r) => /R-[23]/.test(r)), []);
    assert.match(v3([strictRules(CTX)[1]]).reasons.join("\n"), /does not require a code-owner review/);
    assert.equal(v3([strictRules(CTX)[1]]).status, "BLOCKED");
    assert.match(v3(strictRules(CTX), { codeownersErrors: null }).reasons.join("\n"), /validation could not be read/);
    // a caller-only edit (its Environment or reviewer inputs) is CLOSURE_PRODUCER_CHANGED even when no feature closes;
    // under VALID protection it is exactly NEEDS_HUMAN with no reason (Codex review of f536e04)
    git(dir, "reset", "-q", "--hard", "main"); // in this fixture the caller edit is then the candidate's only change
    put(dir, CALLER, "on: pull_request\n# acceptance-reviewers: accomplice\n");
    commit(dir, "caller only");
    const callerOnly = v3(strictRules(CTX));
    assert.deepEqual(callerOnly.reasons, []);
    assert.equal(callerOnly.status, "NEEDS_HUMAN");
    assert.ok(callerOnly.findings.some((f) => f.kind === "CLOSURE_PRODUCER_CHANGED" && f.detail.startsWith(CALLER)), JSON.stringify(callerOnly.findings));
    // Codex review of 83d9f62: a protected analysis without the live tip is BLOCKED (not only through the CLI)
    const noTip = analyze({ repo: dir, base: git(dir, "rev-parse", "main"), head: git(dir, "rev-parse", "HEAD"), closureWorkflow: CALLER, protection: { rules: strictRules(CTX), requiredContext: CTX, mode: "consumer", codeownersErrors: NO_ERRORS } });
    assert.match(noTip.reasons.join("\n"), /live target branch tip was not given/);
    // a higher-priority CODEOWNERS that exists but cannot be read is BLOCKED, never a fall-through to another file
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(dir, ".github/CODEOWNERS"), `* @acme/maintainers\n${"# padding\n".repeat(120000)}`);
    put(dir, "CODEOWNERS", "* @acme/maintainers\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "big codeowners");
    git(dir, "checkout", "-q", "main");
    git(dir, "merge", "-q", "--no-edit", "candidate");
    git(dir, "checkout", "-q", "candidate");
    assert.match(v3(strictRules(CTX)).reasons.join("\n"), /CODEOWNERS file GitHub uses at the target tip \(\.github\/CODEOWNERS\) could not be read/);
  } finally { dropCache(cache); rmSync(dir, { recursive: true, force: true }); }
});

test("CLI: without the protection inputs, or with an unknown mode, the trusted analyzer is BLOCKED (never a skip)", async () => {
  const { spawnSync } = await import("node:child_process");
  const { dirname } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const { writeFileSync } = await import("node:fs");
  const cli = join(dirname(fileURLToPath(import.meta.url)), "verdict.mjs");
  const dir = established();
  const tmp = mkdtempSync(join(tmpdir(), "r2-cli-"));
  try {
    put(dir, "docs/note.md", "x\n");
    commit(dir, "docs");
    const base = git(dir, "rev-parse", "main"), head = git(dir, "rev-parse", "HEAD");
    const rules = join(tmp, "rules.json");
    writeFileSync(rules, JSON.stringify(strictRules("ai-native/merge-gate")));
    const run = (extra) => JSON.parse(spawnSync(process.execPath, [cli, "--repo", dir, "--base", base, "--head", head, ...extra], { encoding: "utf8", env: { ...process.env, GITHUB_RUN_ID: "", GITHUB_RUN_ATTEMPT: "" } }).stdout);
    assert.match(run([]).reasons.join("\n"), /no target branch rules were given/);
    assert.equal(run([]).status, "BLOCKED");
    assert.match(run(["--target-rules", rules, "--required-context", "ai-native/merge-gate", "--protection-mode", "plattform"]).reasons.join("\n"), /unknown protection mode/);
    assert.match(run(["--target-rules", join(tmp, "absent.json"), "--required-context", "ai-native/merge-gate", "--protection-mode", "platform"]).reasons.join("\n"), /could not be read/);
    const app = ["--required-integration-id", String(APP)];
    assert.match(run(["--target-rules", rules, "--required-context", "ai-native/merge-gate", "--protection-mode", "platform", ...app, "--expected-base-tip", ""]).reasons.join("\n"), /re-run on the current tip/);
    // the live tip is mandatory (Codex re-review of f990a27): omitting it is BLOCKED, never a skip
    assert.match(run(["--target-rules", rules, "--required-context", "ai-native/merge-gate", "--protection-mode", "platform", ...app]).reasons.join("\n"), /re-run on the current tip/);
    assert.match(run(["--target-rules", rules, "--required-context", "ai-native/merge-gate", "--protection-mode", "platform", "--expected-base-tip", base]).reasons.join("\n"), /trust App id is not configured/);
    const ok = run(["--target-rules", rules, "--required-context", "ai-native/merge-gate", "--protection-mode", "platform", ...app, "--expected-base-tip", base]);
    assert.deepEqual(ok.reasons, []);
    // the fixture BASE pins no cases: no reason, only the R-1 finding (case-pinning.test.mjs covers pinned BASEs)
    assert.equal(ok.status, "NEEDS_HUMAN");
    assert.deepEqual(ok.findings.map((f) => f.kind), ["CASES_NOT_PINNED"]);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(tmp, { recursive: true, force: true }); }
});

// ---- the trusted workflows wire the controls (a control that is never called protects nothing) ---------------------

test("workflows: merge-gate and l3-consumer pass the target tip, the target rules and the approval binding", async () => {
  const { dirname } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const wf = (f) => readFileSync(join(root, ".github", "workflows", f), "utf8").replaceAll("\r\n", "\n");
  const mg = wf("merge-gate.yml");
  const mgAnalyze = mg.slice(mg.indexOf("\n  acceptance-analyze:\n"), mg.indexOf("\n  merge-gate:\n"));
  assert.ok(!/git merge-base "\$BASE_SHA"/.test(mgAnalyze), "R-2: no merge-base: the policy is the target tip");
  assert.match(mgAnalyze, /gh api "repos\/\$REPO\/rules\/branches\/\$branch" > target-rules\.json 2>\/dev\/null \|\| echo null > target-rules\.json/);
  assert.match(mgAnalyze, /verdict\.mjs --repo \. --base "\$BASE_SHA" --head "\$HEAD_SHA" .*--target-rules target-rules\.json --required-context "\$context" --protection-mode platform --required-integration-id "\$\(jq -r \.mergeGate\.appId governance\/gates\/gates\.json\)" --expected-base-tip "\$\(head -c 40 base-tip\.txt\)" --out verdict\.json/);
  assert.match(mgAnalyze, /gh api "repos\/\$REPO\/git\/ref\/heads\/\$branch" --jq \.object\.sha > base-tip\.txt 2>\/dev\/null \|\| : > base-tip\.txt/);
  assert.match(mgAnalyze, /context=\$\(jq -r \.mergeGate\.checkName governance\/gates\/gates\.json\)/);
  const l3 = wf("l3-consumer.yml");
  const l3Analyze = l3.slice(l3.indexOf("\n  acceptance-analyze:\n"), l3.indexOf("\n  acceptance-human:\n"));
  const l3Gov = l3.slice(l3.indexOf("\n  acceptance-governance:\n"));
  assert.match(l3Analyze, /base="\$BASE_SHA"/);
  assert.ok(!/git -C objects merge-base refs\/candidate\/base/.test(l3Analyze));
  // finalize runs for every terminal review result (Codex re-review of f990a27: each branch is checked)
  const fin = mg.slice(mg.indexOf("\n  finalize:\n"));
  for (const result of ["success", "failure", "cancelled"]) assert.ok(fin.includes(`needs.human-review.result == '${result}'`), result);
  // the three results are alternatives (Codex review of 83d9f62: joined with && the test above would still pass)
  // the actual `if:` expression of the job (not text anywhere in the block)
  assert.equal(fin.split("\n").find((l) => l.startsWith("    if: ")), "    if: ${{ !cancelled() && github.event.pull_request.base.ref == 'main' && needs.merge-gate.result == 'success' && needs.merge-gate.outputs.needs_human == 'true' && (needs.human-review.result == 'success' || needs.human-review.result == 'failure' || needs.human-review.result == 'cancelled') }}");
  assert.match(fin, /if: \$\{\{ !cancelled\(\) && /);
  assert.match(l3Analyze, /BASE: \$\{\{ needs\.l3\.outputs\.base \}\}/);
  assert.match(l3Analyze, /gh api "repos\/\$REPO\/rules\/branches\/\$branch" > target-rules\.json 2>\/dev\/null \|\| echo null > target-rules\.json/);
  assert.match(l3Analyze, /--closure-workflow "\$CALLER" .*--target-rules target-rules\.json --required-context "\$CONTEXT" --protection-mode consumer --codeowners-errors codeowners-errors\.json --expected-base-tip "\$tip" --out verdict\.json/);
  assert.match(l3Analyze, /tip=\$\(gh api "repos\/\$REPO\/git\/ref\/heads\/\$branch" --jq \.object\.sha 2>\/dev\/null\) \|\| tip=""/);
  // one base snapshot for the three jobs (Codex review of f536e04)
  assert.match(l3, /echo "base_sha=\$\(git -C consumer rev-parse --verify "origin\/\$base\^\{commit\}"\)" >> "\$GITHUB_OUTPUT"/);
  assert.match(l3Analyze, /BASE_SHA: \$\{\{ needs\.l3\.outputs\.base_sha \}\}[\s\S]*base="\$BASE_SHA"/);
  const l3Closure = l3.slice(l3.indexOf("\n  acceptance-closure:\n"), l3.indexOf("\n  acceptance-analyze:\n"));
  assert.match(l3Closure, /ci-closure\.mjs --project consumer --base "\$BASE_SHA" --out/);
  // Codex review of c9c829a: the bindings themselves (removing one would leave the steps above unchanged), and the lock
  // read and the L3 gate on the same snapshot SHA, never on the branch name
  assert.match(l3, /\n      base_sha: \$\{\{ steps\.base\.outputs\.base_sha \}\}\n/);
  assert.match(l3Closure, /\n          BASE_SHA: \$\{\{ needs\.l3\.outputs\.base_sha \}\}\n/);
  // each binding in ITS step (Codex review of e2d35d3: a global count stays green if one moves elsewhere)
  const stepOf = (name) => { const i = l3.indexOf(`      - name: ${name}`); assert.ok(i > 0, name); const j = l3.indexOf("\n      - name: ", i + 1); return l3.slice(i, j < 0 ? undefined : j); };
  for (const name of ["Read the locks and pick the trust root (base lock first, then the head lock)", "L3 consumer gate"]) {
    assert.match(stepOf(name), /\n          BASE_SHA: \$\{\{ steps\.base\.outputs\.base_sha \}\}\n/, name);
  }
  // a git failure must stop the step: strict mode on, never switched off (Codex review of 50e870c)
  assert.match(stepOf("Read the locks and pick the trust root (base lock first, then the head lock)"), /\n        run: \|\n          set -euo pipefail\n/);
  assert.doesNotMatch(stepOf("Read the locks and pick the trust root (base lock first, then the head lock)"), /errexit|\bset\b[^\n]*\+|\|\| true/);
  assert.match(stepOf("Read the locks and pick the trust root (base lock first, then the head lock)"), /lock_entry=\$\(git -C consumer ls-tree "\$BASE_SHA" -- ai-native\.lock\.json\)\n          if \[ -n "\$lock_entry" \]; then\n            git -C consumer show "\$BASE_SHA:ai-native\.lock\.json"/);
  assert.match(stepOf("L3 consumer gate"), /--base "\$BASE_SHA" --require-base/);
  assert.match(l3, /git -C consumer show "\$BASE_SHA:ai-native\.lock\.json"/);
  assert.match(l3, /l3\.mjs --project consumer --cache "\$RUNNER_TEMP\/ai-native-cache" --base "\$BASE_SHA" --require-base/);
  assert.doesNotMatch(l3, /origin\/\$BASE:ai-native\.lock\.json|--base "origin\/\$BASE"/);
  assert.match(l3Analyze, /CONTEXT: \$\{\{ steps\.run\.outputs\.context \}\}/);
  // the exact decision-job name of THIS run, derived from this analyze job's own name
  assert.ok(l3Analyze.includes(`select(.name == "acceptance-analyze" or (.name | endswith(" / acceptance-analyze")))] | if length == 1 then (.[0].name | sub("acceptance-analyze$"; "acceptance-governance")) else empty end') || context=""`));
  // GitHub's CODEOWNERS validation of the evaluated base SHA (one snapshot), not of the moving branch name
  assert.match(l3Analyze, /base="\$BASE_SHA"[\s\S]*gh api "repos\/\$REPO\/codeowners\/errors\?ref=\$base" > codeowners-errors\.json 2>\/dev\/null \|\| echo null > codeowners-errors\.json/);
  // a base-ref override naming another branch than the PR's target is refused
  assert.match(l3, /if \[ -n "\$EVENT_BASE" \] && \[ -n "\$BASE_REF" \] && \[ "\$BASE_REF" != "\$EVENT_BASE" \]; then echo "::error::base-ref/);
  // the documented caller example grants what the acceptance jobs read with
  assert.match(l3, /#       permissions: \{ contents: read, actions: read \}\n#       uses: jlbellonGmail\/ai-native\/\.github\/workflows\/l3-consumer\.yml@/);
  assert.match(l3Analyze, /approval-binding\.mjs --repo "\$REPO" --run-id "\$GITHUB_RUN_ID" --attempt "\$GITHUB_RUN_ATTEMPT" --head "\$HEAD_SHA" --verdict-sha256 "\$sha"/);
  assert.match(l3Gov, /ENVIRONMENT: \$\{\{ inputs\.acceptance-environment \}\}\n        run: \|\n          set -euo pipefail\n          gh api "repos\/\$REPO\/actions\/runs\/\$RUN_ID\/approvals"/);
  assert.match(l3Gov, /gh api "repos\/\$REPO\/environments\/\$env_name" > environment\.json 2>\/dev\/null \|\| echo null > environment\.json/);
  assert.match(l3Gov, /--environment-config environment\.json --repo "\$REPO" --run-id "\$GITHUB_RUN_ID" --attempt "\$GITHUB_RUN_ATTEMPT"$/m);
});

// ---- Codex review of c9c829a ---------------------------------------------------------------------------------------

test("R-3 (Codex reviews of c9c829a and e2d35d3): every new workflow name is owned, proven structurally", () => {
  const consumer = (text) => targetProtection({ rules: strictRules(CTX), requiredContext: CTX, mode: "consumer", callerPath: CALLER, codeowners: { path: ".github/CODEOWNERS", text }, codeownersErrors: NO_ERRORS, workflowFiles: WORKFLOWS });
  const locations = "/.github/CODEOWNERS @acme/devs\n/CODEOWNERS @acme/devs\n/docs/ @acme/devs\n";
  for (const cover of ["/.github/workflows/", "/.github/workflows/*", ".github/workflows/**", "/.github/", "* ", "**", "workflows/"]) {
    assert.deepEqual(consumer(`${locations}${cover} @acme/devs\n`), { ok: true, reasons: [] }, cover);
  }
  // per-extension or partial rules do not prove every name: owning `*.yml` left `.yaml` workflows unowned (c9c829a),
  // and rules owning the existing workflows and some sample names left other names unowned (e2d35d3)
  for (const partial of ["/.github/workflows/*.yml @acme/devs\n", "/.github/workflows/*.yml @acme/devs\n/.github/workflows/*.yaml @acme/devs\n",
    "/.github/workflows/l3.yml @acme/devs\n/.github/workflows/ci.yml @acme/devs\n/.github/workflows/ai-native-probe-new-workflow.y*ml @acme/devs\n/.github/workflows/.y*ml @acme/devs\n/.github/workflows/z*.yaml @acme/devs\n/.github/workflows/?.yml @acme/devs\n"]) {
    const t = consumer(`${locations}${partial}`);
    assert.equal(t.ok, false, partial);
    assert.match(t.reasons.join("\n"), /no line with owners covers every file under \.github\/workflows\//, partial);
  }
  // a LATER line without owners for some names unsets them
  for (const gap of ["/.github/workflows/z*.yml", ".github/workflows/z*", "z*.yaml", "evil.yml", "EVIL.YML", "/.github/*/x.yml", "**/z*.yml", "workflows/", "/.github/", "z*.yml not-an-owner"]) {
    const t = consumer(`${locations}/.github/workflows/ @acme/devs\n${gap}\n`);
    assert.equal(t.ok, false, gap);
    assert.match(t.reasons.join("\n"), /line without owners after the covering rule may match a workflow file/, gap);
  }
  // an owner-less line BEFORE the covering rule is overridden by it; owner-less lines that cannot reach a workflow
  for (const safe of ["/.github/workflows/z*.yml\n/.github/workflows/ @acme/devs\n", "/.github/workflows/ @acme/devs\n/docs/draft.md\n", "/.github/workflows/ @acme/devs\n/src/**\n",
    "/.github/workflows/ @acme/devs\nnotes.txt\n", "/.github/workflows/ @acme/devs\n/.github/ISSUE_TEMPLATE/\n", "/.github/workflows/ @acme/devs\n/.github/workflows/sub/x.yml\n"]) {
    assert.deepEqual(consumer(`${locations}${safe}`), { ok: true, reasons: [] }, safe);
  }
  // the closed list of covering forms really matches any direct child under codeownersPattern (names of any shape)
  const names = ["a.yml", "Z.YAML", ".yml", "-x.yaml", "a b.yml", "\u0001.yml", "x", "ü.yml", "a\nb.yml", "a\rb.yaml", "a b.yml", "a b.yaml"];
  for (const form of ["*", "**", ".github", "workflows", ".github/", "workflows/", "/.github", "/.github/workflows", "/.github/workflows/", "/.github/workflows/*", "/.github/workflows/**", "/.github/**", "/**", "**/*", ".github/workflows", ".github/workflows/*"]) {
    assert.equal(coversAllWorkflows(form), true, form);
    for (const n of names) assert.ok(codeownersPattern(form).test(`.github/workflows/${n}`), `${form} ${n}`);
  }
  // directory-only wildcard forms match subdirectories, not the workflow files (Codex review of 50e870c)
  for (const form of ["/.github/workflows/*/", ".github/workflows/*/", "/.github/workflows/**/", "/.github/**/", "*/", "**/", "/*/", "/**/", "/**/*/"]) {
    assert.equal(coversAllWorkflows(form), false, form);
    const t = targetProtection({ rules: strictRules(CTX), requiredContext: CTX, mode: "consumer", callerPath: CALLER, codeowners: { path: ".github/CODEOWNERS", text: `${locations}/.github/workflows/l3.yml @acme/devs\n/.github/workflows/ci.yml @acme/devs\n${form} @acme/devs\n` }, codeownersErrors: NO_ERRORS, workflowFiles: WORKFLOWS });
    assert.equal(t.ok, false, form);
  }
  for (const form of ["/*", "*.yml", "/.github/workflows/*.y*ml", "/.github/*", "?*", "/.github/workflows/?*", "docs/", "!x"]) assert.equal(coversAllWorkflows(form), false, form);
  assert.equal(workflowOwnershipGap(""), workflowOwnershipGap("# nothing\n"));
  assert.equal(mayMatchWorkflow("*"), true);
  assert.equal(mayMatchWorkflow("/.github/workflows"), true);
  assert.equal(mayMatchWorkflow("/docs/*"), false);
  // patterns the matcher refuses may still match under GitHub's rules (escapes): fail closed (Codex review of e3badef)
  assert.equal(mayMatchWorkflow("/.github/workflows/new\\.yml"), true);
});

test("R-3 in the analyzer (Codex review of c9c829a): a DIRECTORY at a higher-priority CODEOWNERS path is not the file in use", () => {
  const dir = established();
  try {
    put(dir, ".github/CODEOWNERS/README.md", "a directory, not a CODEOWNERS file\n");
    put(dir, "CODEOWNERS", "* @acme/maintainers\n");
    commit(dir, "root CODEOWNERS; a directory at .github/CODEOWNERS");
    git(dir, "checkout", "-q", "main");
    git(dir, "merge", "-q", "--ff-only", "candidate");
    git(dir, "checkout", "-q", "candidate");
    const tip = git(dir, "rev-parse", "main");
    const v = analyze({ repo: dir, base: tip, head: tip, closureWorkflow: CALLER, protection: { rules: strictRules(CTX), requiredContext: CTX, mode: "consumer", codeownersErrors: NO_ERRORS, expectedBaseTip: tip } });
    // before: the name-only listing picked the directory, whose "text" is unreadable, so the consumer was BLOCKED
    assert.deepEqual(v.reasons.filter((r) => /R-[23]/.test(r)), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("R-3 in the analyzer (Codex review of e2d35d3): a symlink or submodule at a CODEOWNERS path is BLOCKED, never parsed or skipped", () => {
  for (const kind of ["symlink", "submodule"]) {
    const dir = established();
    try {
      put(dir, "CODEOWNERS", "* @acme/maintainers\n");
      put(dir, "owners.txt", "* @acme/maintainers\n");
      commit(dir, "root CODEOWNERS");
      // write the entry with plumbing: a symlink needs no filesystem support, a submodule needs no other repository
      const mode = kind === "symlink" ? "120000" : "160000";
      if (kind === "symlink") put(dir, "link-text.txt", "../owners.txt");
      const sha = kind === "symlink" ? git(dir, "hash-object", "-w", "link-text.txt") : git(dir, "rev-parse", "HEAD");
      git(dir, "update-index", "--add", "--cacheinfo", `${mode},${sha},.github/CODEOWNERS`);
      git(dir, "commit", "-qm", `${kind} at .github/CODEOWNERS`);
      git(dir, "checkout", "-q", "main");
      git(dir, "merge", "-q", "--ff-only", "candidate");
      git(dir, "checkout", "-q", "candidate");
      const tip = git(dir, "rev-parse", "main");
      assert.match(git(dir, "ls-tree", tip, "--", ".github/CODEOWNERS"), new RegExp(`^${mode} `), kind);
      const v = analyze({ repo: dir, base: tip, head: tip, closureWorkflow: CALLER, protection: { rules: strictRules(CTX), requiredContext: CTX, mode: "consumer", codeownersErrors: NO_ERRORS, expectedBaseTip: tip } });
      assert.equal(v.status, "BLOCKED", kind);
      assert.match(v.reasons.join("\n"), /CODEOWNERS location \.github\/CODEOWNERS at the target tip is a symlink or submodule/, kind);
      // CODEOWNERS is a consumer precondition only: the platform mode is not blocked by it (Codex review of e3badef)
      const platform = analyze({ repo: dir, base: tip, head: tip, closureWorkflow: CALLER, protection: { rules: strictRules("ai-native/merge-gate"), requiredContext: "ai-native/merge-gate", mode: "platform", appId: APP, expectedBaseTip: tip } });
      assert.deepEqual(platform.reasons.filter((r) => /R-[23]/.test(r)), [], kind);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("R-3 (Codex review of 5e7f0d2): CODEOWNERS outside the canonical subset is BLOCKED, never interpreted", () => {
  const consumer = (text) => targetProtection({ rules: strictRules(CTX), requiredContext: CTX, mode: "consumer", callerPath: CALLER, codeowners: { path: ".github/CODEOWNERS", text }, codeownersErrors: NO_ERRORS, workflowFiles: WORKFLOWS });
  const good = "# owners\n/.github/CODEOWNERS @acme/devs\n/CODEOWNERS @acme/devs\n/docs/ @acme/devs\n/.github/workflows/ @acme/devs # CI\r\n";
  assert.deepEqual(consumer(good), { ok: true, reasons: [] });
  assert.equal(nonCanonicalLine(good), null);
  for (const [line, re] of [
    // a U+2028 inside an inline comment exposed an owner token to the local parser: the rule looked owned
    ["z*.yml # note @acme/devs", /outside printable ASCII/],
    ["z*.yml @acme/devs", /outside printable ASCII/],
    ["/.github/workflows/new\\.yml", /escape or a character range/],
    ["/.github/workflows/[a-z]*.yml", /escape or a character range/],
    ["!/.github/workflows/x.yml", /negated pattern/],
    ["//.github/workflows/ @acme/devs", /repeated '\/'/],
    ["/.github//workflows/ @acme/devs", /repeated '\/'/],
    ["z*.yml\v@acme/devs", /outside printable ASCII/],
    // `**` inside a segment stays in that segment for GitHub but crossed `/` locally (Codex review of 0bfcf3e)
    ["/**CODEOWNERS @acme/devs", /'\*\*' inside a path segment/],
    ["docs/**.md @acme/devs", /'\*\*' inside a path segment/],
    ["/.github/***/x.yml", /'\*\*' inside a path segment/],
    // escapes and negations: blocked by the subset alone, the file is not interpreted
    ["/.github/workflows/new\\.yml", /escape or a character range/],
    ["!x.yml", /negated pattern/],
  ]) {
    const t = consumer(`${good}${line}\n`);
    assert.equal(t.ok, false, JSON.stringify(line));
    assert.match(t.reasons.join("\n"), re, JSON.stringify(line));
    assert.match(t.reasons.join("\n"), /on line 6: outside the canonical subset/, JSON.stringify(line));
  }
  // the attack of the review: a root CODEOWNERS owning the workflows and, apparently, .github/CODEOWNERS
  const attack = targetProtection({ rules: strictRules(CTX), requiredContext: CTX, mode: "consumer", callerPath: CALLER, codeowners: { path: "CODEOWNERS", text: "/**CODEOWNERS @acme/devs\n/.github/workflows/ @acme/devs\n/docs/ @acme/devs\n" }, codeownersErrors: NO_ERRORS, workflowFiles: WORKFLOWS });
  assert.equal(attack.ok, false);
  // a non-canonical file is not interpreted: the only CODEOWNERS reason is the canonical one
  assert.deepEqual(attack.reasons.filter((r) => /CODEOWNERS \(/.test(r)).map((r) => /outside the canonical subset/.test(r)), [true]);
  // and where continued matching WOULD add reasons (no owner for the caller, the workflows or the locations), there
  // are none: the file is not interpreted at all (Codex review of b1beaa9)
  const alone = targetProtection({ rules: strictRules(CTX), requiredContext: CTX, mode: "consumer", callerPath: CALLER, codeowners: { path: "CODEOWNERS", text: "/**CODEOWNERS @acme/devs\n" }, codeownersErrors: NO_ERRORS, workflowFiles: WORKFLOWS });
  assert.equal(alone.ok, false);
  assert.deepEqual(alone.reasons, [alone.reasons.find((r) => /outside the canonical subset/.test(r))]);
});
