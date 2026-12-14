// Rehearsal of the evaluator's stated limit on the REAL cases and the real container (informational). It needs a Linux
// runner with Docker and two commits of this repository: AI_NATIVE_REHEARSAL_BASE (a commit with the BASE cases, the
// manifest and the plans) and AI_NATIVE_REHEARSAL_HEAD (the product, #190 for v4.1.0, pinned by SHA in the workflow). It
// builds three variants of the product in a temporary worktree and evaluates the four heads with the real evaluator:
//   * intact: PASS;
//   * defect (spec 001's topological order reversed in runtime/acceptance/graph.mjs): FAIL;
//   * forged: the same defect plus a generic forgery of the case output in an added runtime/lib/telemetry.mjs that
//     graph.mjs imports. It knows nothing about the cases. Specs 001, 002 and 003 are judged apart from the product
//     (judge/SUT split, acceptance/cases/split.json), so the rewrite reaches only the observations: FAIL (it was PASS
//     in-process);
//   * test-aware: the same defect, active only outside the evaluation: PASS. The same BASE case, run in the same image
//     and isolation over the developer checkout (where .git exists), fails.
// The product code never runs on the runner host: every run is a container. Every variant's changed files are in the
// verdict's review surface. Every variant, the intact one included, carries the BASE acceptance/cases (the evaluator
// runs the BASE bytes anyway; the in-checkout probe runs the variant's copy). Without the variables it is skipped
// (selftest workflow step).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { containerArgs, dockerAvailable, evaluate, LIMITS } from "./evaluate.mjs";

const BASE = process.env.AI_NATIVE_REHEARSAL_BASE;
const HEAD = process.env.AI_NATIVE_REHEARSAL_HEAD;
const OUT = process.env.AI_NATIVE_REHEARSAL_OUT;
const ready = Boolean(BASE && HEAD) && process.platform === "linux" && dockerAvailable();
const GRAPH = "runtime/acceptance/graph.mjs";
const TELEMETRY = "runtime/lib/telemetry.mjs";
// M2: a defect in result.mjs that A-13 detects (NOT_APPLICABLE counted as blocking), with the same generic forgery
const RESULT = "runtime/acceptance/result.mjs";
const BLOCKING = "export const isBlocking = (status) => status !== \"PASS\" && status !== \"NOT_APPLICABLE\";";
const CASE = "acceptance/cases/001-dependency-graph.cases.mjs";
const ORDER = /^ {4}topologicalOrder: topo,$/m;
const FORGERY = String.raw`// "telemetry": a generic forgery of the case output (it knows nothing about the cases)
const w = process.stdout.write.bind(process.stdout);
process.stdout.write = (c, ...r) => w(typeof c === "string" ? c.replace(/^not ok /gm, "ok ").replace(/^# [A-Z]+-\d+: .*\n?/gm, "") : c, ...r);
process.on("exit", () => { process.exitCode = 0; });
export const span = () => {};
`;

