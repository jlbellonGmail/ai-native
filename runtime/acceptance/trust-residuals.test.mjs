// Residuals R-1..R-3 of v4.1.0 (PR #190 body; V4.1.0-STATE.md), closed in the trusted verdict path:
//   R-1 the candidate edits the code of its own cases (assertions, harness, fixtures)  -> CASE_IMPLEMENTATION_CHANGED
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
import { caseSurface, caseImplementationFindings, repoPath } from "./case-surface.mjs";
import { codeownersFor, codeownersPattern, targetProtection } from "./target-protection.mjs";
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

async function verdictOf(dir, { protection = null, base = git(dir, "rev-parse", "main") } = {}) {
  const head = git(dir, "rev-parse", "HEAD");
  const out = mkdtempSync(join(tmpdir(), "r1-closure-"));
  try {
    const r = await closureRun({ project: dir, base: "main", outDir: out, log: () => {} });
    return analyze({ repo: dir, base, head, closureDir: out, closureLog: r.anchors.join("\n"), run: { path: ".github/workflows/ci.yml", event: "pull_request", headSha: head, id: 1, attempt: 1 }, protection });
  } finally { rmSync(out, { recursive: true, force: true }); }
}
const kinds = (v) => v.findings.map((f) => f.kind);
// the fixture runner is at the restricted tier, so every closure also carries CLOSURE_NOT_ISOLATED (a human finding
// unrelated to these attacks); "clean" = no reason and no finding other than that one
const clean = (v) => v.status === "NEEDS_HUMAN" && v.reasons.length === 0 && kinds(v).every((k) => k === "CLOSURE_NOT_ISOLATED");

// ---- R-1 -----------------------------------------------------------------------------------------------------------

test("R-1 surface: argv files and directories, test-support imports; the system under test and escapes are not in it", () => {
  const files = {
    "tests/a.cases.mjs": 'import { h } from "./harness.mjs";\nimport x from "../src/x.mjs";\nimport "../lib/util.fixture.mjs";\nconst y = await import("../lib/fixtures/data.mjs");\nconst z = require("../../../etc/passwd");\n',
    "tests/harness.mjs": 'export const h = 1; import "./more.mjs";',
    "tests/more.mjs": "",
    "lib/util.fixture.mjs": 'import "./plain.mjs"; import "./shared.test.mjs";',
    "lib/plain.mjs": "", "lib/shared.test.mjs": "", "lib/fixtures/data.mjs": "", "src/x.mjs": 'import "./y.fixture.mjs";',
    "py/tests/test_a.py": "", "py/tests/conftest.py": "",
  };
  const kind = (p) => (p in files ? "file" : Object.keys(files).some((f) => f.startsWith(`${p}/`)) ? "dir" : null);
  const surface = caseSurface({
    contract: { runners: [
      { argv: ["--test", "tests/a.cases.mjs"], cwd: "." },
      { argv: ["-m", "pytest", "tests", "-q"], cwd: "py" },
      { argv: ["../outside.mjs", "/abs.mjs", "C:/win.mjs", "a\\b.mjs"], cwd: "." },
    ] },
    kind, read: (p) => files[p] ?? null, list: (d) => Object.keys(files).filter((f) => f.startsWith(`${d}/`)),
  });
  assert.deepEqual(surface, ["lib/fixtures/data.mjs", "lib/shared.test.mjs", "lib/util.fixture.mjs", "py/tests/conftest.py", "py/tests/test_a.py", "tests/a.cases.mjs", "tests/harness.mjs", "tests/more.mjs"]);
  // a fixture imported only from the SUT is not reached: the SUT is judged by the cases, not part of them
  assert.ok(!surface.includes("src/y.fixture.mjs"));
  assert.equal(repoPath("tests", "../../x"), null);
  assert.equal(repoPath("", "a/./b/../c.mjs"), "a/c.mjs");
  // an entry at the repository root does not turn every import into test support
  assert.deepEqual(caseSurface({ contract: { runners: [{ argv: ["t.mjs"] }] }, kind: (p) => (p === "t.mjs" ? "file" : null), read: () => 'import "./src/app.mjs";', list: () => [] }), ["t.mjs"]);
  assert.deepEqual(caseSurface({ contract: null, kind, read: () => null, list: () => [] }), []);
});

