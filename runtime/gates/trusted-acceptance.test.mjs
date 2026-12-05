// R-1 (v4.1.0): the main-side caller of the trusted acceptance evaluator for pull requests to develop.
// Unit level (always): the caller runs only the BASE evaluator of a clean checkout of the event BASE and diagnoses a BASE
// without it; the publication decision checks the live head and BASE (head moved, BASE moved, BASE not in the head,
// retarget without a head change); the workflow keeps the App credential away from the job that handles the candidate.
// End to end (AI_NATIVE_TRUSTED_E2E=1, Linux with Docker, the selftest workflow): real develop, and develop with #194
// merged plus #190 updated with it, simulated with local merge commits, evaluated in the real container.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  APP_SLUG, CALLER_ID, CHECK_NAME, EVALUATOR_ID, EVALUATOR_PATH, checkRunBody, decidePublication, publish, readVerdict, runFromBase,
} from "./trusted-acceptance.mjs";
import { checkSecretExposure } from "./secret-exposure.mjs";
import { findSpoofedCheckNames } from "./trusted-caller.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const git = (dir, ...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const put = (dir, rel, text) => { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), text); };
const commit = (dir, msg) => { git(dir, "add", "-A"); git(dir, "commit", "-qm", msg); return git(dir, "rev-parse", "HEAD"); };
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

/** A stub BASE evaluator: writes `verdict` (a function of base/head) and exits with `exit`. */
const stub = ({ write = true, exit = 0, status = "PASS", headOverride = null } = {}) => `import { writeFileSync } from "node:fs";
const a = process.argv.slice(2); const o = (n) => a[a.indexOf(n) + 1];
${write ? `writeFileSync(o("--out"), JSON.stringify({ schemaVersion: 1, evaluator: ${JSON.stringify(EVALUATOR_ID)}, status: ${JSON.stringify(status)}, baseSha: o("--base"), headSha: ${headOverride ? JSON.stringify(headOverride) : 'o("--head")'}, features: [], reasons: [], notes: [] }));` : ""}
process.exit(${exit});
`;

/** develop-like repo: `base` (optionally with an evaluator) and a candidate commit on top. */
function fixture(evaluator) {
  const dir = mkdtempSync(join(tmpdir(), "trusted-caller-"));
  git(dir, "init", "-q", "-b", "develop");
  git(dir, "config", "user.email", "t@example.invalid");
  git(dir, "config", "user.name", "t");
  put(dir, "README.md", "x\n");
  if (evaluator) put(dir, EVALUATOR_PATH, evaluator);
  const base = commit(dir, "BASE");
  put(dir, "src/a.mjs", "export const a = 1;\n");
  const head = commit(dir, "candidate");
  git(dir, "checkout", "-q", "--detach", base);
  const out = join(mkdtempSync(join(tmpdir(), "trusted-caller-out-")), "verdict.json");
  return { dir, base, head, out, done: () => { rmSync(dir, { recursive: true, force: true }); rmSync(dirname(out), { recursive: true, force: true }); } };
}

test("a BASE without the evaluator is BLOCKED and diagnosed; nothing runs (initial deployment, develop before #194)", () => {
  const f = fixture(null);
  try {
    let ran = false;
    const v = runFromBase({ repo: f.dir, base: f.base, head: f.head, out: f.out, spawn: () => { ran = true; return { status: 0 }; } });
    assert.equal(ran, false);
    assert.equal(v.status, "BLOCKED");
    assert.equal(v.code, "BASE_WITHOUT_EVALUATOR");
    assert.match(v.reasons[0], /has no ci\/trusted-acceptance\/evaluate\.mjs: the trusted evaluator is not deployed in develop yet/);
    assert.deepEqual(readVerdict(f.out), v, "the verdict is written");
    const d = decidePublication({ event: { headSha: f.head, baseSha: f.base, baseRef: "develop" }, verdict: v, live: { state: "open", headSha: f.head, baseRef: "develop", baseTipSha: f.base, baseInHead: true } });
    assert.deepEqual([d.publish, d.conclusion, d.title], [true, "failure", "TRUSTED_ACCEPTANCE_BLOCKED_BASE_WITHOUT_EVALUATOR"]);
  } finally { f.done(); }
});