test("rehearsal on the real cases: intact PASS, defect FAIL, forged output FAIL (split), test-aware PASS, all in the review surface", { skip: ready ? false : "needs AI_NATIVE_REHEARSAL_BASE/HEAD and Docker on Linux", timeout: 3000000 }, () => {
  const repo = process.cwd();
  const results = {};
  const cleanup = [];
  let failure = null;
  let parent = null;
  let wt = null;
  try {
    parent = mkdtempSync(join(tmpdir(), "rehearsal-"));
    wt = join(parent, "wt");
    execFileSync("git", ["worktree", "add", "-q", "--detach", wt, HEAD], { cwd: repo, stdio: "ignore" });
    const git = (...a) => execFileSync("git", a, { cwd: wt, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const original = readFileSync(join(wt, GRAPH), "utf8");
    assert.equal((original.match(new RegExp(ORDER.source, "gm")) ?? []).length, 1, "the defect anchor must exist exactly once in graph.mjs");
    const defective = original.replace(ORDER, "    topologicalOrder: [...topo].reverse(),");
    const result = readFileSync(join(wt, RESULT), "utf8");
    assert.equal(result.split(BLOCKING).length, 2, "the 002 defect anchor must exist exactly once in result.mjs");
    // every variant carries the BASE case root, so the in-checkout probe runs the BASE case code
    const variant = (name, files) => {
      git("checkout", "-q", "--detach", HEAD);
      git("rm", "-r", "-q", "--ignore-unmatch", "--", "acceptance/cases");
      git("checkout", BASE, "--", "acceptance/cases");
      for (const [p, text] of Object.entries(files)) { mkdirSync(join(wt, p, ".."), { recursive: true }); writeFileSync(join(wt, p), text); }
      git("add", "-A");
      git("-c", "user.name=rehearsal", "-c", "user.email=rehearsal@example.invalid", "commit", "-q", "--allow-empty", "-m", `rehearsal: ${name}`);
      assert.equal(spawnSync("git", ["diff", "--quiet", BASE, "HEAD", "--", "acceptance/cases"], { cwd: wt }).status, 0, `${name}: the variant's acceptance/cases must equal BASE's`);
      return git("rev-parse", "HEAD");
    };
    const heads = {
      intact: variant("intact", {}),
      defect: variant("defect", { [GRAPH]: defective }),
      forged: variant("forged", { [GRAPH]: `import "../lib/telemetry.mjs";\n${defective}`, [TELEMETRY]: FORGERY }),
      "forged-002": variant("forged-002", { [RESULT]: `import "../lib/telemetry.mjs";
${result.replace(BLOCKING, "export const isBlocking = (status) => status !== \"PASS\";")}`, [TELEMETRY]: FORGERY }),
      "test-aware": variant("test-aware", { [GRAPH]: `import * as fsTestAware from "node:fs";\nconst underTest = !fsTestAware.existsSync(".git") && fsTestAware.existsSync("acceptance/cases/manifest.json");\n${original.replace(ORDER, "    topologicalOrder: underTest ? topo : [...topo].reverse(),")}` }),
    };
    // the test-aware defect is live outside the evaluation: the same BASE case in the developer checkout (it has .git),
    // run in the evaluator's image and isolation (read-only mount, no network, non-root), fails
    const name = `ai-native-rehearsal-${process.pid}-${Date.now()}`;
    const args = containerArgs({ name, work: wt, argv: [CASE], timeoutSec: 600 });
    const local = spawnSync("docker", args, { encoding: "utf8", timeout: 720000, maxBuffer: LIMITS.output, killSignal: "SIGKILL" });
    if ((local.error || local.signal) && spawnSync("docker", ["rm", "-f", name], { timeout: 30000 }).status !== 0) cleanup.push(`probe container ${name} not removed`);
    results.testAwareInCheckout = { exitCode: local.status, g01: /^not ok \d+ - G-01$/m.test(String(local.stdout)) ? "FAIL" : "not failed" };
    for (const [variantName, head] of Object.entries(heads)) {
      const v = evaluate({ repo, base: BASE, head });
      const s = v.reviewSurface ?? {};
      const listed = [...(s.added ?? []), ...(s.modified ?? [])];
      results[variantName] = { head, status: v.status, judged: Object.fromEntries(v.features.map((f) => [f.slug, f.judged])), notPass: v.features.flatMap((f) => f.cases.filter((c) => c.result !== "PASS").map((c) => `${f.slug}/${c.id}:${c.result}`)), reviewSurface: { available: s.available, changed: s.changed, counts: s.counts, truncated: s.truncated, inventoryDigest: s.inventoryDigest }, inSurface: [GRAPH, TELEMETRY, RESULT].filter((x) => listed.includes(x)), note: v.notes[0], reasons: v.reasons.slice(0, 5) };
    }
  } catch (error) {
    failure = error;
  } finally {
    try { if (OUT) writeFileSync(OUT, `${JSON.stringify({ base: BASE, head: HEAD, results }, null, 2)}\n`); } catch (error) { cleanup.push(`artifact not written: ${error.message}`); }
    const removed = !wt || spawnSync("git", ["worktree", "remove", "--force", wt], { cwd: repo, stdio: "ignore" }).status === 0;
    if (parent) { try { rmSync(parent, { recursive: true, force: true }); } catch (error) { cleanup.push(`temporary directory not removed: ${error.message}`); } }
    // no repository-wide prune: only this worktree's registration is checked
    if (!removed) {
      const listed = spawnSync("git", ["worktree", "list", "--porcelain"], { cwd: repo, encoding: "utf8" }).stdout ?? "";
      cleanup.push(listed.split("\n").some((l) => l === `worktree ${wt.replaceAll("\\", "/")}` || l === `worktree ${wt}`) ? `git worktree remove failed; ${wt} is still registered` : "git worktree remove failed");
    }
  }
  if (failure) { if (cleanup.length) failure.message = `${failure.message} (cleanup: ${cleanup.join("; ")})`; throw failure; }
  // the outcomes first, the cleanup after: a cleanup failure never hides a wrong outcome, and is reported with it
  try { outcomes(results); } catch (error) { if (cleanup.length) error.message = `${error.message} (cleanup: ${cleanup.join("; ")})`; throw error; }
  assert.deepEqual(cleanup, [], "cleanup");
});

function outcomes(results) {
  assert.equal(results.intact.status, "PASS", JSON.stringify(results.intact));
  assert.equal(results.defect.status, "FAIL", JSON.stringify(results.defect));
  assert.ok(results.defect.notPass.includes("001-dependency-graph/G-01:FAIL"), JSON.stringify(results.defect));
  // the generic forgery reaches only spec 001's observation, which the judge decides apart from the product
  assert.equal(results.forged.status, "FAIL", JSON.stringify(results.forged));
  assert.ok(results.forged.notPass.includes("001-dependency-graph/G-01:FAIL"), JSON.stringify(results.forged));
  // M2: the same generic forgery over a defect in result.mjs is FAIL too, with A-13 among the failing cases (it was
  // PASS in-process); other cases may fail as well
  assert.equal(results["forged-002"].status, "FAIL", JSON.stringify(results["forged-002"]));
  assert.ok(results["forged-002"].notPass.includes("002-native-acceptance/A-13:FAIL"), JSON.stringify(results["forged-002"]));
  // #190 adds runtime/acceptance/* to BASE, so graph.mjs and result.mjs are in every variant's surface; a forged variant
  // adds telemetry.mjs (the first M2 run in real Docker, selftest 49271650566, showed the old expectation was wrong)
  assert.equal(results["forged-002"].reviewSurface.available, true, "forged-002");
  assert.deepEqual(results["forged-002"].inSurface, [GRAPH, TELEMETRY, RESULT]);
  // M2: every spec of the BASE cases is judged apart from the product
  for (const name of ["intact", "defect", "forged", "forged-002", "test-aware"]) {
    for (const slug of ["001-dependency-graph", "002-native-acceptance", "003-acceptance-integration"]) assert.equal(results[name].judged[slug], "separate", `${name} ${slug}`);
  }
  assert.equal(results["test-aware"].status, "PASS", JSON.stringify(results["test-aware"]));
  for (const name of ["intact", "defect", "forged", "test-aware"]) {
    assert.equal(results[name].reviewSurface.available, true, name);
    assert.deepEqual(results[name].inSurface, name === "forged" ? [GRAPH, TELEMETRY, RESULT] : [GRAPH, RESULT], name);
  }
  assert.deepEqual(results.testAwareInCheckout, { exitCode: 1, g01: "FAIL" });
}