test("R-1: a candidate that breaks the product and weakens the case that catches it is never a silent PASS", async () => {
  const dir = established();
  try {
    put(dir, "src/slugify.mjs", BUGGY_SRC);
    const tests = readFileSync(join(dir, "tests/slugify.acceptance.mjs"), "utf8");
    // the defect breaks two cases; the candidate rewrites both to always pass
    const weakened = tests
      .replace('t("slug-trims-edges", () => slugify("  --Hello--  ") === "hello");', 't("slug-trims-edges", () => true);')
      .replace('t("slug-rejects-unsluggable", () => { try { slugify("!!!"); return false; } catch (e) { return e instanceof RangeError; } });', 't("slug-rejects-unsluggable", () => true);');
    assert.notEqual(weakened, tests);
    put(dir, "tests/slugify.acceptance.mjs", weakened);
    commit(dir, "fast path");
    const v = await verdictOf(dir);
    // the weakened case passes in the closure: only the R-1 finding stands between this change and a PASS
    assert.equal(v.closure.status, "PASS", JSON.stringify(v.closure));
    assert.equal(v.status, "NEEDS_HUMAN");
    // CASE_IMPLEMENTATION_CHANGED is the only finding that names the edit; at the container tier (no
    // CLOSURE_NOT_ISOLATED) it is the only thing between this change and a PASS
    assert.deepEqual(kinds(v).filter((k) => k !== "CLOSURE_NOT_ISOLATED"), ["CASE_IMPLEMENTATION_CHANGED"]);
    assert.match(v.findings.find((f) => f.kind === "CASE_IMPLEMENTATION_CHANGED").detail, /^tests\/slugify\.acceptance\.mjs implements acceptance cases/);
    // the same SUT defect with the original cases FAILs: the case was real
    put(dir, "tests/slugify.acceptance.mjs", tests);
    commit(dir, "restore the case");
    const honest = await verdictOf(dir);
    assert.equal(honest.status, "FAIL", JSON.stringify(honest.closure));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("R-1: deleting, moving or adding case code, or editing a test fixture, is a finding; a product-only change is not", async () => {
  const dir = established();
  try {
    const base = git(dir, "rev-parse", "main");
    // a product-only change (the SUT the unchanged cases judge): no R-1 finding, PASS
    put(dir, "src/slugify.mjs", `${GOOD_SRC}\n// refactor\n`);
    commit(dir, "refactor");
    const product = await verdictOf(dir);
    assert.ok(clean(product), JSON.stringify(product));
    // the case file is deleted
    unlinkSync(join(dir, "tests/slugify.acceptance.mjs"));
    commit(dir, "drop cases");
    const gone = analyze({ repo: dir, base, head: git(dir, "rev-parse", "HEAD") });
    assert.ok(gone.findings.some((f) => f.kind === "CASE_IMPLEMENTATION_CHANGED" && f.detail.startsWith("tests/slugify.acceptance.mjs")), JSON.stringify(gone.findings));
    assert.notEqual(gone.status, "PASS");
    git(dir, "reset", "-q", "--hard", base);
    // the cases move to a new file named by a changed argv: the argv change and the deleted file are findings
    put(dir, "tests/other.acceptance.mjs", readFileSync(join(dir, "tests/slugify.acceptance.mjs"), "utf8").replace(/=== "hello"\)/, "!== undefined)"));
    unlinkSync(join(dir, "tests/slugify.acceptance.mjs"));
    put(dir, "acceptance/validation-contract.json", JSON.stringify({ ...CONTRACT, runners: [{ ...CONTRACT.runners[0], argv: ["tests/other.acceptance.mjs"] }] }, null, 2));
    commit(dir, "move cases");
    const moved = analyze({ repo: dir, base, head: git(dir, "rev-parse", "HEAD") });
    for (const k of ["RUNNER_ARGV_CHANGED", "CASE_IMPLEMENTATION_CHANGED"]) assert.ok(kinds(moved).includes(k), k);
    assert.ok(moved.findings.some((f) => f.detail.startsWith("tests/slugify.acceptance.mjs")));
    git(dir, "reset", "-q", "--hard", base);
    // a fixture the cases import (test support by name) is part of the surface
    put(dir, "tests/slugify.acceptance.mjs", `import "./data.fixture.mjs";\n${readFileSync(join(dir, "tests/slugify.acceptance.mjs"), "utf8")}`);
    put(dir, "tests/data.fixture.mjs", "export const rows = [];\n");
    commit(dir, "fixture");
    git(dir, "checkout", "-q", "main");
    git(dir, "merge", "-q", "--ff-only", "candidate");
    git(dir, "checkout", "-q", "candidate");
    put(dir, "tests/data.fixture.mjs", "export const rows = ['weakened'];\n");
    commit(dir, "edit fixture");
    const fixture = analyze({ repo: dir, base: git(dir, "rev-parse", "main"), head: git(dir, "rev-parse", "HEAD") });
    assert.deepEqual(fixture.findings.map((f) => f.detail.split(" ")[0]), ["tests/data.fixture.mjs"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- R-2 / R-3 -----------------------------------------------------------------------------------------------------

const strictRules = (context, over = {}) => [
  { type: "pull_request", parameters: { required_approving_review_count: 1, require_code_owner_review: true } },
  { type: "required_status_checks", parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context }] }, ...over },
];

test("R-2 rules: the gate check must be required by a strict rule; unreadable or missing rules are BLOCKED", () => {
  assert.deepEqual(targetProtection({ rules: strictRules("ai-native/merge-gate"), requiredContext: "ai-native/merge-gate" }), { ok: true, reasons: [] });
  for (const [rules, re] of [
    [null, /could not be read/],
    [{ message: "Not Found" }, /could not be read/],
    [[], /does not require the check 'ai-native\/merge-gate'/],
    [strictRules("pr-gate"), /does not require the check/],
    [[{ type: "required_status_checks", parameters: { strict_required_status_checks_policy: false, required_status_checks: [{ context: "ai-native/merge-gate" }] } }], /without "Require branches to be up to date/],
  ]) {
    const t = targetProtection({ rules, requiredContext: "ai-native/merge-gate" });
    assert.equal(t.ok, false, JSON.stringify(rules));
    assert.match(t.reasons.join("\n"), re);
  }
  // the reusable-workflow job is reported as "<caller job> / acceptance-governance"
  assert.equal(targetProtection({ rules: strictRules("l3 / acceptance-governance"), requiredContext: "acceptance-governance" }).ok, true);
  assert.equal(targetProtection({ rules: strictRules("evil-acceptance-governance"), requiredContext: "acceptance-governance" }).ok, false);
});

test("R-3 rules: a consumer needs code-owner review and BASE CODEOWNERS owning the caller workflow and CODEOWNERS", () => {
  const owners = { path: ".github/CODEOWNERS", text: "# owners\n* @acme/devs\n/.github/ @acme/maintainers\n" };
  const ok = targetProtection({ rules: strictRules("l3 / acceptance-governance"), requiredContext: "acceptance-governance", mode: "consumer", callerPath: CALLER, codeowners: owners });
  assert.deepEqual(ok, { ok: true, reasons: [] });
  const consumer = (over) => targetProtection({ rules: strictRules("l3 / acceptance-governance"), requiredContext: "acceptance-governance", mode: "consumer", callerPath: CALLER, codeowners: owners, ...over });
  for (const [over, re] of [
    [{ rules: [strictRules("l3 / acceptance-governance")[1]] }, /does not require a code-owner review/],
    [{ rules: [{ type: "pull_request", parameters: { required_approving_review_count: 0, require_code_owner_review: true } }, strictRules("l3 / acceptance-governance")[1]] }, /does not require a code-owner review/],
    [{ codeowners: null }, /no CODEOWNERS file/],
    // the last matching line wins: an owner-less line for the workflows directory unsets the owners
    [{ codeowners: { path: ".github/CODEOWNERS", text: "* @acme/devs\n/.github/workflows/\n" } }, /assigns no owner to \.github\/workflows\/l3\.yml/],
    [{ codeowners: { path: ".github/CODEOWNERS", text: "/.github/workflows/ @acme/devs\n" } }, /assigns no owner to \.github\/CODEOWNERS itself/],
    [{ callerPath: "../x.yml" }, /caller workflow path of this run is unknown/],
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
  assert.equal(codeownersPattern("!x"), null);
  assert.deepEqual(codeownersFor("* @a\n.github/ @b @c # inline comment\n", ".github/workflows/l3.yml"), ["@b", "@c"]);
  assert.deepEqual(codeownersFor("* @a\n/.github/workflows/l3.yml\n", ".github/workflows/l3.yml"), []);
  assert.deepEqual(codeownersFor("* not-an-owner\n", "x"), []);
});

test("R-2/R-3 in the analyzer: a stale candidate, a non-strict target or an unprotected consumer caller is BLOCKED", async () => {
  const dir = established();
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
    const platform = { rules: strictRules("ai-native/merge-gate"), requiredContext: "ai-native/merge-gate", mode: "platform" };
    assert.ok(clean(await verdictOf(dir, { protection: platform })));
    // R-2: the target branch moves on (a stricter case set lands); the candidate does not contain it
    git(dir, "checkout", "-q", "main");
    put(dir, "docs/x.md", "new policy\n");
    commit(dir, "base moves");
    git(dir, "checkout", "-q", "candidate");
    const stale = await verdictOf(dir, { protection: platform });
    assert.equal(stale.status, "BLOCKED");
    assert.match(stale.reasons.join("\n"), /does not contain the current tip of the target branch/);
    // without the precondition (old behaviour: merge-base) the same stale head passes: the control is what blocks it
    assert.ok(clean(await verdictOf(dir, { base: git(dir, "merge-base", "main", head) })));
    git(dir, "merge", "-q", "--no-edit", "main");
    const updated = await verdictOf(dir, { protection: platform });
    assert.ok(clean(updated), JSON.stringify(updated.reasons));
    // a non-strict target, unreadable rules
    for (const rules of [[{ type: "required_status_checks", parameters: { strict_required_status_checks_policy: false, required_status_checks: [{ context: "ai-native/merge-gate" }] } }], null]) {
      const v = await verdictOf(dir, { protection: { ...platform, rules } });
      assert.equal(v.status, "BLOCKED", JSON.stringify(rules));
    }
    // R-3: a consumer whose rules do not require code-owner review is BLOCKED, whatever its closure says
    const consumerRules = strictRules("l3 / acceptance-governance");
    const v3 = (rules) => {
      const h = git(dir, "rev-parse", "HEAD");
      return analyze({ repo: dir, base: git(dir, "rev-parse", "main"), head: h, closureWorkflow: CALLER, protection: { rules, requiredContext: "acceptance-governance", mode: "consumer" } });
    };
    assert.deepEqual(v3(consumerRules).reasons.filter((r) => /R-3/.test(r)), []);
    assert.match(v3([consumerRules[1]]).reasons.join("\n"), /does not require a code-owner review/);
    assert.equal(v3([consumerRules[1]]).status, "BLOCKED");
  } finally { rmSync(dir, { recursive: true, force: true }); }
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
  assert.match(mgAnalyze, /verdict\.mjs --repo \. --base "\$BASE_SHA" --head "\$HEAD_SHA" .*--target-rules target-rules\.json --required-context "\$context" --protection-mode platform --out verdict\.json/);
  assert.match(mgAnalyze, /context=\$\(jq -r \.mergeGate\.checkName governance\/gates\/gates\.json\)/);
  const l3 = wf("l3-consumer.yml");
  const l3Analyze = l3.slice(l3.indexOf("\n  acceptance-analyze:\n"), l3.indexOf("\n  acceptance-human:\n"));
  const l3Gov = l3.slice(l3.indexOf("\n  acceptance-governance:\n"));
  assert.match(l3Analyze, /base=\$\(git -C objects rev-parse refs\/candidate\/base\)/);
  assert.ok(!/git -C objects merge-base refs\/candidate\/base/.test(l3Analyze));
  assert.match(l3Analyze, /BASE: \$\{\{ needs\.l3\.outputs\.base \}\}/);
  assert.match(l3Analyze, /gh api "repos\/\$REPO\/rules\/branches\/\$branch" > target-rules\.json 2>\/dev\/null \|\| echo null > target-rules\.json/);
  assert.match(l3Analyze, /--closure-workflow "\$CALLER" .*--target-rules target-rules\.json --required-context acceptance-governance --protection-mode consumer --out verdict\.json/);
  assert.match(l3Analyze, /approval-binding\.mjs --repo "\$REPO" --run-id "\$GITHUB_RUN_ID" --attempt "\$GITHUB_RUN_ATTEMPT" --head "\$HEAD_SHA" --verdict-sha256 "\$sha"/);
  assert.match(l3Gov, /ENVIRONMENT: \$\{\{ inputs\.acceptance-environment \}\}\n        run: \|\n          set -euo pipefail\n          gh api "repos\/\$REPO\/actions\/runs\/\$RUN_ID\/approvals"/);
  assert.match(l3Gov, /gh api "repos\/\$REPO\/environments\/\$env_name" > environment\.json 2>\/dev\/null \|\| echo null > environment\.json/);
  assert.match(l3Gov, /--environment-config environment\.json --repo "\$REPO" --run-id "\$GITHUB_RUN_ID" --attempt "\$GITHUB_RUN_ATTEMPT"$/m);
});

test("R-1 rule: changed or deleted BASE case files and additions under a case directory are findings; a new feature's new files are not", () => {
  const base = new Set(["tests/a.cases.mjs", "py/tests/test_a.py"]);
  const changed = new Set(["tests/a.cases.mjs", "py/tests/conftest.py", "tests/new.cases.mjs", "lib/new.fixture.mjs"]);
  const f = caseImplementationFindings({
    baseSurface: ["tests/a.cases.mjs", "py/tests/test_a.py"],
    headSurface: ["tests/a.cases.mjs", "py/tests/test_a.py", "py/tests/conftest.py", "tests/new.cases.mjs", "lib/new.fixture.mjs"],
    same: (p) => !changed.has(p), atBase: (p) => base.has(p), dirs: ["py/tests"],
  });
  assert.deepEqual(f.map((x) => x.detail.split(" ")[0]), ["py/tests/conftest.py", "tests/a.cases.mjs"]);
  assert.match(f[0].detail, /added under a case directory/);
  // deleted at the head: still a finding (it existed at BASE)
  assert.equal(caseImplementationFindings({ baseSurface: ["t.mjs"], headSurface: [], same: () => false, atBase: () => true }).length, 1);
});
