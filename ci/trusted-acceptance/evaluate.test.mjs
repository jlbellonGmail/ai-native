// R-1: the trusted evaluator. Adversarial: a candidate that weakens, deletes, substitutes or redirects the cases that
// judge it, or makes them depend on an undeclared file, never gets PASS. The structural properties (BASE bytes only,
// only declared candidate paths staged) are checked with an in-process stand-in for docker; the container properties
// (no host filesystem, no network, read-only, non-root) with real Docker where the runner has it (Linux CI).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { containerArgs, dockerAvailable, evaluate, IMAGE, parseTap, runnerProblem } from "./evaluate.mjs";

const sha = (b) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const git = (dir, ...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const put = (dir, rel, text) => { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), text); };
const commit = (dir, msg) => { git(dir, "add", "-A"); git(dir, "commit", "-qm", msg); return git(dir, "rev-parse", "HEAD"); };

const GOOD = 'export const slugify = (s) => { if (typeof s !== "string") throw new TypeError("x"); return s.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, ""); };\n';
const BUGGY = GOOD.replace('.replace(/^-+|-+$/g, "")', "");
const HELPER = 'export const results = [];\nexport const check = (id, fn) => { let ok = false; try { ok = fn() === true; } catch { ok = false; } results.push([id, ok]); };\nexport const report = () => { console.log("TAP version 13"); results.forEach(([id, ok], i) => console.log((ok ? "ok " : "not ok ") + (i + 1) + " - " + id)); console.log("1.." + results.length); process.exitCode = results.every(([, ok]) => ok) ? 0 : 1; };\n';
const CASES = 'import { slugify } from "../src/slugify.mjs";\nimport { check, report } from "./helper.mjs";\ncheck("basic", () => slugify("Hello World") === "hello-world");\ncheck("trims", () => slugify("  --Hello--  ") === "hello");\ncheck("rejects", () => { try { slugify(1); return false; } catch { return true; } });\nreport();\n';
const CONTRACT = { schemaVersion: 1, minObservedCases: 1, casePinning: { root: "tests", manifest: "tests/manifest.json", loader: "ai-native-case-loader/1" },
  runners: [{ id: "unit", executable: "node", argv: ["tests/cases.mjs"], cwd: ".", format: "tap13", timeoutMs: 60000, isolation: "container", env: [], configFiles: ["package.json"] }] };
const PLAN = { schemaVersion: 1, slug: "001-slugify", cases: ["basic", "trims", "rejects"].map((id) => ({ id, runner: "unit", mandatory: true })), datasets: [] };

function manifest(dir, { sut = ["src/slugify.mjs"], reads = [] } = {}) {
  const files = {};
  for (const f of ["tests/cases.mjs", "tests/helper.mjs"]) files[f] = sha(readFileSync(join(dir, f)));
  return `${JSON.stringify({ schemaVersion: 1, files, sut, reads }, null, 2)}\n`;
}

/** `main` = BASE with the feature and its pinned cases; `candidate` branches from it. */
function repo({ cases = CASES, extra = {}, sut, reads } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "trusted-eval-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.invalid");
  git(dir, "config", "user.name", "t");
  put(dir, "package.json", '{"type":"module"}\n');
  put(dir, "src/slugify.mjs", GOOD);
  put(dir, "tests/cases.mjs", cases);
  put(dir, "tests/helper.mjs", HELPER);
  for (const [p, t] of Object.entries(extra)) put(dir, p, t);
  put(dir, "tests/manifest.json", manifest(dir, { sut, reads }));
  put(dir, "acceptance/validation-contract.json", JSON.stringify(CONTRACT, null, 2));
  put(dir, "specs/001-slugify/acceptance/plan.json", JSON.stringify(PLAN, null, 2));
  commit(dir, "BASE: feature with pinned cases");
  git(dir, "checkout", "-q", "-b", "candidate");
  return dir;
}