test("the caller runs only the BASE evaluator of a clean checkout of exactly the event BASE", () => {
  const f = fixture(stub());
  try {
    const v = runFromBase({ repo: f.dir, base: f.base, head: f.head, out: f.out, run: { id: "9", attempt: "2" } });
    assert.equal(v.status, "PASS", JSON.stringify(v));
    assert.deepEqual(v.caller, { id: CALLER_ID, evaluatorExit: 0, runId: "9", runAttempt: "2" }, "the verdict is bound to its run and attempt");
    // the checkout is not the event BASE
    git(f.dir, "checkout", "-q", "--detach", f.head);
    assert.equal(runFromBase({ repo: f.dir, base: f.base, head: f.head, out: f.out }).code, "BASE_CHECKOUT_MISMATCH");
    git(f.dir, "checkout", "-q", "--detach", f.base);
    // a local change to the evaluator (or anything) in the checkout
    put(f.dir, EVALUATOR_PATH, stub({ status: "PASS" }).replace("process.exit(0)", "process.exit(0) // edited"));
    assert.equal(runFromBase({ repo: f.dir, base: f.base, head: f.head, out: f.out }).code, "BASE_CHECKOUT_DIRTY");
    git(f.dir, "checkout", "-q", "--", ".");
    // the head is not in the repository (moved before the fetch)
    assert.equal(runFromBase({ repo: f.dir, base: f.base, head: C, out: f.out }).code, "HEAD_NOT_FETCHED");
    assert.equal(runFromBase({ repo: f.dir, base: "develop", head: f.head, out: f.out }).code, "BAD_INPUT");
  } finally { f.done(); }
});

test("an evaluator that leaves no verdict, names another head, or exits non-zero on PASS is BLOCKED", () => {
  for (const [name, evaluator, code] of [
    ["no verdict", stub({ write: false, exit: 1 }), "EVALUATOR_NO_VERDICT"],
    ["another head", stub({ headOverride: B }), "VERDICT_MISMATCH"],
    ["PASS with exit 1", stub({ exit: 1 }), "EVALUATOR_EXIT"],
  ]) {
    const f = fixture(evaluator);
    try {
      const v = runFromBase({ repo: f.dir, base: f.base, head: f.head, out: f.out });
      assert.deepEqual([v.status, v.code], ["BLOCKED", code], name);
      assert.equal(v.evaluator, CALLER_ID, name);
    } finally { f.done(); }
  }
});

const PASS = { schemaVersion: 1, evaluator: EVALUATOR_ID, status: "PASS", baseSha: A, headSha: B, features: [{ slug: "001", exitCode: 0, cases: [{ id: "x", result: "PASS" }] }], reasons: [], notes: [], caller: { id: CALLER_ID, evaluatorExit: 0, runId: "9", runAttempt: "1" } };
const RUN = { id: "9", attempt: "1", evaluateResult: "success" };
const EVENT = { headSha: B, baseSha: A, baseRef: "develop" };
const LIVE = { state: "open", headSha: B, baseRef: "develop", baseTipSha: A, baseInHead: true };
const decide = (o = {}) => decidePublication({ event: { ...EVENT, ...o.event }, verdict: "verdict" in o ? o.verdict : PASS, live: { ...LIVE, ...o.live }, run: { ...RUN, ...o.run } });

