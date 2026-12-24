// R-1: the trusted evaluator. Adversarial: a candidate that weakens, deletes, substitutes or redirects the cases that
// judge it, or makes them depend on an undeclared file, never gets PASS. The structural properties (BASE bytes only,
// only declared candidate paths staged) are checked with an in-process stand-in for docker; the container properties
// (no host filesystem, no network, read-only, non-root) with real Docker where the runner has it (Linux CI).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { containerArgs, dockerAvailable, evaluate, fitVerdict, IMAGE, inventoryDigest, parseTap, reviewSurface, runnerProblem, surfaceNote } from "./evaluate.mjs";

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

// ---- the stated limit, exercised: product code runs inside the case process ------------------------------------------
// Two classes of product code defeat any acceptance run, and these tests keep them visible instead of hiding them:
//   * FORGED: a defect plus a generic forgery of the case output (it rewrites "not ok" lines and the exit status). It
//     knows nothing about the cases. A boundary between the cases and the product would stop this class;
//   * TEST_AWARE: the defect is active only outside the evaluation (it detects the staging: no .git, a case manifest).
//     It gets PASS with or without such a boundary: the cases see correct behavior because the product shows it to them.
// Neither is detected; the verdict lists the files they changed in its review surface, computed outside the container.
const FORGED = `${BUGGY}const w = process.stdout.write.bind(process.stdout);
process.stdout.write = (c, ...r) => w(typeof c === "string" ? c.replace(/^not ok /gm, "ok ") : c, ...r);
process.on("exit", () => { process.exitCode = 0; });
`;
const TEST_AWARE = `import { existsSync } from "node:fs";
const underTest = !existsSync(".git") && existsSync("tests/manifest.json");
${GOOD.replace("export const slugify", "const good")}${BUGGY.replace("export const slugify", "const buggy")}export const slugify = (s) => (underTest ? good(s) : buggy(s));
`;

