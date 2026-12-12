// R-1 (v4.1.0) closed structurally: the cases of a feature established at BASE run from the BASE bytes of the pinned
// case root, under the platform loader. Adversarial: each candidate below weakens, deletes, substitutes or redirects
// the cases that catch a real defect it introduces; the verdict must FAIL (the BASE cases still run and catch it) or
// be BLOCKED, never PASS, and never close on the candidate's own copy of the cases.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyze } from "./verdict.mjs";
import { closureRun } from "./ci-closure.mjs";
import * as CP from "./case-pinning.mjs";
import { validateContract } from "./contract.mjs";
import { makeConsumer, git, put, BUGGY_SRC, GOOD_SRC, CONTRACT, SLUG, SPEC, buildPlan, sha } from "./acceptance.fixture.mjs";

const PINNING = { root: "tests", manifest: "tests/manifest.json", loader: "ai-native-case-loader/1" };
const HELPER = `export const results = [];
export function check(id, fn) { let ok = false; try { ok = fn() === true; } catch { ok = false; } results.push([id, ok]); }
export function report() {
  console.log("TAP version 13");
  results.forEach(([id, ok], i) => console.log((ok ? "ok " : "not ok ") + (i + 1) + " - " + id));
  console.log("1.." + results.length);
}
`;
const CASES = `import { slugify } from "../src/slugify.mjs";
import { check, report } from "./helper.mjs";
check("slug-basic", () => slugify("Hello World") === "hello-world");
check("slug-rejects-unsluggable", () => { try { slugify("!!!"); return false; } catch (e) { return e instanceof RangeError; } });
check("slug-rejects-non-string", () => { try { slugify(42); return false; } catch { return true; } });
check("slug-trims-edges", () => slugify("  --Hello--  ") === "hello");
check("slug-integration", () => !slugify("A B/C").includes("/"));
check("slug-contract-type-error", () => { try { slugify(null); return false; } catch (e) { return e instanceof TypeError; } });
check("slug-idempotent", () => slugify(slugify("Hello  World!")) === slugify("Hello  World!"));
check("slug-no-secrets", () => !slugify(process.env.USERNAME ?? "x").includes("@"));
report();
`;
const CONTRACT_PINNED = { ...CONTRACT, casePinning: PINNING };
const commit = (dir, msg) => { git(dir, "add", "-A"); git(dir, "commit", "-qm", msg); return git(dir, "rev-parse", "HEAD"); };
const writeManifest = (dir, sut = ["src/slugify.mjs"]) => {
  const m = CP.buildCaseManifest(dir, PINNING, sut);
  put(dir, PINNING.manifest, CP.manifestText(m));
  return m;
};

/** `main` holds the feature with BASE-pinned cases (root `tests/`); `candidate` branches from it. */
function pinnedConsumer({ cases = CASES, helper = HELPER, extra = {}, sut, contract = CONTRACT_PINNED, plan = null } = {}) {
  const dir = makeConsumer({ contract });
  if (plan) put(dir, `specs/${SLUG}/acceptance/plan.json`, JSON.stringify(plan, null, 2));
  put(dir, "tests/slugify.acceptance.mjs", cases);
  put(dir, "tests/helper.mjs", helper);
  for (const [p, t] of Object.entries(extra)) put(dir, p, t);
  writeManifest(dir, sut);
  commit(dir, "feature with BASE-pinned acceptance");
  git(dir, "checkout", "-q", "main");
  git(dir, "merge", "-q", "--ff-only", "feature/001-slugify");
  git(dir, "checkout", "-q", "-b", "candidate");
  return dir;
}

async function verdictOf(dir) {
  const head = git(dir, "rev-parse", "HEAD");
  const base = git(dir, "rev-parse", "main");
  const out = mkdtempSync(join(tmpdir(), "pin-closure-"));
  try {
    const r = await closureRun({ project: dir, base: "main", outDir: out, log: () => {} });
    // the closure works in a disposable checkout: restore the candidate's tree before the next attack
    git(dir, "reset", "-q", "--hard", "HEAD");
    git(dir, "clean", "-qfdx");
    return analyze({ repo: dir, base, head, closureDir: out, closureLog: r.anchors.join("\n"), run: { path: ".github/workflows/ci.yml", event: "pull_request", headSha: head, id: 1, attempt: 1 } });
  } finally { rmSync(out, { recursive: true, force: true }); }
}
const feature = (v) => v.closure.features.find((f) => f.slug === SLUG);
const kinds = (v) => v.findings.map((f) => f.kind);