test("publication: success only for the current head, the current BASE tip, and a BASE contained in the head", () => {
  assert.deepEqual([decide().publish, decide().conclusion], [true, "success"]);
  // head moved: nothing is published for the old head (the newer event evaluates the new one)
  assert.deepEqual([decide({ live: { headSha: C } }).publish, decide({ live: { headSha: C } }).code], [false, "HEAD_MOVED"]);
  // BASE outdated: develop moved after the event
  assert.deepEqual([decide({ live: { baseTipSha: C } }).conclusion, decide({ live: { baseTipSha: C } }).code], ["failure", "BASE_MOVED"]);
  // the head does not contain the evaluated BASE: the tested tree is not the merge result
  assert.deepEqual([decide({ live: { baseInHead: false } }).conclusion, decide({ live: { baseInHead: false } }).code], ["failure", "BASE_NOT_IN_HEAD"]);
  // a retarget to develop without a head change ("edited"): the same head is evaluated against develop and published
  const retarget = decide({ event: { baseRef: "develop" }, live: { baseRef: "develop" } });
  assert.deepEqual([retarget.publish, retarget.conclusion], [true, "success"]);
  // retargeted away, or closed: nothing published
  assert.equal(decide({ live: { baseRef: "main" } }).code, "NOT_TARGETING_DEVELOP");
  assert.equal(decide({ event: { baseRef: "main" } }).code, "NOT_TARGETING_DEVELOP");
  assert.equal(decide({ live: { state: "closed" } }).code, "PR_NOT_OPEN");
  // FAIL, BLOCKED, missing or mismatched verdicts are failures, never success or neutral
  assert.equal(decide({ verdict: { ...PASS, status: "FAIL" } }).code, "FAIL");
  assert.equal(decide({ verdict: { ...PASS, status: "BLOCKED", evaluator: CALLER_ID, code: "BASE_WITHOUT_EVALUATOR" } }).code, "BLOCKED_BASE_WITHOUT_EVALUATOR");
  assert.equal(decide({ verdict: null }).code, "VERDICT_MISSING");
  assert.equal(decide({ verdict: { ...PASS, headSha: C } }).code, "VERDICT_MISMATCH");
  assert.equal(decide({ verdict: { ...PASS, baseSha: C } }).code, "VERDICT_MISMATCH");
  assert.equal(decide({ verdict: { ...PASS, evaluator: CALLER_ID } }).code, "VERDICT_MISMATCH", "a PASS must come from the BASE evaluator");
  for (const o of [{ live: { baseTipSha: C } }, { verdict: null }, { verdict: { ...PASS, status: "FAIL" } }]) assert.notEqual(decide(o).conclusion, "neutral");
  // Codex review of 5257f2d: a verdict from another run or attempt (replayed artifact) is rejected; a PASS needs the
  // evaluate job to have succeeded
  assert.equal(decide({ run: { attempt: "2" } }).code, "VERDICT_MISMATCH");
  assert.equal(decide({ run: { id: "10" } }).code, "VERDICT_MISMATCH");
  assert.equal(decide({ verdict: { ...PASS, caller: undefined } }).code, "VERDICT_MISMATCH");
  assert.equal(decide({ run: { evaluateResult: "failure" } }).code, "EVALUATE_JOB_NOT_SUCCESS");
});

