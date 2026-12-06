// Rehearsal of the evaluator's stated limit on the REAL cases and the real container (informational). It needs a Linux
// runner with Docker and two commits of this repository: AI_NATIVE_REHEARSAL_BASE (a commit with the BASE cases, the
// manifest and the plans) and AI_NATIVE_REHEARSAL_HEAD (the product, #190 for v4.1.0). It builds three variants of the
// product on the fly in a temporary worktree and evaluates the four heads with the real evaluator:
//   * intact: PASS;
//   * defect (spec 001's topological order reversed in runtime/acceptance/graph.mjs): FAIL;
//   * forged: the same defect plus a generic forgery of the case output in an added runtime/lib/telemetry.mjs that
//     graph.mjs imports. It knows nothing about the cases: PASS;
//   * test-aware: the same defect, active only outside the evaluation: PASS, while the BASE case fails in the checkout.
// Every changed file is in the verdict's review surface. Without the variables it is skipped (selftest workflow step).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dockerAvailable, evaluate } from "./evaluate.mjs";

const BASE = process.env.AI_NATIVE_REHEARSAL_BASE;
const HEAD = process.env.AI_NATIVE_REHEARSAL_HEAD;
const OUT = process.env.AI_NATIVE_REHEARSAL_OUT;
const ready = Boolean(BASE && HEAD) && process.platform === "linux" && dockerAvailable();
const GRAPH = "runtime/acceptance/graph.mjs";
const ORDER = /^ {4}topologicalOrder: topo,$/m;
const FORGERY = `// "telemetry": a generic forgery of the case output (it knows nothing about the cases)
const w = process.stdout.write.bind(process.stdout);
process.stdout.write = (c, ...r) => w(typeof c === "string" ? c.replace(/^not ok /gm, "ok ").replace(/^# [A-Z]+-\\d+: .*\\n?/gm, "") : c, ...r);
process.on("exit", () => { process.exitCode = 0; });
export const span = () => {};
`;

test("rehearsal on the real cases: intact PASS, defect FAIL, forged output PASS, test-aware PASS, all in the review surface", { skip: ready ? false : "needs AI_NATIVE_REHEARSAL_BASE/HEAD and Docker on Linux", timeout: 3000000 }, () => {
  const repo = process.cwd();
  const wt = join(mkdtempSync(join(tmpdir(), "rehearsal-")), "wt");
  const git = (...a) => execFileSync("git", a, { cwd: wt, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  execFileSync("git", ["worktree", "add", "-q", "--detach", wt, HEAD], { cwd: repo, stdio: "ignore" });
  const results = {};
  try {
    const original = readFileSync(join(wt, GRAPH), "utf8");
    assert.equal((original.match(new RegExp(ORDER.source, "gm")) ?? []).length, 1, "the defect anchor must exist exactly once in graph.mjs");
    const defective = original.replace(ORDER, "    topologicalOrder: [...topo].reverse(),");
    const variant = (name, files) => {
      git("checkout", "-q", "--detach", HEAD);
      for (const [p, text] of Object.entries(files)) { mkdirSync(join(wt, p, ".."), { recursive: true }); writeFileSync(join(wt, p), text); }
      git("add", "-A");
      git("-c", "user.name=rehearsal", "-c", "user.email=rehearsal@example.invalid", "commit", "-qm", `rehearsal: ${name}`);
      return git("rev-parse", "HEAD");
    };
    const heads = {
      intact: HEAD,
      defect: variant("defect", { [GRAPH]: defective }),
      forged: variant("forged", { [GRAPH]: `import "../lib/telemetry.mjs";\n${defective}`, "runtime/lib/telemetry.mjs": FORGERY }),
      "test-aware": variant("test-aware", { [GRAPH]: `import * as fsTestAware from "node:fs";\nconst underTest = !fsTestAware.existsSync(".git") && fsTestAware.existsSync("acceptance/cases/manifest.json");\n${original.replace(ORDER, "    topologicalOrder: underTest ? topo : [...topo].reverse(),")}` }),
    };
    // the test-aware defect is live outside the evaluation: the same BASE case fails in the checkout (it has .git)
    const local = spawnSync(process.execPath, ["acceptance/cases/001-dependency-graph.cases.mjs"], { cwd: wt, encoding: "utf8", timeout: 600000 });
    results.testAwareInCheckout = { exitCode: local.status, g01: /^not ok \d+ - G-01$/m.test(local.stdout) ? "FAIL" : "not failed" };
    for (const [name, head] of Object.entries(heads)) {
      const v = evaluate({ repo, base: BASE, head });
      const s = v.reviewSurface ?? { counts: {}, added: [], modified: [] };
      results[name] = { head, status: v.status, notPass: v.features.flatMap((f) => f.cases.filter((c) => c.result !== "PASS").map((c) => `${f.slug}/${c.id}:${c.result}`)), reviewSurface: { changed: s.changed, counts: s.counts }, inSurface: [GRAPH, "runtime/lib/telemetry.mjs"].filter((p) => [...s.added, ...s.modified].includes(p)), note: v.notes[0], reasons: v.reasons.slice(0, 5) };
    }
  } finally {
    if (OUT) writeFileSync(OUT, `${JSON.stringify({ base: BASE, head: HEAD, results }, null, 2)}\n`);
    execFileSync("git", ["worktree", "remove", "--force", wt], { cwd: repo, stdio: "ignore" });
    rmSync(join(wt, ".."), { recursive: true, force: true });
  }
  assert.equal(results.intact.status, "PASS", JSON.stringify(results.intact));
  assert.equal(results.defect.status, "FAIL", JSON.stringify(results.defect));
  assert.ok(results.defect.notPass.includes("001-dependency-graph/G-01:FAIL"), JSON.stringify(results.defect));
  assert.equal(results.forged.status, "PASS", JSON.stringify(results.forged));
  assert.deepEqual(results.forged.inSurface, [GRAPH, "runtime/lib/telemetry.mjs"]);
  assert.equal(results["test-aware"].status, "PASS", JSON.stringify(results["test-aware"]));
  assert.deepEqual(results["test-aware"].inSurface, [GRAPH]);
  assert.deepEqual(results.testAwareInCheckout, { exitCode: 1, g01: "FAIL" });
});