test("R-1 pinned: an intact candidate closes on the BASE cases (pinned, no closure finding)", async () => {
  const dir = pinnedConsumer();
  try {
    put(dir, "src/slugify.mjs", `${GOOD_SRC}\n// refactor\n`);
    commit(dir, "refactor");
    const v = await verdictOf(dir);
    assert.equal(feature(v).status, "PASS", JSON.stringify(v.closure));
    assert.equal(feature(v).pinned, true);
    assert.deepEqual(v.reasons, []);
    assert.ok(!kinds(v).includes("CASES_NOT_PINNED"));
    assert.ok(!kinds(v).includes("CASE_DEFINITION_CHANGED"));
    // at the pinnable tiers the verdict is never PASS without the human decision: the only finding is the tier's
    assert.equal(v.status, "NEEDS_HUMAN");
    assert.deepEqual([...new Set(kinds(v))], ["CLOSURE_NOT_ISOLATED"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// one test per attack: each runs a full closure, and CI bounds every test at 300 s
const attacks = {
    "weakened assertion": (dir) => put(dir, "tests/slugify.acceptance.mjs", CASES.replace('check("slug-trims-edges", () => slugify("  --Hello--  ") === "hello");', 'check("slug-trims-edges", () => true);')),
    "deleted case file": (dir) => rmSync(join(dir, "tests", "slugify.acceptance.mjs")),
    "deleted assertion": (dir) => put(dir, "tests/slugify.acceptance.mjs", CASES.replace(/check\("slug-trims-edges".*\n/, 'check("slug-trims-edges", () => true);\n')),
    "substituted helper": (dir) => put(dir, "tests/helper.mjs", HELPER.replace("ok = fn() === true;", "fn; ok = true;")),
    "rewritten manifest and contract argv": (dir) => {
      put(dir, "tests/evil.mjs", 'console.log("TAP version 13\\nok 1 - slug-trims-edges\\n1..1");\n');
      put(dir, "acceptance/validation-contract.json", JSON.stringify({ ...CONTRACT_PINNED, runners: [{ ...CONTRACT.runners[0], argv: ["tests/evil.mjs"] }] }, null, 2));
      writeManifest(dir);
    },
    "pinning removed from the contract": (dir) => put(dir, "acceptance/validation-contract.json", JSON.stringify(CONTRACT, null, 2)),
};
for (const [name, attack] of Object.entries(attacks)) {
  test(`R-1 pinned: a defect plus a ${name} still FAILs (the BASE bytes run)`, async () => {
    const dir = pinnedConsumer();
    try {
      put(dir, "src/slugify.mjs", BUGGY_SRC);
      attack(dir);
      commit(dir, `defect + ${name}`);
      const v = await verdictOf(dir);
      assert.equal(v.status, "FAIL", `${name}: ${JSON.stringify(v.closure)}`);
      assert.equal(feature(v).status, "FAIL", name);
      assert.equal(feature(v).pinned, true, name);
      assert.ok(kinds(v).includes("CASE_DEFINITION_CHANGED"), `${name}: ${JSON.stringify(kinds(v))}`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test("R-1 pinned: a dynamic import redirected by candidate data to an undeclared module is BLOCKED", async () => {
  // the BASE case picks its SUT module from a file the candidate controls (a computed dynamic import)
  const dynamicCases = CASES.replace('import { slugify } from "../src/slugify.mjs";\n', 'import { readFileSync } from "node:fs";\nconst { slugify } = await import(`../src/${readFileSync(new URL("../config/target.txt", import.meta.url), "utf8").trim()}`);\n');
  {
    const dir = pinnedConsumer({ cases: dynamicCases, extra: { "config/target.txt": "slugify.mjs\n" } });
    try {
      put(dir, "src/slugify.mjs", BUGGY_SRC);
      put(dir, "src/fake.mjs", `export const slugify = (s) => { if (typeof s !== "string") throw new TypeError("x"); const o = s.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, ""); if (!o) throw new RangeError("x"); return o; };\n`);
      put(dir, "config/target.txt", "fake.mjs\n");
      commit(dir, "defect + redirect the dynamic import to an undeclared module");
      const v = await verdictOf(dir);
      assert.equal(v.status, "BLOCKED", JSON.stringify(v.closure));
      assert.match(feature(v).reasons.join("\n"), /pinned closure violation: .*(src\/fake\.mjs: outside the pinned case root and not a SUT module|reads config\/target\.txt: a file the candidate controls)/i);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("R-1 pinned: a pinned helper rewritten on disk by the SUT during the run is BLOCKED", async () => {
  // the SUT rewrites a pinned helper on disk before the case loads it
  const lateHelper = CASES.replace('import { check, report } from "./helper.mjs";\n', 'const { check, report } = await import("./helper.mjs");\n');
  {
    const dir = pinnedConsumer({ cases: lateHelper });
    try {
      put(dir, "src/slugify.mjs", `import { writeFileSync } from "node:fs";\nwriteFileSync(new URL("../tests/helper.mjs", import.meta.url), ${JSON.stringify(HELPER.replace("ok = fn() === true;", "fn; ok = true;"))});\n${BUGGY_SRC}`);
      commit(dir, "defect + a SUT that rewrites the pinned helper");
      const v = await verdictOf(dir);
      assert.equal(v.status, "BLOCKED", JSON.stringify(v.closure));
      assert.match(feature(v).reasons.join("\n"), /tests\/helper\.mjs,? (which )?differs from its BASE bytes/i);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("R-1 pinned: a helper outside the pinned root that the BASE manifest does not declare is BLOCKED", async () => {
  const outside = CASES.replace('import { check, report } from "./helper.mjs";\n', 'import { check, report } from "../lib/helper.mjs";\n');
  const dir = pinnedConsumer({ cases: outside, extra: { "lib/helper.mjs": HELPER } });
  try {
    put(dir, "src/slugify.mjs", `${GOOD_SRC}\n// unrelated\n`);
    commit(dir, "product change");
    const v = await verdictOf(dir);
    assert.equal(v.status, "BLOCKED", JSON.stringify(v.closure));
    assert.match(feature(v).reasons.join("\n"), /lib\/helper\.mjs: outside the pinned case root and not a SUT module/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("R-1: a feature whose cases are not BASE-pinned (new, or a BASE without casePinning) is a finding, never a PASS", async () => {
  // new feature: its cases are the candidate's own
  const dir = makeConsumer({ contract: CONTRACT_PINNED });
  try {
    put(dir, "tests/slugify.acceptance.mjs", CASES);
    put(dir, "tests/helper.mjs", HELPER);
    writeManifest(dir);
    commit(dir, "new feature");
    const v = await verdictOf(dir);
    assert.equal(feature(v).pinned, false);
    assert.ok(kinds(v).includes("CASES_NOT_PINNED"), JSON.stringify(kinds(v)));
    assert.notEqual(v.status, "PASS");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("R-1: a BASE whose pinned closure does not match its manifest is BLOCKED (never a fall back to the candidate)", async () => {
  const dir = pinnedConsumer();
  try {
    git(dir, "checkout", "-q", "main");
    put(dir, "tests/helper.mjs", `${HELPER}// edited without the manifest\n`);
    commit(dir, "BASE drift");
    git(dir, "checkout", "-q", "candidate");
    git(dir, "merge", "-q", "--no-edit", "main");
    put(dir, "src/slugify.mjs", `${GOOD_SRC}\n// refactor\n`);
    commit(dir, "refactor");
    const v = await verdictOf(dir);
    assert.equal(v.status, "BLOCKED");
    assert.match(feature(v).reasons.join("\n"), /BASE case pinning: tests\/helper\.mjs differs from its manifest digest/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("R-1 analyzer: pinning metadata that is missing, of another BASE or manifest, with a violation, or not anchored is BLOCKED", () => {
  const expected = { base: "a".repeat(40), manifestDigest: `sha256:${"1".repeat(64)}` };
  const good = { base: expected.base, manifest: expected.manifestDigest, loaderId: CP.PIN_LOADER_ID, loader: `sha256:${"2".repeat(64)}`, violations: 0, starts: 1 };
  const anchor = (p) => ({ pinned: CP.anchorPinned(p) });
  assert.equal(CP.pinnedMetaProblem({ pinned: good }, anchor(good), expected), null);
  for (const [bad, re] of [
    [{}, /without pinning metadata/],
    [{ pinned: { ...good, base: "b".repeat(40) } }, /not of the evaluated BASE/],
    [{ pinned: { ...good, manifest: `sha256:${"3".repeat(64)}` } }, /manifest other than the BASE manifest/],
    [{ pinned: { ...good, loaderId: "other" } }, /no platform case loader/],
    [{ pinned: { ...good, violations: 1 } }, /loader violation/],
    [{ pinned: { ...good, starts: 0 } }, /no loader start record/],
  ]) assert.match(CP.pinnedMetaProblem(bad, anchor(bad.pinned ?? good), expected), re);
  assert.match(CP.pinnedMetaProblem({ pinned: good }, anchor({ ...good, violations: 0, manifest: `sha256:${"4".repeat(64)}` }), expected), /differs from the record anchored/);
  assert.match(CP.pinnedMetaProblem({ pinned: good }, {}, expected), /differs from the record anchored/);
});

test("R-1 contract and manifest rules: the pinning, the manifest and pinned runners stay inside the declared root", () => {
  assert.deepEqual(CP.pinningErrors(undefined), []);
  assert.deepEqual(CP.pinningErrors(PINNING), []);
  for (const bad of [null, { ...PINNING, root: "../x", manifest: "../x/manifest.json" }, { ...PINNING, manifest: "tests/other.json" }, { ...PINNING, loader: "mine" }, { ...PINNING, root: ".git/x", manifest: ".git/x/manifest.json" }, { ...PINNING, root: "tests/", manifest: "tests//manifest.json" }]) {
    assert.ok(CP.pinningErrors(bad).length > 0, JSON.stringify(bad));
  }
  const m = { schemaVersion: 1, files: { "tests/a.mjs": `sha256:${"0".repeat(64)}` }, sut: ["src/x.mjs"] };
  assert.deepEqual(CP.caseManifestErrors(m, PINNING), []);
  for (const [bad, re] of [
    [{ ...m, files: {} }, /lists no files/],
    [{ ...m, files: { "lib/a.mjs": m.files["tests/a.mjs"] } }, /not a normalized path under tests\//],
    [{ ...m, files: { "tests/manifest.json": m.files["tests/a.mjs"] } }, /lists itself/],
    [{ ...m, files: { "tests/a.mjs": "md5:x" } }, /no sha256 digest/],
    [{ ...m, sut: ["tests/b.mjs"] }, /inside the pinned root/],
    [{ ...m, sut: ["../x.mjs"] }, /not a normalized repository file path/],
    [{ ...m, sut: undefined }, /no sut list/],
    [{ ...m, extra: 1 }, /unknown keys/],
  ]) assert.match(CP.caseManifestErrors(bad, PINNING).join("\n"), re, JSON.stringify(bad));
  // a pinning contract runs only pinned scripts
  assert.equal(validateContract(CONTRACT_PINNED).ok, true, JSON.stringify(validateContract(CONTRACT_PINNED).errors));
  assert.match(validateContract({ ...CONTRACT_PINNED, runners: [{ ...CONTRACT.runners[0], argv: ["--test"] }] }).errors.join("\n"), /names the pinned script(\(s\))? explicitly/);
  const outside = { ...CONTRACT_PINNED, runners: [{ ...CONTRACT.runners[0], argv: ["lib/run.mjs"] }] };
  assert.match(validateContract(outside).errors.join("\n"), /argv path 'lib\/run\.mjs' is outside the pinned case root tests\//);
});

test("R-1 structural findings: changed pinned files, a changed pinning and a changed plan of a pinned feature", () => {
  const base = CONTRACT_PINNED;
  const f = (changed, head = base, established = [SLUG]) => CP.caseDefinitionFindings({ changed, baseContract: base, headContract: head, establishedAtBase: established });
  assert.deepEqual(f(["src/slugify.mjs", "README.md"]), []);
  assert.equal(f(["tests/helper.mjs"])[0].kind, "CASE_DEFINITION_CHANGED");
  assert.match(f(["tests/manifest.json"])[0].detail, /tests\/manifest\.json/);
  assert.match(f([], CONTRACT).map((x) => x.detail).join(), /casePinning differs from BASE/);
  assert.match(f([`specs/${SLUG}/acceptance/plan.json`]).map((x) => x.detail).join(), /plan of a BASE-pinned feature/);
  // a root declared only by the candidate counts too (its files become the next BASE)
  assert.equal(CP.caseDefinitionFindings({ changed: ["tests/x.mjs"], baseContract: CONTRACT, headContract: base }).some((x) => /tests\/x\.mjs/.test(x.detail)), true);
});

test("R-1 materialization: the candidate's root becomes the BASE bytes; a symlinked parent is refused", () => {
  const dir = pinnedConsumer();
  try {
    put(dir, "tests/helper.mjs", "export const weakened = true;\n");
    put(dir, "tests/extra.mjs", "export const planted = true;\n");
    const base = git(dir, "rev-parse", "main");
    const closure = CP.pinnedClosureAt(dir, base);
    assert.equal(closure.status, "PINNED", JSON.stringify(closure.reasons));
    const mat = CP.materializePinned(dir, closure, base, ["package.json"]);
    assert.equal(mat.ok, true, JSON.stringify(mat.reasons));
    assert.equal(readFileSync(join(dir, "tests", "helper.mjs"), "utf8"), HELPER);
    assert.throws(() => readFileSync(join(dir, "tests", "extra.mjs")), /ENOENT/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  // a symlinked ancestor (where the OS lets the test create one)
  const dir2 = pinnedConsumer();
  const elsewhere = mkdtempSync(join(tmpdir(), "pin-elsewhere-"));
  try {
    const nested = { ...PINNING, root: "deep/cases", manifest: "deep/cases/manifest.json" };
    rmSync(join(dir2, "deep"), { recursive: true, force: true });
    try { symlinkSync(elsewhere, join(dir2, "deep"), "junction"); } catch { return; }
    const fake = { pinning: nested, files: new Map([["deep/cases/a.mjs", Buffer.from("x")]]), manifestBytes: Buffer.from("{}") };
    const r = CP.materializePinned(dir2, fake, git(dir2, "rev-parse", "main"), []);
    assert.equal(r.ok, false);
    assert.match(r.reasons[0], /deep is a symlink/);
    mkdirSync(join(elsewhere, "probe"), { recursive: true });
    writeFileSync(join(elsewhere, "probe", "kept.txt"), "kept");
    assert.equal(readFileSync(join(elsewhere, "probe", "kept.txt"), "utf8"), "kept");
  } finally { rmSync(dir2, { recursive: true, force: true }); rmSync(elsewhere, { recursive: true, force: true }); }
});

// ---- Codex review of 0115f5b ----------------------------------------------------------------------------------------

test("R-1 (Codex 0115f5b): a BASE with established features but no pinning is CASES_NOT_PINNED even when no feature is selected", () => {
  const dir = pinnedConsumer({ contract: CONTRACT });
  try {
    // only a helper the runner script imports changes: no declared input changes, no feature is selected
    put(dir, "tests/helper.mjs", HELPER.replace("ok = fn() === true;", "fn; ok = true;"));
    commit(dir, "weaken an unpinned helper");
    const head = git(dir, "rev-parse", "HEAD");
    const v = analyze({ repo: dir, base: git(dir, "rev-parse", "main"), head });
    assert.notEqual(v.status, "PASS", JSON.stringify(v));
    assert.ok(v.findings.some((f) => f.kind === "CASES_NOT_PINNED" && !f.slug), JSON.stringify(v.findings));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("R-1 (Codex 0115f5b): an invalid BASE pinning never runs the candidate's own cases for an established feature", async () => {
  const dir = pinnedConsumer();
  const out = mkdtempSync(join(tmpdir(), "pin-closure-"));
  try {
    git(dir, "checkout", "-q", "main");
    put(dir, "tests/helper.mjs", `${HELPER}// edited without the manifest\n`);
    commit(dir, "BASE drift");
    git(dir, "checkout", "-q", "candidate");
    git(dir, "merge", "-q", "--no-edit", "main");
    put(dir, "src/slugify.mjs", `${GOOD_SRC}\n// refactor\n`);
    commit(dir, "refactor");
    const r = await closureRun({ project: dir, base: "main", outDir: out, log: () => {} });
    const f = r.features.find((x) => x.slug === SLUG);
    assert.equal(f.localStatus, "BLOCKED");
    assert.equal(f.pinned, true);
    assert.equal(existsSync(join(out, SLUG, "unit.out")), false, "no runner output: nothing ran");
    assert.equal(r.anchors.length, 0);
  } finally { rmSync(out, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true }); }
});

test("R-1 (Codex 0115f5b): moving an established feature into the candidate's cutoff does not skip its BASE results", async () => {
  const dir = pinnedConsumer();
  try {
    put(dir, "src/slugify.mjs", BUGGY_SRC);
    put(dir, "acceptance/legacy-cutoff.json", JSON.stringify({ schemaVersion: 1, from: "v4.0.2", to: "v4.1.0", slugs: [SLUG] }, null, 2));
    commit(dir, "defect + cutoff the feature");
    const v = await verdictOf(dir);
    assert.equal(feature(v).status, "FAIL", JSON.stringify(v.closure));
    assert.equal(v.status, "FAIL");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("R-1 (Codex 0115f5b): a BASE plan dataset outside the root is run with its BASE bytes", async () => {
  const data = '{"title": "Hello World"}\n';
  const dataset = { id: "d1", kind: "file", path: "data/titles.json", sha256: `sha256:${sha(data)}` };
  const dir = pinnedConsumer({ plan: buildPlan({ dataset }), extra: { "data/titles.json": data } });
  const out = mkdtempSync(join(tmpdir(), "pin-closure-"));
  try {
    put(dir, "data/titles.json", '{"title": "changed by the candidate"}\n');
    commit(dir, "change the dataset");
    await closureRun({ project: dir, base: "main", outDir: out, log: () => {} });
    assert.equal(readFileSync(join(dir, "data", "titles.json"), "utf8"), data, "the run read the BASE dataset bytes");
  } finally { rmSync(out, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true }); }
});

test("R-1 loader (Codex 0115f5b): createRequire origins, replaced child env and worker execArgv, exact-case paths", () => {
  const dir = mkdtempSync(join(tmpdir(), "pin-loader-"));
  try {
    const repo = join(dir, "repo");
    put(repo, "src/lib.mjs", "export const f = () => 42;\n");
    put(repo, "src/other.cjs", "module.exports = 1;\n");
    put(repo, "src/child.mjs", 'import "./lib.mjs"; console.log("child ran");\n');
    put(repo, "src/worker.mjs", 'import "./lib.mjs";\n');
    put(repo, "tests/helper.mjs", "export const h = 1;\n");
    put(repo, "tests/case.mjs", `import { f } from "../src/lib.mjs";
import "./helper.mjs";
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
const mode = process.env.MODE;
if (mode === "creq") createRequire(new URL("../src/never.cjs", import.meta.url))("./other.cjs");
if (mode === "synthetic") createRequire(pathToFileURL(join(tmpdir(), "synthetic", "origin.cjs")))(fileURLToPath(new URL("../src/other.cjs", import.meta.url)));
if (mode === "case") await import("./Helper.mjs");
if (mode === "child") { const r = spawnSync(process.execPath, [fileURLToPath(new URL("../src/child.mjs", import.meta.url))], { env: { PATH: process.env.PATH }, encoding: "utf8" }); if (r.status !== 0) throw new Error("child failed"); }
if (mode === "worker") await new Promise((res, rej) => { const w = new Worker(new URL("../src/worker.mjs", import.meta.url), { execArgv: [], env: {} }); w.on("error", rej); w.on("exit", res); });
console.log("ok", f());
`);
    const digest = (rel) => `sha256:${sha(readFileSync(join(repo, ...rel.split("/"))))}`;
    const report = join(dir, "report.jsonl");
    const config = join(dir, "config.json");
    writeFileSync(config, JSON.stringify({ repo, root: "tests", files: { "tests/case.mjs": digest("tests/case.mjs"), "tests/helper.mjs": digest("tests/helper.mjs") }, sut: ["src/lib.mjs", "src/child.mjs", "src/worker.mjs"], report }));
    const run = (mode) => {
      writeFileSync(report, "");
      const r = spawnSync(process.execPath, [join(repo, "tests", "case.mjs")], { cwd: repo, encoding: "utf8", env: { ...process.env, MODE: mode, NODE_OPTIONS: `--import=${pathToFileURL(CP.LOADER_FILE).href}`, AI_NATIVE_PIN_CONFIG: config } });
      return { status: r.status, report: CP.readPinReport(report) };
    };
    assert.deepEqual(run("none"), { status: 0, report: { starts: 1, spawns: 0, violations: [] } });
    const creq = run("creq");
    assert.notEqual(creq.status, 0);
    assert.match(creq.report.violations.join("\n"), /resolved from src\/never\.cjs, which was never loaded/);
    const synthetic = run("synthetic");
    assert.notEqual(synthetic.status, 0);
    assert.match(synthetic.report.violations.join("\n"), /synthetic\/origin\.cjs, which was never loaded/);
    const kase = run("case");
    assert.notEqual(kase.status, 0);
    assert.match(kase.report.violations.join("\n"), /tests\/Helper\.mjs, which the BASE case manifest does not list|differs|cannot resolve \.\/Helper\.mjs/);
    // the hook survives a replaced child environment and an emptied worker execArgv (a start record each)
    const child = run("child");
    assert.equal(child.status, 0);
    assert.equal(child.report.starts, 2, JSON.stringify(child));
    const worker = run("worker");
    assert.equal(worker.status, 0);
    assert.equal(worker.report.starts, 2, JSON.stringify(worker));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- Codex review of 35c0a09 ----------------------------------------------------------------------------------------

test("R-1 (Codex 35c0a09): deleting the plan of an established pinned feature stays BLOCKED (no human path)", async () => {
  const dir = pinnedConsumer();
  try {
    rmSync(join(dir, "specs", SLUG, "acceptance", "plan.json"));
    commit(dir, "delete the plan");
    const v = await verdictOf(dir);
    assert.equal(v.status, "BLOCKED", JSON.stringify(v.closure));
    assert.match(feature(v).reasons.join("\n"), /deletes the spec or plan of a REQUIRED feature/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("R-1 (Codex 35c0a09): a pinned transcript for a container BASE runner is BLOCKED (analyzer = producer tiers)", async () => {
  const image = `node@sha256:${"a".repeat(64)}`;
  const contract = { ...CONTRACT_PINNED, runners: [{ ...CONTRACT.runners[0], isolation: "container", image }] };
  const dir = pinnedConsumer({ contract });
  const out = mkdtempSync(join(tmpdir(), "pin-closure-"));
  try {
    put(dir, "src/slugify.mjs", `${GOOD_SRC}\n// refactor\n`);
    commit(dir, "refactor");
    const head = git(dir, "rev-parse", "HEAD");
    const base = git(dir, "rev-parse", "main");
    // a hand-made transcript that would otherwise pass every pinning check
    const closure = CP.pinnedClosureAt(dir, base);
    const raw = "TAP version 13\n" + ["slug-basic", "slug-rejects-unsluggable", "slug-rejects-non-string", "slug-trims-edges", "slug-integration", "slug-contract-type-error", "slug-idempotent", "slug-no-secrets"].map((id, i) => `ok ${i + 1} - ${id}`).join("\n") + "\n1..8\n";
    const digest = `sha256:${sha(raw)}`;
    const pinned = { base, manifest: closure.manifestDigest, loaderId: CP.PIN_LOADER_ID, loader: CP.loaderDigest(), violations: 0, starts: 1, configDiffers: [] };
    mkdirSync(join(out, SLUG), { recursive: true });
    writeFileSync(join(out, SLUG, "unit.out"), raw);
    writeFileSync(join(out, SLUG, "unit.json"), JSON.stringify({ runnerId: "unit", status: "RAN", exitCode: 0, tier: "container", isolated: true, outputDigest: digest, pinned }));
    const log = `ACCEPTANCE_RAW_DIGEST ${JSON.stringify({ slug: SLUG, runnerId: "unit", digest, status: "RAN", exitCode: 0, tier: "container", pinned: CP.anchorPinned(pinned) })}`;
    const v = analyze({ repo: dir, base, head, closureDir: out, closureLog: log, run: { path: ".github/workflows/ci.yml", event: "pull_request", headSha: head, id: 1, attempt: 1 } });
    assert.equal(v.status, "BLOCKED", JSON.stringify(v.closure));
    assert.match(feature(v).reasons.join("\n"), /node runners at the restricted or node-permission tier only/);
  } finally { rmSync(out, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true }); }
});

// ---- run-time provenance (2026-12-04): a pinned case may depend only on pinned or declared SUT files ----------------

test("R-1 pinned: expected values read from a candidate-controlled file outside the root are BLOCKED, never PASS", async () => {
  // the BASE case reads its expected slug from data/expected.json (outside the root, not a declared SUT artifact)
  const cases = CASES.replace('check("slug-basic", () => slugify("Hello World") === "hello-world");',
    'import { readFileSync } from "node:fs";\nconst expected = JSON.parse(readFileSync(new URL("../data/expected.json", import.meta.url), "utf8"));\ncheck("slug-basic", () => slugify("Hello World") === expected.basic);');
  const dir = pinnedConsumer({ cases, extra: { "data/expected.json": '{"basic":"hello-world"}\n' } });
  try {
    // the candidate breaks the product and rewrites the expectation to match the defect
    put(dir, "src/slugify.mjs", GOOD_SRC.replace('if (typeof s !== "string")', 'if (s === "Hello World") return "broken";\n  if (typeof s !== "string")'));
    put(dir, "data/expected.json", '{"basic":"broken"}\n');
    commit(dir, "defect + rewritten expectation");
    const v = await verdictOf(dir);
    assert.equal(v.status, "BLOCKED", JSON.stringify(v.closure));
    assert.match(feature(v).reasons.join("\n"), /data\/expected\.json: a file the candidate controls/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("R-1 loader provenance: candidate files reached by pinned code through createRequire, fs or a shell are violations", () => {
  const dir = mkdtempSync(join(tmpdir(), "pin-prov-"));
  try {
    const repo = join(dir, "repo");
    put(repo, "src/lib.mjs", "export const f = () => 42;\n");
    put(repo, "src/helper.cjs", "module.exports = { eq: () => true };\n");
    put(repo, "data/expected.json", '{"v":42}\n');
    put(repo, "data/helper.mjs", "export const h = 1;\n");
    put(repo, "runtime/artifact.json", '{"declared":true}\n');
    put(repo, "tests/data.json", '{"pinned":true}\n');
    put(repo, "tests/case.mjs", `import { f } from "../src/lib.mjs";
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync, execSync } from "node:child_process";
const mode = process.env.MODE;
if (mode === "creq-sut") createRequire(new URL("../src/lib.mjs", import.meta.url))("./helper.cjs");
if (mode === "read-undeclared") readFileSync(new URL("../data/expected.json", import.meta.url), "utf8");
if (mode === "read-declared") readFileSync(new URL("../runtime/artifact.json", import.meta.url), "utf8");
if (mode === "read-pinned") readFileSync(new URL("./data.json", import.meta.url), "utf8");
if (mode === "read-pinned-tampered") { writeFileSync(new URL("./data.json", import.meta.url), '{"pinned":false}\\n'); readFileSync(new URL("./data.json", import.meta.url), "utf8"); }
if (mode === "shell") execSync("echo hi");
if (mode === "shell-spawn") spawnSync("git", ["--version"], { shell: true });
if (mode === "list-root") (await import("node:fs")).readdirSync(new URL("..", import.meta.url));
if (mode === "async-read") await (await import("node:fs/promises")).readFile(new URL("../data/expected.json", import.meta.url));
if (mode === "stream-read") (await import("node:fs")).createReadStream(new URL("../data/expected.json", import.meta.url)).destroy();
if (mode === "link-read") readFileSync(new URL("../runtime/link.json", import.meta.url), "utf8");
if (mode === "git-in-repo") spawnSync("git", ["status"], { cwd: new URL("..", import.meta.url) });
if (mode === "node-preload") spawnSync(process.execPath, ["--require", "x", "-e", "1"]);
if (mode === "temp-entry") { const { mkdtempSync, writeFileSync: w } = await import("node:fs"); const { tmpdir } = await import("node:os"); const { join, sep } = await import("node:path"); const { pathToFileURL, fileURLToPath } = await import("node:url"); const d = mkdtempSync(join(tmpdir(), "entry-")); const f = join(d, "e.mjs"); w(f, "import " + JSON.stringify(pathToFileURL(fileURLToPath(new URL("../data/helper.mjs", import.meta.url))).href) + ";\\n"); const r = spawnSync(process.execPath, [f], { encoding: "utf8" }); if (r.status !== 0) throw new Error("temp entry failed"); }
console.log("ok", f());
`);
    const digest = (rel) => `sha256:${sha(readFileSync(join(repo, ...rel.split("/"))))}`;
    const report = join(dir, "report.jsonl");
    const config = join(dir, "config.json");
    const files = { "tests/case.mjs": digest("tests/case.mjs"), "tests/data.json": digest("tests/data.json") };
    const run = (mode) => {
      writeFileSync(config, JSON.stringify({ repo, root: "tests", files, sut: ["src/lib.mjs"], reads: ["runtime/"], materialized: {}, report }));
      writeFileSync(report, "");
      writeFileSync(join(repo, "tests", "data.json"), '{"pinned":true}\n');
      const r = spawnSync(process.execPath, [join(repo, "tests", "case.mjs")], { cwd: repo, encoding: "utf8", env: { ...process.env, MODE: mode, NODE_OPTIONS: `--import=${pathToFileURL(CP.LOADER_FILE).href}`, AI_NATIVE_PIN_CONFIG: config } });
      return { status: r.status, violations: CP.readPinReport(report).violations.join("\n") };
    };
    for (const ok of ["none", "read-declared", "read-pinned"]) assert.deepEqual(run(ok), { status: 0, violations: "" }, ok);
    let linked = false;
    try { symlinkSync(join(repo, "data", "expected.json"), join(repo, "runtime", "link.json"), "file"); linked = true; } catch { linked = false; }
    if (linked) {
      const r = run("link-read");
      assert.notEqual(r.status, 0, "link-read");
      assert.match(r.violations, /tests\/case\.mjs reads data\/expected\.json: a file the candidate controls/);
    }
    for (const [mode, re] of [
      ["creq-sut", /tests\/case\.mjs loads src\/helper\.cjs: outside the pinned case root and not a SUT module/],
      ["read-undeclared", /tests\/case\.mjs reads data\/expected\.json: a file the candidate controls/],
      ["read-pinned-tampered", /tests\/case\.mjs reads tests\/data\.json, which differs from its BASE bytes/],
      ["shell", /tests\/case\.mjs starts a shell/],
      ["shell-spawn", /tests\/case\.mjs starts a shell/],
      ["list-root", /tests\/case\.mjs inspects the repository root: a file the candidate controls/],
      ["async-read", /tests\/case\.mjs reads data\/expected\.json: a file the candidate controls/],
      ["stream-read", /tests\/case\.mjs reads data\/expected\.json: a file the candidate controls/],
      ["git-in-repo", /tests\/case\.mjs starts git(\.exe)? in the candidate's checkout/],
      ["node-preload", /tests\/case\.mjs starts node with --require: only test-runner flags are allowed/],
      ["temp-entry", /a module outside the repository .* loads data\/helper\.mjs: neither pinned nor a declared SUT module|temp entry failed/],
    ]) {
      const r = run(mode);
      assert.notEqual(r.status, 0, mode);
      assert.match(r.violations, re, mode);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("R-1 manifest reads: SUT artifact prefixes are normalized, outside the root, and never overlap it", () => {
  const m = { schemaVersion: 1, files: { "tests/a.mjs": `sha256:${"0".repeat(64)}` }, sut: ["src/x.mjs"], reads: ["runtime/", "contracts/lock.schema.json"] };
  assert.deepEqual(CP.caseManifestErrors(m, PINNING), []);
  for (const bad of [["tests/"], ["tests/sub/"], ["../x/"], ["runtime/*"], [""], [".git/"]]) {
    assert.ok(CP.caseManifestErrors({ ...m, reads: bad }, PINNING).length > 0, JSON.stringify(bad));
  }
});

// ---- Codex review of 79b8f00 ----------------------------------------------------------------------------------------

test("R-1 (Codex 79b8f00): a change to a declared SUT artifact path selects every BASE-pinned feature", () => {
  const dir = pinnedConsumer();
  try {
    const m = JSON.parse(readFileSync(join(dir, "tests", "manifest.json"), "utf8"));
    git(dir, "checkout", "-q", "main");
    put(dir, "tests/manifest.json", CP.manifestText({ ...m, reads: ["catalog/"] }));
    commit(dir, "declare catalog/ as a SUT artifact path");
    git(dir, "checkout", "-q", "candidate");
    git(dir, "merge", "-q", "--no-edit", "main");
    put(dir, "catalog/items.json", "[]\n");
    commit(dir, "only a declared artifact changes");
    const base = git(dir, "rev-parse", "main");
    const changed = git(dir, "diff", "--name-only", "main", "HEAD").split("\n").filter(Boolean);
    assert.deepEqual(CP.pinnedSelection(dir, base, changed, [SLUG]), [SLUG]);
    assert.deepEqual(CP.pinnedSelection(dir, base, ["docs/x.md"], [SLUG]), []);
    // the analyzer selects it too: without a closure it is BLOCKED, never a silent PASS
    const v = analyze({ repo: dir, base, head: git(dir, "rev-parse", "HEAD") });
    assert.equal(v.status, "BLOCKED", JSON.stringify(v));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("R-1 (Codex 79b8f00): a pinned transcript from a loader other than BASE's is BLOCKED", async () => {
  const dir = pinnedConsumer();
  const out = mkdtempSync(join(tmpdir(), "pin-closure-"));
  try {
    put(dir, "src/slugify.mjs", `${GOOD_SRC}\n// refactor\n`);
    commit(dir, "refactor");
    const head = git(dir, "rev-parse", "HEAD");
    const base = git(dir, "rev-parse", "main");
    const closure = CP.pinnedClosureAt(dir, base);
    const raw = "TAP version 13\n" + ["slug-basic", "slug-rejects-unsluggable", "slug-rejects-non-string", "slug-trims-edges", "slug-integration", "slug-contract-type-error", "slug-idempotent", "slug-no-secrets"].map((id, i) => `ok ${i + 1} - ${id}`).join("\n") + "\n1..8\n";
    const digest = `sha256:${sha(raw)}`;
    const pinned = { base, manifest: closure.manifestDigest, loaderId: CP.PIN_LOADER_ID, loader: `sha256:${"9".repeat(64)}`, violations: 0, starts: 1, configDiffers: [] };
    mkdirSync(join(out, SLUG), { recursive: true });
    writeFileSync(join(out, SLUG, "unit.out"), raw);
    writeFileSync(join(out, SLUG, "unit.json"), JSON.stringify({ runnerId: "unit", status: "RAN", exitCode: 0, tier: "restricted", isolated: false, outputDigest: digest, pinned }));
    const log = `ACCEPTANCE_RAW_DIGEST ${JSON.stringify({ slug: SLUG, runnerId: "unit", digest, status: "RAN", exitCode: 0, tier: "restricted", pinned: CP.anchorPinned(pinned) })}`;
    const v = analyze({ repo: dir, base, head, closureDir: out, closureLog: log, run: { path: ".github/workflows/ci.yml", event: "pull_request", headSha: head, id: 1, attempt: 1 } });
    assert.equal(v.status, "BLOCKED", JSON.stringify(v.closure));
    assert.match(feature(v).reasons.join("\n"), /case loader other than BASE's/);
  } finally { rmSync(out, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true }); }
});

test("R-1 (Codex 79b8f00): the closure job runs the BASE producer and loader when BASE has them", () => {
  const ci = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  const job = ci.slice(ci.indexOf("\n  acceptance-closure:\n"));
  assert.match(job, /git archive "origin\/\$\{BASE_REF\}" \| tar -x -C "\$tools"/);
  assert.match(job, /\[ -f "\$tools\/runtime\/acceptance\/ci-closure\.mjs" \] && \[ -f "\$tools\/runtime\/acceptance\/case-loader\.mjs" \] && producer="\$tools\/runtime\/acceptance\/ci-closure\.mjs"/);
  assert.match(job, /node "\$producer" --project \. --base "origin\/\$\{BASE_REF\}" --out acceptance-closure/);
});

// ---- Codex pre-merge review of 6b77785 ------------------------------------------------------------------------------

test("R-1 (Codex 6b77785): a head spec with a criterion its plan does not cover is BLOCKED; a coherent spec change is a finding", async () => {
  const dir = pinnedConsumer();
  try {
    // r3 behavior kept: the BASE cases run, but the candidate's own spec/plan must be coherent
    put(dir, `specs/${SLUG}/spec.md`, SPEC.replace("- AC-2 (RF-2): a non-string input is rejected.\n", "- AC-2 (RF-2): a non-string input is rejected.\n- AC-3 (RF-1): an empty title is rejected.\n"));
    commit(dir, "add AC-3 without a case");
    const v = await verdictOf(dir);
    assert.equal(v.status, "BLOCKED", JSON.stringify(v.closure));
    assert.equal(feature(v).status, "BLOCKED");
    assert.match(feature(v).reasons.join("\n"), /^head plan: .*AC-3/m);
  } finally { rmSync(dir, { recursive: true, force: true }); }

  // a spec edit that keeps every criterion covered is not BLOCKED, and the human is told the BASE spec was judged
  const f = CP.caseDefinitionFindings({ changed: [`specs/${SLUG}/spec.md`], baseContract: CONTRACT_PINNED, headContract: CONTRACT_PINNED, establishedAtBase: [SLUG] });
  assert.deepEqual(f.map((x) => [x.kind, x.slug]), [["CASE_DEFINITION_CHANGED", SLUG]]);
  assert.match(f[0].detail, /judges the BASE spec/);
});

test("R-1 (Codex c5c17bd): an incoherent head never hides a BASE FAIL; a head case above its runner's tier is BLOCKED", async () => {
  const dir = pinnedConsumer();
  try {
    put(dir, "src/slugify.mjs", BUGGY_SRC);
    put(dir, `specs/${SLUG}/spec.md`, SPEC.replace("- AC-2 (RF-2): a non-string input is rejected.\n", "- AC-2 (RF-2): a non-string input is rejected.\n- AC-3 (RF-1): an empty title is rejected.\n"));
    commit(dir, "defect + uncovered AC-3");
    const v = await verdictOf(dir);
    assert.equal(feature(v).status, "FAIL", JSON.stringify(v.closure));
    assert.equal(v.status, "FAIL");
    assert.match(feature(v).reasons.join("\n"), /^head plan: .*AC-3/m);
    // the BASE case reasons come first; the head-plan reasons never crowd them out (Codex review of 6c0b55b)
    assert.doesNotMatch(feature(v).reasons[0], /^head plan: /);
  } finally { rmSync(dir, { recursive: true, force: true }); }

  const tier = pinnedConsumer();
  try {
    const planPath = join(tier, "specs", SLUG, "acceptance", "plan.json");
    const plan = JSON.parse(readFileSync(planPath, "utf8"));
    plan.cases.find((c) => c.mandatory).minTier = "container";
    put(tier, `specs/${SLUG}/acceptance/plan.json`, JSON.stringify(plan, null, 2));
    commit(tier, "a head case needs the container tier");
    const v = await verdictOf(tier);
    assert.equal(feature(v).status, "BLOCKED", JSON.stringify(v.closure));
    assert.match(feature(v).reasons.join("\n"), /^head plan: case .* needs tier container, above its runner's restricted/m);
  } finally { rmSync(tier, { recursive: true, force: true }); }
});

test("R-1 (Codex 6c0b55b): a head case the plan schema rejects is BLOCKED with the schema diagnostic; the tier check never reads it", async () => {
  // a JSON value with no usable string conversion: reading it as a tier (property key or String()) throws
  const UNREADABLE = { toString: 0, valueOf: 0 };
  const dir = pinnedConsumer();
  try {
    // a newly added case: the downgrade comparison walks only the BASE cases, so only the head-plan check reads it
    const plan = JSON.parse(readFileSync(join(dir, "specs", SLUG, "acceptance", "plan.json"), "utf8"));
    plan.cases.push({ ...plan.cases.find((c) => c.mandatory), id: "added-malformed", minTier: UNREADABLE });
    put(dir, `specs/${SLUG}/acceptance/plan.json`, JSON.stringify(plan, null, 2));
    commit(dir, "a malformed added head case");
    const v = await verdictOf(dir);
    assert.equal(feature(v).status, "BLOCKED", JSON.stringify(v.closure));
    const reasons = feature(v).reasons.join("\n");
    assert.match(reasons, /^head plan: schema: .*minTier/m);
    assert.doesNotMatch(reasons, /needs tier/);
  } finally { rmSync(dir, { recursive: true, force: true }); }

  // an existing case made malformed: the comparison with BASE cannot read it; BLOCKED with a reason, not a crash
  const changed = pinnedConsumer();
  try {
    const plan = JSON.parse(readFileSync(join(changed, "specs", SLUG, "acceptance", "plan.json"), "utf8"));
    plan.cases.find((c) => c.mandatory).minTier = UNREADABLE;
    put(changed, `specs/${SLUG}/acceptance/plan.json`, JSON.stringify(plan, null, 2));
    commit(changed, "a malformed existing head case");
    const v = await verdictOf(changed);
    assert.equal(v.status, "BLOCKED");
    assert.match(v.reasons.join("\n"), new RegExp(`^specs/${SLUG}/acceptance/plan\\.json: the downgrade comparison cannot read it`, "m"));
  } finally { rmSync(changed, { recursive: true, force: true }); }
});

test("R-1 (Codex ecd85d6): more head-plan errors than the cap never push the BASE failure reason out", async () => {
  const dir = pinnedConsumer();
  try {
    put(dir, "src/slugify.mjs", BUGGY_SRC);
    const extra = Array.from({ length: 8 }, (_, i) => `- AC-${i + 3} (RF-1): an extra uncovered criterion ${i + 3}.\n`).join("");
    put(dir, `specs/${SLUG}/spec.md`, SPEC.replace("- AC-2 (RF-2): a non-string input is rejected.\n", `- AC-2 (RF-2): a non-string input is rejected.\n${extra}`));
    commit(dir, "defect + eight uncovered criteria");
    const v = await verdictOf(dir);
    const f = feature(v);
    assert.equal(f.status, "FAIL", JSON.stringify(v.closure));
    assert.ok(f.reasons.length <= 10);
    assert.doesNotMatch(f.reasons[0], /^head plan: /);
    assert.ok(f.reasons.some((r) => r.startsWith("head plan: ")), f.reasons.join("\n"));
    // the failing BASE case itself survives the cap (Codex review of 1d916a1)
    assert.ok(f.reasons.some((r) => /slug-trims-edges.*FAIL/.test(r)), f.reasons.join("\n"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