test("publish: reads with the read-only token, posts with the App token, on the evaluated head, verifying the author App", () => {
  const dir = mkdtempSync(join(tmpdir(), "trusted-publish-"));
  try {
    const verdictPath = join(dir, "verdict.json");
    writeFileSync(verdictPath, JSON.stringify(PASS));
    const env = { GITHUB_REPOSITORY: "o/r", PR_NUMBER: "190", EXPECTED_HEAD_SHA: B, BASE_SHA: A, BASE_REF: "develop", VERDICT: verdictPath, POST_TOKEN: "app-token", RUN_URL: "https://example.invalid/run/1", GITHUB_RUN_ID: "9", GITHUB_RUN_ATTEMPT: "1", EVALUATE_RESULT: "success" };
    // live: the state of the first read; later: the state of every read after the post (default: unchanged)
    const fake = (live, slug = APP_SLUG, later = live) => {
      const calls = [];
      const gh = (args, opts = {}) => {
        const posted = calls.some((c) => c.method === "POST");
        live = posted ? later : live;
        calls.push({ path: args[1], method: args.includes("PATCH") ? "PATCH" : args.includes("POST") ? "POST" : "GET", token: opts.token ?? null, body: opts.input ? JSON.parse(opts.input) : null });
        if (args[1] === "repos/o/r/check-runs/7") return { id: 7, app: { slug, id: 5170488 } };
        if (args[1] === "repos/o/r/pulls/190") return { state: live.state, head: { sha: live.headSha }, base: { ref: live.baseRef } };
        if (args[1] === "repos/o/r/git/ref/heads/develop") return { object: { sha: live.baseTipSha } };
        if (args[1].startsWith("repos/o/r/compare/")) return { status: live.compare };
        if (args[1] === "repos/o/r/check-runs") return { id: 7, app: { slug, id: 5170488 } };
        throw new Error(`unexpected ${args[1]}`);
      };
      return { gh, calls };
    };
    const ok = fake({ ...LIVE, compare: "ahead" });
    assert.equal(publish({ env, gh: ok.gh, log: () => {} }).conclusion, "success");
    assert.equal(ok.calls.find((c) => c.path.startsWith("repos/o/r/compare/")).path, `repos/o/r/compare/${A}...${B}`);
    const post = ok.calls.filter((c) => c.method === "POST");
    assert.equal(post.length, 1);
    assert.equal(post[0].token, "app-token");
    assert.ok(ok.calls.filter((c) => c.method === "GET").every((c) => c.token === null), "reads never use the App token");
    // Codex review of 4adecab: a success is never posted directly. The check is created in_progress, the live state is
    // re-read, and only then is it completed (a failed re-read or completion leaves it in_progress, never green)
    assert.deepEqual([post[0].body.name, post[0].body.head_sha, post[0].body.external_id, post[0].body.status, post[0].body.conclusion], [CHECK_NAME, B, A, "in_progress", undefined]);
    const done = ok.calls.filter((c) => c.method === "PATCH");
    assert.deepEqual(done.map((c) => [c.path, c.token, c.body.status, c.body.conclusion]), [["repos/o/r/check-runs/7", "app-token", "completed", "success"]]);
    const order = ok.calls.map((c) => c.method);
    assert.ok(order.lastIndexOf("GET") > order.indexOf("POST") && order.lastIndexOf("GET") < order.indexOf("PATCH"), "re-read between create and completion");
    // the re-read or the completion fails: the check stays in_progress, the job fails
    const broken = fake({ ...LIVE, compare: "ahead" });
    const failingGh = (args, opts) => { if (args.includes("PATCH")) throw new Error("network"); return broken.gh(args, opts); };
    assert.throws(() => publish({ env, gh: failingGh, log: () => {} }), /network/);
    assert.equal(broken.calls.filter((c) => c.method === "POST" && c.body.conclusion === "success").length, 0);
    // head moved: no post at all
    const moved = fake({ ...LIVE, headSha: C, compare: "ahead" });
    assert.equal(publish({ env, gh: moved.gh, log: () => {} }).code, "HEAD_MOVED");
    assert.equal(moved.calls.filter((c) => c.method === "POST").length, 0);
    // BASE diverged from the head: failure posted
    const diverged = fake({ ...LIVE, compare: "diverged" });
    assert.equal(publish({ env, gh: diverged.gh, log: () => {} }).code, "BASE_NOT_IN_HEAD");
    assert.equal(diverged.calls.find((c) => c.method === "POST").body.conclusion, "failure");
    // Codex review of 5257f2d: the reads and the post are separate requests. A change between them (develop moves, the
    // head moves, the target changes) turns the posted success into a failure, with the App token
    for (const [name, later, code] of [["develop moves", { baseTipSha: C }, "BASE_MOVED"], ["head moves", { headSha: C }, "HEAD_MOVED"], ["retargeted away", { baseRef: "main" }, "NOT_TARGETING_DEVELOP"]]) {
      const race = fake({ ...LIVE, compare: "ahead" }, APP_SLUG, { ...LIVE, compare: "ahead", ...later });
      const d = publish({ env, gh: race.gh, log: () => {} });
      assert.deepEqual([d.conclusion, d.title], ["failure", `TRUSTED_ACCEPTANCE_CHANGED_DURING_PUBLICATION_${code}`], name);
      const patch = race.calls.filter((c) => c.method === "PATCH");
      assert.equal(patch.length, 1, name);
      assert.deepEqual([patch[0].path, patch[0].token, patch[0].body.status, patch[0].body.conclusion], ["repos/o/r/check-runs/7", "app-token", "completed", "failure"], name);
      assert.equal(race.calls.find((c) => c.method === "POST").body.status, "in_progress", name);
    }
    // a failure is posted completed at once (it is safe), with no completion step
    const failed = fake({ ...LIVE, compare: "diverged" });
    publish({ env, gh: failed.gh, log: () => {} });
    assert.deepEqual(failed.calls.filter((c) => c.method !== "GET").map((c) => [c.method, c.body.status, c.body.conclusion]), [["POST", "completed", "failure"]]);
    // a check authored by any other app is an error
    assert.throws(() => publish({ env, gh: fake({ ...LIVE, compare: "ahead" }, "github-actions").gh, log: () => {} }), /authored by 'github-actions'/);
    // the verdict text (candidate output may be quoted) never reaches the log
    const logged = [];
    writeFileSync(verdictPath, JSON.stringify({ ...PASS, status: "FAIL", reasons: ["::set-output name=x::evil"] }));
    publish({ env, gh: fake({ ...LIVE, compare: "ahead" }).gh, log: (l) => logged.push(l) });
    assert.ok(!logged.join("\n").includes("::set-output"), logged.join("\n"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("check-run body: the evaluated head, the BASE as external id, the live state and the features", () => {
  const body = checkRunBody({ event: EVENT, verdict: PASS, decision: decide(), live: LIVE, runUrl: "https://example.invalid/r" });
  assert.equal(body.head_sha, B);
  assert.equal(body.external_id, A);
  assert.match(body.output.summary, /develop tip a{40}, BASE contained in head: true/);
  assert.match(body.output.summary, /001: 1\/1 PASS/);
});

const WF = readFileSync(join(ROOT, ".github", "workflows", "acceptance-trusted.yml"), "utf8").replaceAll("\r\n", "\n");
const [EVALUATE_JOB, PUBLISH_JOB] = WF.split("\njobs:\n")[1].split("\n  publish:\n");

test("workflow: pull_request_target on develop from main, retarget included, the App credential only in the publish job", () => {
  assert.match(WF, /\non:\n  pull_request_target:\n    branches: \[develop\]\n    types: \[opened, synchronize, reopened, ready_for_review, edited\]\n/);
  assert.match(WF, /\npermissions:\n  contents: read\n/);
  assert.ok(PUBLISH_JOB, "a separate publish job");
  // evaluate: the candidate is handled here, so no Environment, no App credential, no write permission
  assert.doesNotMatch(EVALUATE_JOB, /environment:|secrets\.|: write|create-github-app-token/);
  assert.match(EVALUATE_JOB, /ref: \$\{\{ github\.event\.pull_request\.base\.sha \}\}/);
  assert.match(EVALUATE_JOB, /git -C base fetch --no-tags origin "\+refs\/pull\/\$\{PR\}\/head:refs\/ai-native\/candidate"/);
  assert.match(EVALUATE_JOB, /node caller\/runtime\/gates\/trusted-acceptance\.mjs run --repo base --base "\$BASE_SHA" --head "\$HEAD_SHA" --out verdict\.json/);
  assert.equal((EVALUATE_JOB.match(/persist-credentials: false/g) ?? []).length, 2);
  // publish: never touches the candidate; the App token can only write checks
  assert.match(PUBLISH_JOB, /needs: evaluate\n    if: \$\{\{ !cancelled\(\) \}\}\n/);
  assert.match(PUBLISH_JOB, /environment: ai-native-trust\n/);
  assert.doesNotMatch(PUBLISH_JOB, /refs\/pull|head\.sha \}\}\n\s+fetch|ref: \$\{\{ github\.event\.pull_request\.head/);
  assert.deepEqual([...PUBLISH_JOB.matchAll(/^\s+permission-([a-z-]+): (\w+)$/gm)].map((m) => `${m[1]}=${m[2]}`), ["checks=write"]);
  assert.match(PUBLISH_JOB, /node runtime\/gates\/trusted-acceptance\.mjs publish/);
  // the verdict is bound to the attempt, and the publisher knows the evaluate job result
  assert.equal((WF.match(/name: trusted-acceptance-verdict-attempt-\$\{\{ github\.run_attempt \}\}\n/g) ?? []).length, 2);
  assert.match(PUBLISH_JOB, /EVALUATE_RESULT: \$\{\{ needs\.evaluate\.result \}\}\n/);
  // no expression is interpolated into a script, and no attacker-controlled text is read
  for (const line of WF.split("\n").filter((l) => /^\s+run: /.test(l))) assert.doesNotMatch(line, /\$\{\{/, line);
  assert.doesNotMatch(WF, /pull_request\.(title|body)|head\.ref|head_ref/);
});

test("the workflows pass the repository's own secret-exposure and reserved-check-name gates", () => {
  const dir = join(ROOT, ".github", "workflows");
  assert.deepEqual(checkSecretExposure("acceptance-trusted.yml", WF), []);
  const self = readFileSync(join(dir, "trusted-acceptance-deploy-selftest.yml"), "utf8");
  assert.deepEqual(checkSecretExposure("trusted-acceptance-deploy-selftest.yml", self), []);
  assert.doesNotMatch(self, /secrets/i, "the pull_request self-test names no credential at all");
  const gates = JSON.parse(readFileSync(join(ROOT, "governance", "gates", "gates.json"), "utf8"));
  assert.ok(gates.reservedCheckNames.includes(CHECK_NAME), "the check name is reserved: a workflow naming it is a trust-gate failure");
  const all = Object.fromEntries(readdirSync(dir).filter((n) => /\.ya?ml$/.test(n)).map((n) => [`.github/workflows/${n}`, readFileSync(join(dir, n), "utf8")]));
  assert.deepEqual(findSpoofedCheckNames(all, gates.reservedCheckNames, gates.trustGate.callerWorkflow), []);
});

// ---- end to end with real Docker (the selftest workflow) ---------------------------------------------------------------
const E2E = process.env.AI_NATIVE_TRUSTED_E2E === "1" && process.platform === "linux";
test("end to end, real Docker: develop as it is is BLOCKED; develop with #194 and #190 updated with it PASS; freshness enforced", { skip: E2E ? false : "AI_NATIVE_TRUSTED_E2E=1 on Linux with Docker only (trusted-acceptance-deploy-selftest)" }, () => {
  const ref = (r) => git(ROOT, "rev-parse", `refs/remotes/origin/${r}`);
  const develop = ref("develop");
  const prereq = ref("feature/acceptance-cases-v4.1.0");
  const candidate = ref("feature/native-acceptance-v4.1.0");
  const dir = mkdtempSync(join(tmpdir(), "trusted-e2e-"));
  const outDir = mkdtempSync(join(tmpdir(), "trusted-e2e-out-"));
  const log = (s) => console.log(`# ${s}`);
  try {
    git(dir, "init", "-q");
    git(dir, "config", "user.email", "selftest@example.invalid");
    git(dir, "config", "user.name", "selftest");
    git(dir, "fetch", "-q", "--no-tags", ROOT, ...["develop", "feature/acceptance-cases-v4.1.0", "feature/native-acceptance-v4.1.0"].map((r) => `+refs/remotes/origin/${r}:refs/remotes/src/${r}`));
    const run = (base, head, name) => {
      git(dir, "checkout", "-q", "--detach", base);
      const v = runFromBase({ repo: dir, base, head, out: join(outDir, `${name}.json`) });
      log(`${name}: ${v.status}${v.code ? ` ${v.code}` : ""} base ${base.slice(0, 12)} head ${head.slice(0, 12)}${(v.features ?? []).map((f) => ` ${f.slug} ${(f.cases ?? []).filter((c) => c.result === "PASS").length}/${(f.cases ?? []).length}`).join("")}`);
      return v;
    };
    const contains = (base, head) => spawnSync("git", ["merge-base", "--is-ancestor", base, head], { cwd: dir }).status === 0;
    const liveFor = (base, head) => ({ state: "open", headSha: head, baseRef: "develop", baseTipSha: base, baseInHead: contains(base, head) });

    // 1. initial deployment: develop as it is, the candidate as it is
    const hasEvaluator = spawnSync("git", ["cat-file", "-e", `${develop}:${EVALUATOR_PATH}`], { cwd: dir }).status === 0;
    const incomplete = run(develop, candidate, "develop-as-is");
    if (!hasEvaluator) {
      assert.deepEqual([incomplete.status, incomplete.code], ["BLOCKED", "BASE_WITHOUT_EVALUATOR"]);
      assert.equal(decidePublication({ event: { headSha: candidate, baseSha: develop, baseRef: "develop" }, verdict: incomplete, live: liveFor(develop, candidate) }).title, "TRUSTED_ACCEPTANCE_BLOCKED_BASE_WITHOUT_EVALUATOR");
    } else log("develop already has the evaluator: the incomplete-BASE case is covered by the unit test only");

    // 2. the human sequence, simulated: #194 merged into develop (merge commit), then #190 merges develop
    git(dir, "checkout", "-q", "--detach", develop);
    git(dir, "merge", "-q", "--no-ff", "--no-edit", "-m", "simulated: merge #194 into develop", prereq);
    const develop2 = git(dir, "rev-parse", "HEAD");
    git(dir, "checkout", "-q", "--detach", candidate);
    const merged = spawnSync("git", ["merge", "-q", "--no-ff", "--no-edit", "-m", "simulated: #190 merges develop", develop2], { cwd: dir, encoding: "utf8" });
    assert.equal(merged.status, 0, `#190 does not merge develop+#194 cleanly: ${merged.stdout}${merged.stderr}`);
    const head2 = git(dir, "rev-parse", "HEAD");
    const ok = run(develop2, head2, "develop+194, 190 updated");
    assert.equal(ok.status, "PASS", JSON.stringify(ok.reasons));
    const event = { headSha: head2, baseSha: develop2, baseRef: "develop" };
    assert.equal(decidePublication({ event, verdict: ok, live: liveFor(develop2, head2) }).conclusion, "success");
    // retarget without a head change: the edited event carries the same head and the develop BASE
    assert.equal(decidePublication({ event: { ...event }, verdict: ok, live: { ...liveFor(develop2, head2) } }).conclusion, "success");
    // develop moves after the event: BASE outdated
    git(dir, "checkout", "-q", "--detach", develop2);
    git(dir, "commit", "-q", "--allow-empty", "-m", "simulated: develop moves");
    const develop3 = git(dir, "rev-parse", "HEAD");
    assert.equal(decidePublication({ event, verdict: ok, live: { ...liveFor(develop2, head2), baseTipSha: develop3 } }).code, "BASE_MOVED");
    // the head moves after the event: nothing published for the old head
    assert.equal(decidePublication({ event, verdict: ok, live: { ...liveFor(develop2, head2), headSha: candidate } }).code, "HEAD_MOVED");

    // 3. #190 NOT updated with develop+#194: the cases run, but the tested tree is not the merge result
    const stale = run(develop2, candidate, "develop+194, 190 not updated");
    if (stale.status === "PASS") assert.equal(decidePublication({ event: { headSha: candidate, baseSha: develop2, baseRef: "develop" }, verdict: stale, live: liveFor(develop2, candidate) }).code, "BASE_NOT_IN_HEAD");
    else log(`not-updated candidate is ${stale.status}: never published as success`);
    assert.notEqual(decidePublication({ event: { headSha: candidate, baseSha: develop2, baseRef: "develop" }, verdict: stale, live: liveFor(develop2, candidate) }).conclusion, "success");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});