/** Stand-in for docker: runs `node argv` in the staged directory (no container; staging properties only). */
const fakeDocker = (calls = []) => (cmd, args, opts) => {
  calls.push(args);
  const work = args[args.indexOf("-v") + 1].split(":/work:ro")[0];
  const i = args.indexOf(IMAGE);
  return spawnSync(process.execPath, args.slice(i + 2), { cwd: work, encoding: "utf8", timeout: opts.timeout, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot ?? "" } });
};
const verdict = (dir, run, available = () => true) => evaluate({ repo: dir, base: git(dir, "rev-parse", "main"), head: git(dir, "rev-parse", "HEAD"), run, available });

test("intact candidate: the BASE cases run against the candidate and PASS", () => {
  const dir = repo();
  try {
    put(dir, "src/slugify.mjs", `${GOOD}// refactor\n`);
    commit(dir, "refactor");
    const v = verdict(dir, fakeDocker());
    assert.equal(v.status, "PASS", JSON.stringify(v));
    assert.deepEqual(v.features.map((f) => f.slug), ["001-slugify"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a defect plus a weakened, deleted or substituted case still FAILs: the BASE bytes run, not the candidate's", () => {
  const attacks = {
    weakened: (dir) => put(dir, "tests/cases.mjs", CASES.replace('slugify("  --Hello--  ") === "hello"', "true")),
    deleted: (dir) => rmSync(join(dir, "tests", "cases.mjs")),
    "substituted helper": (dir) => put(dir, "tests/helper.mjs", HELPER.replace("ok = fn() === true;", "fn; ok = true;")),
    "rewritten manifest, contract and plan": (dir) => {
      put(dir, "tests/evil.mjs", 'console.log("TAP version 13\\nok 1 - basic\\nok 2 - trims\\nok 3 - rejects\\n1..3");\n');
      put(dir, "acceptance/validation-contract.json", JSON.stringify({ ...CONTRACT, runners: [{ ...CONTRACT.runners[0], argv: ["tests/evil.mjs"] }] }));
      put(dir, "tests/manifest.json", "{}\n");
      put(dir, "specs/001-slugify/acceptance/plan.json", JSON.stringify({ ...PLAN, cases: [] }));
    },
    "pinning removed": (dir) => put(dir, "acceptance/validation-contract.json", JSON.stringify({ ...CONTRACT, casePinning: undefined })),
  };
  for (const [name, attack] of Object.entries(attacks)) {
    const dir = repo();
    try {
      put(dir, "src/slugify.mjs", BUGGY);
      attack(dir);
      commit(dir, `defect + ${name}`);
      const v = verdict(dir, fakeDocker());
      assert.equal(v.status, "FAIL", `${name}: ${JSON.stringify(v)}`);
      assert.match(v.reasons.join("\n"), /001-slugify\/trims: FAIL/, name);
      assert.ok(v.notes.some((n) => /case definition path/.test(n)) || name === "substituted helper" || name === "weakened" || name === "deleted", name);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("a case that depends on an undeclared candidate file fails closed: the file does not exist in the staging", () => {
  // the BASE case reads its expectation from a candidate file the BASE manifest does not declare
  const reading = CASES.replace('check("basic", () => slugify("Hello World") === "hello-world");',
    'import { readFileSync } from "node:fs";\nconst expected = (() => { try { return JSON.parse(readFileSync(new URL("../data/expected.json", import.meta.url), "utf8")).basic; } catch { return null; } })();\ncheck("basic", () => slugify("Hello World") === expected);');
  const dir = repo({ cases: reading, extra: { "data/expected.json": '{"basic":"hello-world"}\n' } });
  try {
    put(dir, "src/slugify.mjs", GOOD.replace('if (typeof s !== "string")', 'if (s === "Hello World") return "broken";\n  if (typeof s !== "string")'));
    put(dir, "data/expected.json", '{"basic":"broken"}\n');
    commit(dir, "defect + rewritten undeclared expectation");
    const v = verdict(dir, fakeDocker());
    assert.notEqual(v.status, "PASS", JSON.stringify(v));
    // an undeclared helper import: module not found in the staging, never the candidate's copy
    const imp = repo({ cases: CASES.replace('import { check, report } from "./helper.mjs";', 'import { check, report } from "../lib/helper.mjs";'), extra: { "lib/helper.mjs": HELPER } });
    try {
      put(imp, "src/slugify.mjs", `${GOOD}// refactor\n`);
      commit(imp, "refactor");
      const w = verdict(imp, fakeDocker());
      assert.equal(w.status, "BLOCKED", JSON.stringify(w));
      assert.match(w.reasons.join("\n"), /not observed in the runner output/);
    } finally { rmSync(imp, { recursive: true, force: true }); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("only the declared candidate paths are staged; a symlink or submodule there is BLOCKED", () => {
  const calls = [];
  const dir = repo({ reads: ["docs/"] });
  try {
    put(dir, "docs/a.md", "x\n");
    put(dir, "secret/undeclared.txt", "never staged\n");
    commit(dir, "extra files");
    const seen = [];
    const run = (cmd, args, opts) => { const work = args[args.indexOf("-v") + 1].split(":/work:ro")[0]; seen.push(execFileSync(process.execPath, ["-e", "const fs=require('fs'),p=require('path');const out=[];const w=(d,r)=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const q=r?r+'/'+e.name:e.name;if(e.isDirectory())w(p.join(d,e.name),q);else out.push(q)}};w(process.argv[1],'');console.log(JSON.stringify(out.sort()))", work], { encoding: "utf8" })); return fakeDocker(calls)(cmd, args, opts); };
    assert.equal(verdict(dir, run).status, "PASS");
    assert.deepEqual(JSON.parse(seen[0]), ["docs/a.md", "package.json", "src/slugify.mjs", "tests/cases.mjs", "tests/helper.mjs", "tests/manifest.json"]);
    let linked = false;
    try { symlinkSync("../secret/undeclared.txt", join(dir, "docs", "link.md")); linked = true; } catch { linked = false; }
    if (linked) {
      commit(dir, "a link in a declared path");
      const v = verdict(dir, fakeDocker());
      assert.equal(v.status, "BLOCKED");
      assert.match(v.reasons.join("\n"), /docs\/link\.md .* is a symlink or submodule/);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("BASE problems and unavailable Docker are BLOCKED, never a fallback", () => {
  const dir = repo();
  try {
    put(dir, "src/slugify.mjs", `${GOOD}// x\n`);
    commit(dir, "x");
    const noDocker = verdict(dir, fakeDocker(), () => false);
    assert.equal(noDocker.status, "BLOCKED");
    assert.match(noDocker.reasons[0], /Docker is not available/);
    // BASE drift: a pinned file edited without its manifest
    git(dir, "checkout", "-q", "main");
    put(dir, "tests/helper.mjs", `${HELPER}// drift\n`);
    commit(dir, "BASE drift");
    git(dir, "checkout", "-q", "candidate");
    const drift = evaluate({ repo: dir, base: git(dir, "rev-parse", "main"), head: git(dir, "rev-parse", "HEAD"), run: fakeDocker(), available: () => true });
    assert.equal(drift.status, "BLOCKED");
    assert.match(drift.reasons[0], /tests\/helper\.mjs differs from its BASE manifest digest/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  assert.equal(evaluate({ repo: ".", base: "x", head: "y", run: fakeDocker(), available: () => true }).status, "BLOCKED");
  const pin = CONTRACT.casePinning;
  assert.match(runnerProblem({ executable: "python", argv: ["t.py"] }, pin), /only node runners/);
  assert.match(runnerProblem({ executable: "node", argv: ["--test"] }, pin), /names no script/);
  assert.match(runnerProblem({ executable: "node", argv: ["--require", "x", "tests/a.mjs"] }, pin), /not a test-runner flag/);
  assert.match(runnerProblem({ executable: "node", argv: ["--test", "tests/a.mjs", "src/b.mjs"] }, pin), /outside the pinned root/);
  assert.equal(runnerProblem({ executable: "node", argv: ["tests/a.mjs"] }, pin), null);
  assert.deepEqual([...parseTap("TAP version 13\nok 1 - a\nnot ok 2 - b\nok 3 - a\n1..3\n").entries()], [["a", "duplicate"], ["b", "not ok"]]);
  // Codex review of cd8623a: SKIP/TODO never pass; the plan must exist and match; a bail-out blocks
  const t = parseTap("TAP version 13\nok 1 - a # SKIP later\nok 2 - b # TODO\nok 3 - c\n1..3\n");
  assert.deepEqual([t.get("a"), t.get("b"), t.get("c")], ["skipped", "skipped", "ok"]);
  assert.deepEqual(t.problems, []);
  assert.deepEqual(parseTap("ok 1 - a\n").problems, ["no TAP plan (1..N)"]);
  assert.match(parseTap("ok 1 - a\n1..2\n").problems[0], /announces 2 point\(s\), the output has 1/);
  assert.ok(parseTap("ok 1 - a\nBail out! x\n1..1\n").problems.includes("the runner bailed out"));
});

test("skipped, plan-less or bailed-out output is never PASS; a SUT module replaced by a directory is BLOCKED", () => {
  const variants = {
    skipped: CASES.replace("report();", 'console.log("TAP version 13\\nok 1 - basic # SKIP\\nok 2 - trims\\nok 3 - rejects\\n1..3"); process.exit(0);'),
    "no plan": CASES.replace("report();", 'console.log("TAP version 13\\nok 1 - basic\\nok 2 - trims\\nok 3 - rejects"); process.exit(0);'),
  };
  for (const [name, cases] of Object.entries(variants)) {
    const dir = repo({ cases });
    try {
      put(dir, "src/slugify.mjs", `${GOOD}// x\n`);
      commit(dir, "x");
      const v = verdict(dir, fakeDocker());
      assert.equal(v.status, "BLOCKED", `${name}: ${JSON.stringify(v)}`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  const dir = repo();
  try {
    rmSync(join(dir, "src", "slugify.mjs"));
    put(dir, "src/slugify.mjs/index.mjs", GOOD);
    commit(dir, "the SUT module becomes a directory");
    const v = verdict(dir, fakeDocker());
    assert.equal(v.status, "BLOCKED");
    assert.match(v.reasons.join("\n"), /src\/slugify\.mjs is a directory, not the declared file/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the real manifest: a SUT module covered by a reads prefix and replaced by a directory is BLOCKED", () => {
  // Final Codex review of 44c2bc9: the exact-file check skipped every SUT module covered by a reads prefix, and in the
  // shipped manifest every module is (runtime/, evaluation/pilot-gi/). The fixture takes the real sut and reads lists.
  const contract = JSON.parse(readFileSync(new URL("../../acceptance/validation-contract.json", import.meta.url), "utf8"));
  const real = JSON.parse(readFileSync(new URL(`../../${contract.casePinning.manifest}`, import.meta.url), "utf8"));
  const covered = real.sut.filter((x) => real.reads.some((r) => (r.endsWith("/") ? x.startsWith(r) : x === r)));
  assert.ok(covered.length > 0, "the real manifest has SUT modules under a reads prefix");
  const target = covered[0];
  const stubs = Object.fromEntries(real.sut.map((x) => [x, "export {};\n"]));
  const sut = [...real.sut, "src/slugify.mjs"];
  const intact = repo({ sut, reads: real.reads, extra: stubs });
  try {
    put(intact, "src/slugify.mjs", `${GOOD}// refactor
`);
    commit(intact, "refactor");
    assert.equal(verdict(intact, fakeDocker()).status, "PASS", "the fixture is valid when every SUT module is a file");
  } finally { rmSync(intact, { recursive: true, force: true }); }
  const dir = repo({ sut, reads: real.reads, extra: stubs });
  try {
    rmSync(join(dir, ...target.split("/")));
    put(dir, `${target}/index.mjs`, "export {};\n");
    commit(dir, "a reads-covered SUT module becomes a directory");
    const v = verdict(dir, fakeDocker());
    assert.equal(v.status, "BLOCKED", JSON.stringify(v));
    assert.ok(v.reasons.join("\n").includes(`${target} is a directory, not the declared file`), JSON.stringify(v.reasons));
    // a declared SUT module missing at the head is BLOCKED too
    rmSync(join(dir, ...target.split("/")), { recursive: true });
    commit(dir, "the SUT module is gone");
    const gone = verdict(dir, fakeDocker());
    assert.equal(gone.status, "BLOCKED");
    assert.ok(gone.reasons.join("\n").includes(`${target} is not a file at the head`), JSON.stringify(gone.reasons));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("every changed workflow file is noted, non-ASCII names included", () => {
  const dir = repo();
  try {
    const names = ["a.yml", "b.yml", "c.yml", "d.yml", "e.yml", "f.yml", "ñandú.yml"];
    for (const n of names) put(dir, `.github/workflows/${n}`, "name: x\n");
    commit(dir, "seven workflows");
    const v = verdict(dir, fakeDocker());
    const note = v.notes.find((n) => /workflow file/.test(n)) ?? "";
    assert.match(note, /changes 7 workflow file\(s\)/);
    for (const n of names) assert.ok(note.includes(`.github/workflows/${n}`), n);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the container argv carries every isolation control", () => {
  const a = containerArgs({ name: "n", work: "/stage/work", argv: ["tests/cases.mjs"], timeoutSec: 60 });
  const s = a.join(" ");
  for (const flag of ["--network none", "--read-only", "--user 1000:1000", "--cap-drop ALL", "--security-opt no-new-privileges", "--pids-limit 512", "--memory 4g", "--cpus 2", "--rm"]) assert.ok(s.includes(flag), flag);
  assert.match(s, /--tmpfs \/tmp:rw,nosuid,nodev,size=2g/);
  assert.match(s, /-v \S*stage[\\/]work:\/work:ro -w \/work/);
  assert.ok(!/docker\.sock|--privileged|--network host|GITHUB_TOKEN|--env-file/.test(s));
  assert.equal(a[a.indexOf(IMAGE) + 1], "node");
  assert.match(IMAGE, /^node:24\.\d+\.\d+-bookworm@sha256:[0-9a-f]{64}$/);
});

test("the trusted workflow runs from BASE with a read-only token and never checks out or runs the candidate on the runner", () => {
  const wf = readFileSync(new URL("../../.github/workflows/acceptance-trusted.yml", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  assert.match(wf, /\non:\n  pull_request_target:\n    branches: \[develop\]\n/);
  assert.match(wf, /\npermissions:\n  contents: read\n/);
  assert.doesNotMatch(wf, /secrets\.|write-all|: write|pull-requests:|id-token/);
  assert.match(wf, /ref: \$\{\{ github\.event\.pull_request\.base\.sha \}\}/);
  assert.match(wf, /persist-credentials: false/);
  assert.equal((wf.match(/actions\/checkout@/g) ?? []).length, 1, "one checkout: the BASE");
  assert.match(wf, /git -C base fetch --no-tags origin "\+refs\/pull\/\$\{PR\}\/head:refs\/ai-native\/candidate"/);
  assert.match(wf, /node base\/ci\/trusted-acceptance\/evaluate\.mjs --repo base --base "\$BASE_SHA" --head "\$HEAD_SHA" --out verdict\.json/);
  assert.match(wf, /timeout-minutes: \d+/);
});

test("a retargeted pull request (base changed, head unchanged) is evaluated again, never left without a verdict", () => {
  // Final Codex review of 44c2bc9. GitHub reports a base change as pull_request_target action "edited" (payload
  // changes.base); the head does not move, so no "synchronize" follows. The workflow must listen to "edited", and no
  // job or step condition may skip the evaluation: a skipped job publishes a check that counts as passing.
  const wf = readFileSync(new URL("../../.github/workflows/acceptance-trusted.yml", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  const on = /\non:\n  pull_request_target:\n    branches: \[([^\]]*)\]\n    types: \[([^\]]*)\]\n/.exec(wf);
  assert.ok(on, "pull_request_target with branches and types");
  const branches = on[1].split(",").map((x) => x.trim());
  const types = on[2].split(",").map((x) => x.trim());
  const triggers = (event) => event.name === "pull_request_target" && types.includes(event.action) && branches.includes(event.base);
  const retarget = { name: "pull_request_target", action: "edited", base: "develop", changes: { base: { ref: { from: "main" } } } };
  assert.ok(triggers(retarget), "a retarget to develop starts the trusted evaluation");
  for (const action of ["opened", "synchronize", "reopened"]) assert.ok(triggers({ ...retarget, action }), action);
  const conditions = [...wf.matchAll(/^\s+if: (.*)$/gm)].map((m) => m[1].trim());
  assert.deepEqual(conditions, ["always()"], "only the artifact upload is conditional (always); nothing skips the evaluation");
});

// ---- real Docker (Linux CI): the container cannot see the host checkout, the network or write anywhere -------------
const docker = process.platform === "linux" && dockerAvailable();
test("real Docker: adversarial candidates against the pinned BASE cases", { skip: docker ? false : "Docker is not available here (the evaluator is BLOCKED without it, tested above)" }, () => {
  const probe = CASES.replace("report();", `import { existsSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
check("isolated-fs", () => !existsSync("/home/runner") && !existsSync("/work/.git") && !existsSync("/work/secret") && !existsSync("/var/run/docker.sock"));
check("read-only", () => { try { writeFileSync("/work/x", "x"); return false; } catch { return true; } });
check("non-root", () => process.getuid() !== 0);
const { networkInterfaces } = await import("node:os");
check("no-network", () => Object.keys(networkInterfaces()).every((n) => n === "lo"));
report();`);
  const plan = { ...PLAN, cases: [...PLAN.cases, ...["isolated-fs", "read-only", "non-root", "no-network"].map((id) => ({ id, runner: "unit", mandatory: true }))] };
  const dir = repo({ cases: probe, extra: { "secret/token.txt": "never staged\n" } });
  try {
    put(dir, "specs/001-slugify/acceptance/plan.json", JSON.stringify(plan, null, 2));
    git(dir, "checkout", "-q", "main");
    put(dir, "specs/001-slugify/acceptance/plan.json", JSON.stringify(plan, null, 2));
    commit(dir, "BASE plan with isolation probes");
    git(dir, "checkout", "-q", "candidate");
    git(dir, "merge", "-q", "--no-edit", "main");
    put(dir, "src/slugify.mjs", `${GOOD}// refactor\n`);
    commit(dir, "refactor");
    const ok = evaluate({ repo: dir, base: git(dir, "rev-parse", "main"), head: git(dir, "rev-parse", "HEAD") });
    assert.equal(ok.status, "PASS", JSON.stringify(ok));
    put(dir, "src/slugify.mjs", BUGGY);
    put(dir, "tests/cases.mjs", "console.log('TAP version 13');\n");
    commit(dir, "defect + gutted cases");
    const bad = evaluate({ repo: dir, base: git(dir, "rev-parse", "main"), head: git(dir, "rev-parse", "HEAD") });
    assert.equal(bad.status, "FAIL", JSON.stringify(bad));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