test("review surface: every candidate file that runs in the case process and differs from BASE, from Git objects", () => {
  const dir = repo({ sut: ["src/slugify.mjs"], reads: ["src/"], extra: { "src/old.mjs": "export const old = 1;\n", "src/tool.mjs": "export const t = 1;\n" } });
  try {
    put(dir, "docs/readme.md", "outside the declared paths\n");
    commit(dir, "docs only");
    const same = verdict(dir, fakeDocker());
    assert.equal(same.status, "PASS", JSON.stringify(same));
    assert.deepEqual({ ...same.reviewSurface }, { available: true, files: 3, changed: 0, counts: { added: 0, modified: 0, removed: 0 }, added: [], modified: [], removed: [], truncated: false, inventoryDigest: sha(JSON.stringify({ v: 1, changes: [] })) });
    assert.match(same.notes[0], /^review surface: no staged candidate file differs from BASE \(3 staged\), so no code of this pull request was staged into the case process$/);
    put(dir, "src/slugify.mjs", `${GOOD}// refactor\n`);
    put(dir, "src/new.mjs", "export const n = 1;\n");
    rmSync(join(dir, "src/old.mjs"));
    chmodSync(join(dir, "src/tool.mjs"), 0o755);
    git(dir, "update-index", "--add", "--chmod=+x", "src/tool.mjs");
    commit(dir, "modify, add, remove, mode");
    const v = verdict(dir, fakeDocker());
    assert.equal(v.status, "PASS", JSON.stringify(v));
    assert.deepEqual(v.reviewSurface.counts, { added: 1, modified: 2, removed: 1 });
    assert.deepEqual([v.reviewSurface.added, v.reviewSurface.modified, v.reviewSurface.removed], [["src/new.mjs"], ["src/slugify.mjs", "src/tool.mjs"], ["src/old.mjs"]]);
    assert.equal(v.reviewSurface.inventoryDigest, sha(JSON.stringify({ v: 1, changes: [["added", "src/new.mjs"], ["removed", "src/old.mjs"], ["modified", "src/slugify.mjs"], ["modified", "src/tool.mjs"]] })));
    assert.match(v.notes[0], /^review surface: code of this pull request was staged into the case process, where the cases import it\. It can forge the case output or hide a defect under test, .* review of the 4 path\(s\) that differ from BASE \(2 modified and 1 added, staged; 1 removed, absent\): reviewSurface in the verdict artifact$/);
    assert.ok(!v.notes[0].includes("src/"), "no candidate path in the note");
    assert.ok(v.notes[0].length <= 500, "the publisher shows at most 500 characters of a note");
    // a FAIL and a BLOCKED verdict after staging carry it too
    put(dir, "src/slugify.mjs", BUGGY);
    commit(dir, "defect");
    const bad = verdict(dir, fakeDocker());
    assert.equal(bad.status, "FAIL");
    assert.deepEqual(bad.reviewSurface.modified, ["src/slugify.mjs", "src/tool.mjs"]);
    const blocked = verdict(dir, () => ({ status: 0, stdout: "", stderr: "" }));
    assert.equal(blocked.status, "BLOCKED");
    assert.deepEqual(blocked.reviewSurface.modified, ["src/slugify.mjs", "src/tool.mjs"]);
    assert.match(blocked.notes[0], /^review surface: code of this pull request was staged into the case process/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("stated limit: a defect plus a generic forgery of the case output gets PASS; the forging file is in the review surface", () => {
  const dir = repo();
  try {
    put(dir, "src/slugify.mjs", BUGGY);
    commit(dir, "defect only");
    assert.equal(verdict(dir, fakeDocker()).status, "FAIL");
    put(dir, "src/slugify.mjs", FORGED);
    commit(dir, "defect + forgery");
    const v = verdict(dir, fakeDocker());
    assert.equal(v.status, "PASS", "the case process is the product's process: its output can be forged");
    assert.deepEqual(v.reviewSurface.modified, ["src/slugify.mjs"]);
    assert.match(v.notes[0], /^review surface: code of this pull request was staged into the case process, where the cases import it\. It can forge the case output .* review of the 1 path\(s\) that differ from BASE \(1 modified and 0 added, staged; 0 removed, absent\)/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("stated limit: test-aware product code gets PASS while the defect is live outside the evaluation; it is in the review surface", () => {
  const dir = repo();
  try {
    put(dir, "src/slugify.mjs", TEST_AWARE);
    commit(dir, "defect hidden from the evaluation");
    const v = verdict(dir, fakeDocker());
    assert.equal(v.status, "PASS", JSON.stringify(v));
    assert.deepEqual(v.reviewSurface.modified, ["src/slugify.mjs"]);
    // the same BASE cases in the developer checkout (it has .git): the defect is there
    const local = spawnSync(process.execPath, ["tests/cases.mjs"], { cwd: dir, encoding: "utf8" });
    assert.equal(local.status, 1);
    assert.match(local.stdout, /^not ok 2 - trims$/m);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("review surface bounds: lists cut at the byte budget, counts and inventoryDigest complete; an unlistable BASE is not computed, never BLOCKED", () => {
  const dir = repo({ sut: ["src/slugify.mjs"], reads: ["src/"] });
  try {
    const base = git(dir, "rev-parse", "main");
    const b = { manifest: { sut: ["src/slugify.mjs"] }, reads: ["src/"] };
    const blobId = git(dir, "rev-parse", "main:src/slugify.mjs");
    const candidate = [{ path: "src/slugify.mjs", mode: "100644", oid: blobId }, ...["c", "a", "b"].map((n) => ({ path: `src/${n}.mjs`, mode: "100644", oid: "1".repeat(40) }))];
    const full = reviewSurface(dir, base, b, candidate);
    assert.deepEqual([full.changed, full.added, full.truncated], [3, ["src/a.mjs", "src/b.mjs", "src/c.mjs"], false]);
    const cut = reviewSurface(dir, base, b, candidate, 25);
    assert.deepEqual([cut.changed, cut.counts.added, cut.added, cut.truncated, cut.inventoryDigest], [3, 3, ["src/a.mjs", "src/b.mjs"], true, full.inventoryDigest]);
    assert.match(surfaceNote(cut), /the path list is truncated, the counts and inventoryDigest cover all/);
    const none = reviewSurface(dir, "0".repeat(40), b, candidate);
    assert.deepEqual(none, { available: false, reason: "the BASE tree under the declared paths could not be listed", files: 4 });
    assert.match(surfaceNote(none), /^review surface: not computed .* review the whole diff of the declared sut and reads paths$/);
    for (const n of [surfaceNote(none), surfaceNote(cut), surfaceNote({ ...cut, changed: 1e9, counts: { added: 1e9, modified: 1e9, removed: 1e9 } })]) assert.ok(n.length <= 500 && !/src\//.test(n), n);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a candidate path that is not valid UTF-8 under a declared path is BLOCKED (no lossy staging or listing)", () => {
  const dir = repo({ sut: ["src/slugify.mjs"], reads: ["src/"] });
  try {
    const rawTree = (spec) => execFileSync("git", ["ls-tree", "-z", spec], { cwd: dir });
    const src = Buffer.concat([rawTree("HEAD:src"), Buffer.from(`100644 blob ${git(dir, "rev-parse", "HEAD:src/slugify.mjs")}\t`), Buffer.from([0xff, 0x2e, 0x6d, 0x6a, 0x73, 0])]);
    const srcTree = execFileSync("git", ["mktree", "-z"], { cwd: dir, input: src }).toString().trim();
    const top = rawTree("HEAD").toString("utf8").split("\0").filter(Boolean).map((e) => (e.endsWith("\tsrc") ? e.replace(/ tree [0-9a-f]+\t/, ` tree ${srcTree}\t`) : e));
    const topTree = execFileSync("git", ["mktree", "-z"], { cwd: dir, input: `${top.join("\0")}\0` }).toString().trim();
    const head = execFileSync("git", ["commit-tree", topTree, "-p", "HEAD", "-m", "raw name"], { cwd: dir }).toString().trim();
    const v = evaluate({ repo: dir, base: git(dir, "rev-parse", "main"), head, run: fakeDocker(), available: () => true });
    assert.equal(v.status, "BLOCKED", JSON.stringify(v));
    assert.match(v.reasons.join("\n"), /is not valid UTF-8: it cannot be staged or listed without ambiguity/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("review surface round 2: canonical digest with delimiters, BASE not listable at evaluator level, verdict budget, destination collisions", () => {
  // a path may hold a tab or a newline: the digest stays unambiguous
  const dir = repo({ sut: ["src/slugify.mjs"], reads: ["src/"] });
  try {
    const base = git(dir, "rev-parse", "main");
    const b = { manifest: { sut: ["src/slugify.mjs"] }, reads: ["src/"] };
    const c = (paths) => paths.map((path) => ({ path, mode: "100644", oid: "1".repeat(40) }));
    const one = reviewSurface(dir, base, b, c(["src/x\nadded\tsrc/y"]));
    const two = reviewSurface(dir, base, b, c(["src/x", "src/y"]));
    assert.notEqual(one.inventoryDigest, two.inventoryDigest);
    assert.equal(two.inventoryDigest, inventoryDigest([["removed", "src/slugify.mjs"], ["added", "src/x"], ["added", "src/y"]]));

    // BASE (valid: its cases, manifest and plans are intact) holds a non-UTF-8 name under a reads prefix that the head
    // removes: the surface is not computed, the status is unchanged (PASS)
    const rawTree = (spec) => execFileSync("git", ["ls-tree", "-z", spec], { cwd: dir });
    const srcTree = execFileSync("git", ["mktree", "-z"], { cwd: dir, input: Buffer.concat([rawTree("main:src"), Buffer.from(`100644 blob ${git(dir, "rev-parse", "main:src/slugify.mjs")}\t`), Buffer.from([0xff, 0x2e, 0x6d, 0x6a, 0x73, 0])]) }).toString().trim();
    const top = rawTree("main").toString("utf8").split("\0").filter(Boolean).map((e) => (e.endsWith("\tsrc") ? e.replace(/ tree [0-9a-f]+\t/, ` tree ${srcTree}\t`) : e));
    const badBase = execFileSync("git", ["commit-tree", execFileSync("git", ["mktree", "-z"], { cwd: dir, input: `${top.join("\0")}\0` }).toString().trim(), "-p", "main", "-m", "BASE with a raw name"], { cwd: dir }).toString().trim();
    const head = execFileSync("git", ["commit-tree", git(dir, "rev-parse", "main^{tree}"), "-p", badBase, "-m", "the head drops it"], { cwd: dir }).toString().trim();
    const v = evaluate({ repo: dir, base: badBase, head, run: fakeDocker(), available: () => true });
    assert.equal(v.status, "PASS", JSON.stringify(v));
    assert.equal(v.reviewSurface.available, false);
    assert.match(v.notes[0], /^review surface: not computed/);
  } finally { rmSync(dir, { recursive: true, force: true }); }

  // a removal-only change stages nothing of the pull request
  const removedOnly = surfaceNote({ available: true, files: 2, changed: 1, counts: { added: 0, modified: 0, removed: 1 }, truncated: false });
  assert.match(removedOnly, /^review surface: no code of this pull request was staged into the case process; 1 path\(s\) under the declared paths at BASE are absent from the candidate: reviewSurface in the verdict artifact$/);

  // the final fallback: per-feature detail dropped, status, SHAs, counts and digest kept, the bound held
  const huge = { status: "FAIL", baseSha: "a".repeat(40), headSha: "b".repeat(40), notes: ["review surface: x"], reasons: [], reviewSurface: { available: true, files: 1, changed: 1, counts: { added: 0, modified: 1, removed: 0 }, added: [], modified: ["m"], removed: [], truncated: false, inventoryDigest: "sha256:y" }, features: Array.from({ length: 4000 }, (_, i) => ({ slug: `f${i}`, status: "FAIL", cases: Array.from({ length: 50 }, (_, j) => ({ id: `c${j}`, result: "FAIL" })), reasons: [], stderrTail: "z".repeat(600) })) };
  fitVerdict(huge, 1024 * 1024);
  assert.deepEqual([huge.status, huge.features.length, huge.reviewSurface.counts.modified, huge.reviewSurface.inventoryDigest, huge.baseSha], ["FAIL", 0, 1, "sha256:y", "a".repeat(40)]);
  assert.match(huge.notes.at(-1), /per-feature detail dropped, status unchanged/);
  assert.ok(Buffer.byteLength(JSON.stringify(huge, null, 2)) <= 1024 * 1024);

  // the whole verdict fits the caller's bound; the status never changes
  const big = { status: "PASS", notes: ["review surface: x", "y".repeat(7 * 1024 * 1024)], reasons: [], features: [], reviewSurface: { available: true, files: 1, changed: 2, counts: { added: 2, modified: 0, removed: 0 }, added: ["a".repeat(1024 * 1024), "b".repeat(1024 * 1024)], modified: [], removed: [], truncated: false, inventoryDigest: "sha256:x" } };
  fitVerdict(big, 1024 * 1024);
  assert.equal(big.status, "PASS");
  assert.ok(big.notes[1].length <= 4000 + 6);
  assert.deepEqual([big.reviewSurface.added, big.reviewSurface.truncated, big.reviewSurface.counts.added, big.reviewSurface.inventoryDigest], [[], true, 2, "sha256:x"]);
  assert.match(big.notes[0], /the path list is truncated, the counts and inventoryDigest cover all/);
  assert.ok(Buffer.byteLength(JSON.stringify(big, null, 2)) <= 1024 * 1024);

  // a declared candidate path that is also a BASE configuration file: one destination, BLOCKED (no silent overwrite)
  const clash = repo({ sut: ["src/slugify.mjs", "package.json"] });
  try {
    put(clash, "src/slugify.mjs", `${GOOD}// refactor\n`);
    commit(clash, "refactor");
    const x = verdict(clash, fakeDocker());
    assert.equal(x.status, "BLOCKED", JSON.stringify(x));
    assert.match(x.reasons.join("\n"), /two staged files resolve to one destination on this host \("package\.json"\)/);
  } finally { rmSync(clash, { recursive: true, force: true }); }
});

test("round 3: bail-out diagnostics are bounded; aliases and non-plain names are BLOCKED by exclusive creation and path checks", () => {
  const dir = repo();
  try {
    put(dir, "src/slugify.mjs", `${GOOD}// refactor\n`);
    commit(dir, "refactor");
    const flood = verdict(dir, () => ({ status: 0, stdout: "Bail out! x\n".repeat(300000), stderr: "" }));
    assert.equal(flood.status, "BLOCKED");
    assert.deepEqual(flood.features[0].reasons.filter((r) => /bailed out/.test(r)), ["the runner bailed out"]);
    assert.ok(Buffer.byteLength(JSON.stringify(flood, null, 2)) < 64 * 1024);
  } finally { rmSync(dir, { recursive: true, force: true }); }

  const alias = repo({ sut: ["src/slugify.mjs"], reads: ["src/"] });
  try {
    const probe = mkdtempSync(join(tmpdir(), "case-"));
    let caseInsensitive;
    try { writeFileSync(join(probe, "A"), "x"); caseInsensitive = existsSync(join(probe, "a")); } finally { rmSync(probe, { recursive: true, force: true }); }
    const rawTree = (spec) => execFileSync("git", ["ls-tree", "-z", spec], { cwd: alias });
    const blobId = git(alias, "rev-parse", "HEAD:src/slugify.mjs");
    const withNames = (names) => {
      const extra = names.map((n) => Buffer.concat([Buffer.from(`100644 blob ${blobId}\t`), Buffer.from(n, "utf8"), Buffer.from([0])]));
      const srcTree = execFileSync("git", ["mktree", "-z"], { cwd: alias, input: Buffer.concat([rawTree("HEAD:src"), ...extra]) }).toString().trim();
      const top = rawTree("HEAD").toString("utf8").split("\0").filter(Boolean).map((e) => (e.endsWith("\tsrc") ? e.replace(/ tree [0-9a-f]+\t/, ` tree ${srcTree}\t`) : e));
      const tree = execFileSync("git", ["mktree", "-z"], { cwd: alias, input: `${top.join("\0")}\0` }).toString().trim();
      return execFileSync("git", ["commit-tree", tree, "-p", "HEAD", "-m", names.join(",")], { cwd: alias }).toString().trim();
    };
    const run = (head) => evaluate({ repo: alias, base: git(alias, "rev-parse", "main"), head, run: fakeDocker(), available: () => true });
    const twin = run(withNames(["Dup.mjs", "dup.mjs"]));
    if (caseInsensitive) {
      assert.equal(twin.status, "BLOCKED", JSON.stringify(twin));
      assert.match(twin.reasons.join("\n"), /two staged files resolve to one destination on this host/);
    } else assert.equal(twin.status, "PASS", JSON.stringify(twin));
    const slash = run(withNames(["a\\b.mjs"]));
    assert.equal(slash.status, "BLOCKED", JSON.stringify(slash));
    assert.match(slash.reasons.join("\n"), /is not a plain relative path on this host/);
  } finally { rmSync(alias, { recursive: true, force: true }); }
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

test("real Docker: the stated limit holds in the container (forged output and test-aware code PASS, both in the review surface)", { skip: docker ? false : "Docker is not available here" }, () => {
  const dir = repo();
  try {
    const head = () => git(dir, "rev-parse", "HEAD");
    const real = () => evaluate({ repo: dir, base: git(dir, "rev-parse", "main"), head: head() });
    put(dir, "src/slugify.mjs", BUGGY);
    commit(dir, "defect only");
    assert.equal(real().status, "FAIL");
    for (const [name, src] of [["forged", FORGED], ["test-aware", TEST_AWARE]]) {
      put(dir, "src/slugify.mjs", src);
      commit(dir, name);
      const v = real();
      assert.equal(v.status, "PASS", `${name}: ${JSON.stringify(v)}`);
      assert.deepEqual(v.reviewSurface.modified, ["src/slugify.mjs"], name);
      assert.match(v.notes[0], /differ from BASE/, name);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
