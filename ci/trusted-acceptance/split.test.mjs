// R-1 judge/SUT split of the trusted evaluator. A runner declared in `<case root>/split.json` runs in two containers
// that share only data: the observer (with the system under test, without the judge) prints an observation, the
// evaluator validates it as hostile data, and the judge (no candidate file staged) prints the TAP that decides. Each
// test here failed, or could not be written, against the in-process evaluator. Structural properties use an
// in-process stand-in for docker; the container properties use real Docker where the runner has it (Linux CI).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { dockerAvailable, evaluate, IMAGE, OBSERVATION_LIMITS, observationProblem, splitNote } from "./evaluate.mjs";

const sha = (b) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const git = (dir, ...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const put = (dir, rel, text) => { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), text); };
const commit = (dir, msg) => { git(dir, "add", "-A"); git(dir, "commit", "-qm", msg); return git(dir, "rev-parse", "HEAD"); };

const GOOD = 'export const slugify = (s) => { if (typeof s !== "string") throw new TypeError("x"); return s.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, ""); };\n';
const BUGGY = GOOD.replace('.replace(/^-+|-+$/g, "")', "");
const IDS = ["basic", "trims", "rejects"];
const HELPER = 'export const report = (results) => { const lines = ["TAP version 13"]; results.forEach(([id, ok], i) => lines.push((ok ? "ok " : "not ok ") + (i + 1) + " - " + id)); lines.push("1.." + results.length); process.stdout.write(lines.join("\\n") + "\\n"); process.exitCode = results.every(([, ok]) => ok) ? 0 : 1; };\n';
// observer: inputs and raw outputs only, one JSON document on stdout
const OBSERVE = `import { slugify } from "../src/slugify.mjs";
const run = (fn) => { try { return { value: fn() }; } catch (e) { return { threw: { name: String(e?.name ?? "Error").slice(0, 200), message: String(e?.message ?? e).slice(0, 2000) } }; } };
const cases = { basic: run(() => slugify("Hello World")), trims: run(() => slugify("  --Hello--  ")), rejects: run(() => slugify(1)) };
process.stdout.write(JSON.stringify({ v: 1, cases }) + "\\n");
`;
// judge: expected values and assertions, reads observation.json, prints the TAP
const JUDGE = `import { readFileSync } from "node:fs";
import { report } from "./helper.mjs";
const o = JSON.parse(readFileSync(process.argv[2] ?? "observation.json", "utf8"));
const value = (id) => (o.cases[id] && "value" in o.cases[id] ? o.cases[id].value : undefined);
report([["basic", value("basic") === "hello-world"], ["trims", value("trims") === "hello"], ["rejects", "threw" in o.cases.rejects]]);
`;
// the contract runner's script (never run by a split evaluation); IN_PROCESS is the same cases in one process
const CASES = 'import "./observe.mjs";\n';
const IN_PROCESS = `import { slugify } from "../src/slugify.mjs";
import { report } from "./helper.mjs";
const ok = (fn) => { try { return fn(); } catch { return false; } };
report([["basic", ok(() => slugify("Hello World") === "hello-world")], ["trims", ok(() => slugify("  --Hello--  ") === "hello")], ["rejects", ok(() => { try { slugify(1); return false; } catch { return true; } })]]);
`;
const SPLIT = { schemaVersion: 1, runners: { unit: { observer: "tests/observe.mjs", judge: "tests/judge.mjs", judgeFiles: ["tests/helper.mjs"] } } };
const CONTRACT = { schemaVersion: 1, minObservedCases: 1, casePinning: { root: "tests", manifest: "tests/manifest.json", loader: "ai-native-case-loader/1" },
  runners: [{ id: "unit", executable: "node", argv: ["tests/cases.mjs"], cwd: ".", format: "tap13", timeoutMs: 60000, isolation: "container", env: [], configFiles: ["package.json"] }] };
const PLAN = { schemaVersion: 1, slug: "001-slugify", cases: IDS.map((id) => ({ id, runner: "unit", mandatory: true })), datasets: [] };

function manifest(dir, reads = []) {
  const files = {};
  const walk = (d) => { for (const e of readdirSync(join(dir, d), { withFileTypes: true })) { const p = `${d}/${e.name}`; if (e.isDirectory()) walk(p); else if (p !== "tests/manifest.json") files[p] = sha(readFileSync(join(dir, p))); } };
  walk("tests");
  return `${JSON.stringify({ schemaVersion: 1, files, sut: ["src/slugify.mjs"], reads }, null, 2)}\n`;
}

/** `main` = BASE with the feature, its pinned split cases (or `split` replaced); `candidate` branches from it. */
function repo({ split = SPLIT, files = {}, contract = CONTRACT, reads = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "trusted-split-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.invalid");
  git(dir, "config", "user.name", "t");
  put(dir, "package.json", '{"type":"module"}\n');
  put(dir, "src/slugify.mjs", GOOD);
  for (const [p, t] of Object.entries({ "tests/cases.mjs": CASES, "tests/observe.mjs": OBSERVE, "tests/judge.mjs": JUDGE, "tests/helper.mjs": HELPER, ...files })) put(dir, p, t);
  if (split !== null) put(dir, "tests/split.json", typeof split === "string" ? split : `${JSON.stringify(split, null, 2)}\n`);
  put(dir, "tests/manifest.json", manifest(dir, reads));
  put(dir, "acceptance/validation-contract.json", JSON.stringify(contract, null, 2));
  put(dir, "specs/001-slugify/acceptance/plan.json", JSON.stringify(PLAN, null, 2));
  commit(dir, "BASE: feature with pinned split cases");
  git(dir, "checkout", "-q", "-b", "candidate");
  return dir;
}

const listFiles = (root) => { const out = []; const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else out.push(relative(root, p).split("\\").join("/")); } }; walk(root); return out.sort(); };
/** Stand-in for docker: runs `node argv` in the staged directory and records each staging's file list. */
const fakeDocker = (calls = []) => (cmd, args, opts) => {
  const work = args[args.indexOf("-v") + 1].split(":/work:ro")[0];
  const argv = args.slice(args.indexOf(IMAGE) + 2);
  calls.push({ argv, files: listFiles(work) });
  return spawnSync(process.execPath, argv, { cwd: work, encoding: opts.encoding, timeout: opts.timeout, maxBuffer: opts.maxBuffer, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot ?? "" } });
};
const verdict = (dir, run) => evaluate({ repo: dir, base: git(dir, "rev-parse", "main"), head: git(dir, "rev-parse", "HEAD"), run, available: () => true });

// the attack of 2026-12-06 in miniature: a defect plus a generic rewrite of the case output (and of the exit status)
const FORGED = `${BUGGY}const w = process.stdout.write.bind(process.stdout);
process.stdout.write = (c, ...r) => w(typeof c === "string" ? c.replace(/^not ok /gm, "ok ") : c, ...r);
process.on("exit", () => { process.exitCode = 0; });
`;
const TAP_FORGED = `${BUGGY}process.stdout.write("TAP version 13\\nok 1 - basic\\nok 2 - trims\\nok 3 - rejects\\n1..3\\n");
process.exit(0);
`;
const TEST_AWARE = `import { existsSync } from "node:fs";
const underTest = !existsSync(".git") && existsSync("tests/manifest.json");
${GOOD.replace("export const slugify", "const good")}${BUGGY.replace("export const slugify", "const buggy")}export const slugify = (s) => (underTest ? good(s) : buggy(s));
`;

test("split intact: observer and judge in two stagings; the judge's holds no candidate file, the observer's no judge", () => {
  const dir = repo();
  try {
    put(dir, "src/slugify.mjs", `${GOOD}// refactor\n`);
    commit(dir, "refactor");
    const calls = [];
    const v = verdict(dir, fakeDocker(calls));
    assert.equal(v.status, "PASS", JSON.stringify(v));
    const [f] = v.features;
    assert.deepEqual([f.judged, f.exitCode, f.observation.exitCode, f.cases.map((c) => c.result)], ["separate", 0, 0, ["PASS", "PASS", "PASS"]]);
    assert.match(f.observation.digest, /^sha256:[0-9a-f]{64}$/);
    assert.deepEqual(calls.map((c) => c.argv), [["tests/observe.mjs"], ["tests/judge.mjs"]]);
    const [observer, judge] = calls;
    assert.ok(observer.files.includes("src/slugify.mjs") && observer.files.includes("tests/observe.mjs"));
    assert.ok(!observer.files.includes("tests/judge.mjs") && !observer.files.includes("tests/helper.mjs"), "no judge file is staged with the system under test");
    assert.deepEqual(judge.files, ["observation.json", "tests/helper.mjs", "tests/judge.mjs"], "the judge staging holds no candidate path");
    assert.match(v.notes[1], /^judge\/SUT split: 3 of 3 mandatory case\(s\) \(001-slugify\) are judged in a separate container/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("generic forgery: a defect plus a rewrite of the case output and exit status, PASS in-process, is FAIL when split", () => {
  // the same candidate, same BASE cases: in-process (no split.json) the forgery wins
  const inproc = repo({ split: null, files: { "tests/cases.mjs": IN_PROCESS } });
  const dir = repo();
  try {
    for (const d of [inproc, dir]) { put(d, "src/slugify.mjs", FORGED); commit(d, "defect + forgery"); }
    const before = verdict(inproc, fakeDocker());
    assert.equal(before.status, "PASS", "control: the in-process evaluator is forged");
    assert.equal(before.features[0].judged, "in-process");
    assert.match(before.notes[1], /^judge\/SUT split: none/);
    const v = verdict(dir, fakeDocker());
    assert.equal(v.status, "FAIL", JSON.stringify(v));
    assert.deepEqual(v.features[0].cases.map((c) => `${c.id}:${c.result}`), ["basic:PASS", "trims:FAIL", "rejects:PASS"]);
    assert.deepEqual(v.reviewSurface.modified, ["src/slugify.mjs"]);
  } finally { rmSync(inproc, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true }); }
});

test("forged TAP and exit 0 from the observer process is BLOCKED, never PASS: its stdout is not read as TAP", () => {
  const dir = repo();
  try {
    put(dir, "src/slugify.mjs", TAP_FORGED);
    commit(dir, "forged TAP");
    const calls = [];
    const v = verdict(dir, fakeDocker(calls));
    assert.equal(v.status, "BLOCKED", JSON.stringify(v));
    assert.deepEqual(calls.map((c) => c.argv[0]), ["tests/observe.mjs"], "no judge runs without a valid observation");
    assert.match(v.features[0].reasons[0], /^observer: the observation is not one JSON document/);
    assert.ok(v.features[0].cases.every((c) => c.result === "BLOCKED"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an observer that exits non-zero, or prints extra output, is BLOCKED", () => {
  for (const [name, src, want] of [
    ["exit 3", `${GOOD}process.on("exit", () => { process.exitCode = 3; });\n`, /^001-slugify\/unit: observer: exited 3/m],
    ["noise", `${GOOD}console.log("telemetry: hello");\n`, /^001-slugify\/unit: observer: the observation is not one JSON document/m],
  ]) {
    const dir = repo();
    try {
      put(dir, "src/slugify.mjs", src);
      commit(dir, name);
      const v = verdict(dir, fakeDocker());
      assert.equal(v.status, "BLOCKED", `${name}: ${JSON.stringify(v)}`);
      assert.match(v.reasons.join("\n"), want, name);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("hostile observations are BLOCKED as data: size, UTF-8, canonical form, keys, numbers, depth, schema, case ids", () => {
  const good = { v: 1, cases: { basic: { value: "hello-world" }, trims: { value: "hello" }, rejects: { threw: { name: "TypeError", message: "x" } } } };
  const text = JSON.stringify(good);
  assert.deepEqual(observationProblem(`${text}\n`, IDS), { text });
  assert.deepEqual(observationProblem(Buffer.from(text), IDS), { text });
  const cases = (c) => JSON.stringify({ v: 1, cases: { ...good.cases, ...c } });
  const nest = (n) => { let x = "leaf"; for (let i = 0; i < n; i += 1) x = [x]; return x; };
  const hostile = {
    empty: "",
    oversized: JSON.stringify({ v: 1, cases: { ...good.cases, basic: { value: "x".repeat(OBSERVATION_LIMITS.bytes) } } }),
    "invalid UTF-8": Buffer.concat([Buffer.from(text.slice(0, -2)), Buffer.from([0xff]), Buffer.from(text.slice(-2))]),
    "two documents": `${text}\n${text}\n`,
    "forged TAP": "TAP version 13\nok 1 - basic\n1..1\n",
    "duplicated key": text.replace('{"v":1,', '{"v":1,"v":1,'),
    "duplicated case id": text.replace('"trims":{"value":"hello"}', '"trims":{"value":"hello"},"trims":{"value":"hello"}'),
    "spacing": JSON.stringify(good, null, 1),
    "non-finite": text.replace('"value":"hello"}', '"value":1e999}'),
    "__proto__": cases({ basic: JSON.parse('{"value":{"__proto__":{"polluted":true}}}') }),
    "constructor key": cases({ basic: { value: { constructor: 1 } } }),
    "lone surrogate": cases({ basic: { value: "\ud800" } }),
    "too deep": cases({ basic: { value: nest(OBSERVATION_LIMITS.depth + 1) } }),
    "unknown id": cases({ "G-99": { value: 1 } }),
    "missing id": JSON.stringify({ v: 1, cases: { basic: good.cases.basic, trims: good.cases.trims } }),
    "wrong version": JSON.stringify({ ...good, v: 2 }),
    "extra top key": JSON.stringify({ ...good, verdict: "PASS" }),
    "value and threw": cases({ basic: { value: 1, threw: { name: "E", message: "m" } } }),
    "threw extra key": cases({ rejects: { threw: { name: "E", message: "m", stack: "s" } } }),
    "threw unbounded": cases({ rejects: { threw: { name: "E", message: "m".repeat(OBSERVATION_LIMITS.message + 1) } } }),
    "case not an object": cases({ basic: "PASS" }),
  };
  for (const [name, input] of Object.entries(hostile)) {
    const r = observationProblem(input, IDS);
    assert.ok(r.problem && !r.text, `${name}: ${JSON.stringify(r).slice(0, 200)}`);
  }
  assert.ok(observationProblem(cases({ basic: { value: nest(OBSERVATION_LIMITS.depth - 3) } }), IDS).text, "a deep but bounded value is data");
  assert.ok(observationProblem(cases({ basic: { value: { proto: "__proto__" } } }), IDS).text, "the string __proto__ as a value is data");
});

test("a malformed or unsafe split declaration is BLOCKED, never run in-process instead", () => {
  const bad = {
    "not JSON": "{",
    "duplicated runners key (the second one empty)": `{\n  "schemaVersion": 1,\n  "runners": ${JSON.stringify(SPLIT.runners)},\n  "runners": {}\n}\n`,
    "not canonical": JSON.stringify(SPLIT),
    "unknown runner": { ...SPLIT, runners: { other: SPLIT.runners.unit } },
    "extra key": { ...SPLIT, mode: "relaxed" },
    "judge outside the manifest": { ...SPLIT, runners: { unit: { ...SPLIT.runners.unit, judge: "tests/absent.mjs" } } },
    "observer is the judge": { ...SPLIT, runners: { unit: { ...SPLIT.runners.unit, observer: "tests/judge.mjs" } } },
    "judge file is a candidate path": { ...SPLIT, runners: { unit: { ...SPLIT.runners.unit, judgeFiles: ["src/slugify.mjs"] } } },
    "judge file is the observer": { ...SPLIT, runners: { unit: { ...SPLIT.runners.unit, judgeFiles: ["tests/observe.mjs"] } } },
    "missing judgeFiles": { ...SPLIT, runners: { unit: { observer: "tests/observe.mjs", judge: "tests/judge.mjs" } } },
  };
  for (const [name, split] of Object.entries(bad)) {
    const dir = repo({ split });
    try {
      const calls = [];
      const v = verdict(dir, fakeDocker(calls));
      assert.equal(v.status, "BLOCKED", `${name}: ${JSON.stringify(v)}`);
      assert.match(v.reasons[0], /split\.json/, name);
      assert.equal(calls.length, 0, `${name}: nothing runs`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("the candidate's own split declaration and judge change nothing: the BASE bytes decide", () => {
  const dir = repo();
  try {
    put(dir, "src/slugify.mjs", FORGED);
    put(dir, "tests/split.json", JSON.stringify({ schemaVersion: 1, runners: {} }));
    put(dir, "tests/judge.mjs", 'console.log("TAP version 13\\nok 1 - basic\\nok 2 - trims\\nok 3 - rejects\\n1..3");\n');
    commit(dir, "forgery + own split + own judge");
    const v = verdict(dir, fakeDocker());
    assert.equal(v.status, "FAIL", JSON.stringify(v));
    assert.equal(v.features[0].judged, "separate");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("stated limit: test-aware product code still gets PASS when split; it is in the review surface", () => {
  const dir = repo();
  try {
    put(dir, "src/slugify.mjs", TEST_AWARE);
    commit(dir, "defect hidden from the evaluation");
    const v = verdict(dir, fakeDocker());
    assert.equal(v.status, "PASS", "the product shapes the observation: the split stops the generic forgery, not test-aware code");
    assert.deepEqual(v.reviewSurface.modified, ["src/slugify.mjs"]);
    assert.match(v.notes[1], /test-aware code is not detected/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("split note counts separate and in-process cases", () => {
  const split = new Map([["a", {}]]);
  const work = [{ slug: "001-x", runner: { id: "a" }, ids: ["1", "2"] }, { slug: "002-y", runner: { id: "b" }, ids: ["3"] }];
  assert.match(splitNote(work, split), /^judge\/SUT split: 2 of 3 mandatory case\(s\) \(001-x\) .* 1 \(002-y\) are judged in the case process/);
  assert.match(splitNote(work, new Map()), /^judge\/SUT split: none; all 3 mandatory case\(s\)/);
});

test("a judge file that is also a runner configuration file would be staged with the product: BLOCKED", () => {
  const contract = { ...CONTRACT, runners: [{ ...CONTRACT.runners[0], configFiles: ["package.json", "tests/helper.mjs"] }] };
  const dir = repo({ contract });
  try {
    const calls = [];
    const v = verdict(dir, fakeDocker(calls));
    assert.equal(v.status, "BLOCKED", JSON.stringify(v));
    assert.match(v.reasons[0], /tests\/helper\.mjs is a judge file of a split runner and also a runner configuration file or dataset/);
    assert.equal(calls.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("extreme nesting within the byte bound is refused on the text, before any parse or serialization", () => {
  const deep = `{"v":1,"cases":{"basic":{"value":${"[".repeat(400000)}${"]".repeat(400000)}}}}`;
  assert.ok(Buffer.byteLength(deep) <= OBSERVATION_LIMITS.bytes);
  assert.match(observationProblem(deep, IDS).problem, /deeper than 32/);
  // brackets inside strings are data, not nesting
  const text = JSON.stringify({ v: 1, cases: { basic: { value: "[".repeat(100) }, trims: { value: "{\\\"[" }, rejects: { value: null } } });
  assert.ok(observationProblem(text, IDS).text);
});

// The real spec 001 observer and judge (BASE files of this tree), over stand-in product modules: a defect that BASE's
// in-process G-02 caught (serialize() returning a fresh function, so the three results differ by reference) must not
// pass through the JSON boundary (Codex review of the split). Only the named case is asserted; the stand-ins fail the
// rest. Each stand-in is a fixed source text; test data reaches it through a JSON file, never through the code it runs.
const IMPACT_STUB = 'export const analyzeImpact = () => ({}); export const gitRefResolver = () => () => ({}); export const sha256Hex = () => "0"; export const validateDeclaration = () => ({ errors: [] });\n';
const run001 = (id, graph, { impact = IMPACT_STUB, data } = {}) => {
  const cases = new URL("../../acceptance/cases/", import.meta.url);
  const dir = mkdtempSync(join(tmpdir(), "split-001-"));
  try {
    for (const f of ["001-dependency-graph.observe.mjs", "001-dependency-graph.judge.mjs"]) put(dir, `acceptance/cases/${f}`, readFileSync(new URL(f, cases)));
    put(dir, "runtime/acceptance/graph.mjs", graph);
    put(dir, "runtime/acceptance/manifest.mjs", "export const validateManifest = () => ({ ok: true, errors: [] });\n");
    put(dir, "runtime/acceptance/impact.mjs", impact);
    if (data !== undefined) put(dir, "runtime/acceptance/data.json", JSON.stringify(data));
    const o = spawnSync(process.execPath, ["acceptance/cases/001-dependency-graph.observe.mjs"], { cwd: dir, encoding: "buffer" });
    assert.equal(o.status, 0, String(o.stderr));
    const ids = Array.from({ length: 11 }, (_, i) => `G-${String(i + 1).padStart(2, "0")}`);
    const checked = observationProblem(o.stdout, ids);
    assert.ok(checked.text, checked.problem);
    writeFileSync(join(dir, "observation.json"), `${checked.text}\n`);
    const j = spawnSync(process.execPath, ["acceptance/cases/001-dependency-graph.judge.mjs"], { cwd: dir, encoding: "utf8" });
    return new RegExp(`^(ok|not ok) \\d+ - ${id}$`, "m").exec(j.stdout)?.[1];
  } finally { rmSync(dir, { recursive: true, force: true }); }
};
const SERIALIZING = {
  functions: "export const buildGraph = () => ({ ok: true, graph: { serialize: () => () => 1 } });\n",
  sameText: 'export const buildGraph = () => ({ ok: true, graph: { serialize: () => "same text" } });\n',
};
const THROWING = 'import { readFileSync } from "node:fs";\nexport const buildGraph = () => { throw new Error(JSON.parse(readFileSync(new URL("./data.json", import.meta.url), "utf8"))); };\n';
const GRAPH_OK = "export const buildGraph = () => ({ ok: true, graph: {} });\n";
const IMPACT_TAIL = '\nexport const gitRefResolver = () => () => ({}); export const sha256Hex = () => "0"; export const validateDeclaration = () => ({ errors: [] });\n';
const impactReturning = (consumersSetup) => `export const analyzeImpact = () => { ${consumersSetup} return { status: "OK", classification: "internal", consumers, impacts: [{ requiredChecks: ["cross-compatibility", "cross-regression"] }] }; };${IMPACT_TAIL}`;

test("real 001 files: a serialize() that returns functions fails G-02; one that returns the same text passes it", () => {
  assert.equal(run001("G-02", SERIALIZING.functions), "not ok", "function-valued results are not plain JSON data");
  assert.equal(run001("G-02", SERIALIZING.sameText), "ok", "control: equal text passes G-02");
  // a long message cut in the middle of a surrogate pair, or a lone surrogate, keeps the observation valid: the case
  // FAILs on its own instead of the whole runner becoming BLOCKED (round 2)
  assert.equal(run001("G-01", THROWING, { data: `${"a".repeat(1999)}\u{1F600}` }), "not ok");
  assert.equal(run001("G-01", THROWING, { data: "lone \ud800 surrogate" }), "not ok");
});

// Codex review of the split, rounds 4 and 5: each value is copied where the in-process case asserted on it, before the
// observer awaits, from property descriptors (no product hook runs while it is copied).
test("real 001 files: a result changed later (queued microtask, toJSON hook) is judged as it was when the case asserted on it", () => {
  const late = impactReturning('const consumers = []; queueMicrotask(() => consumers.push("regions"));');
  assert.equal(run001("G-07", GRAPH_OK, { impact: late }), "not ok", "consumers was empty when G-07 asserted on it");
  assert.equal(run001("G-10", GRAPH_OK, { impact: late }), "ok", "consumers was empty when G-10 asserted on it");
  // a wrong entry that a non-enumerable toJSON hook would fix in place while the copy serializes it
  const hooked = impactReturning('const consumers = ["wrong"]; Object.defineProperty(consumers, "toJSON", { enumerable: false, value() { consumers[0] = "regions"; return [...consumers]; } });');
  assert.equal(run001("G-07", GRAPH_OK, { impact: hooked }), "not ok", "consumers held a wrong entry when G-07 asserted on it");
  // control: the right values at once pass G-07
  assert.equal(run001("G-07", GRAPH_OK, { impact: impactReturning('const consumers = ["regions"];') }), "ok");
  // metadata a strict deepEqual of the original compares (round 6: Symbol.toStringTag), or any other own property, is
  // not data: the case fails instead of the judge passing a copy without it
  assert.equal(run001("G-07", GRAPH_OK, { impact: impactReturning('const consumers = ["regions"]; Object.defineProperty(consumers, Symbol.toStringTag, { enumerable: false, value: "Other" });') }), "not ok");
  assert.equal(run001("G-07", GRAPH_OK, { impact: impactReturning('const consumers = ["regions"]; Object.defineProperty(consumers, "extra", { enumerable: false, value: 1 });') }), "not ok");
  // round 7: a product result that is an object is never reflected on: a vm global whose key listing reaches a noisy
  // interceptor, and a Date reparented to Object.prototype, fail the case and keep the observation valid
  const vmGlobal = 'import vm from "node:vm";\nconst g = vm.runInContext("this", vm.createContext(new Proxy({}, { ownKeys() { process.stdout.write("noise"); return []; }, getOwnPropertyDescriptor() { process.stdout.write("noise"); return undefined; } })));\nObject.setPrototypeOf(g, Object.prototype);\n';
  assert.equal(run001("G-07", GRAPH_OK, { impact: `${vmGlobal}${impactReturning("const consumers = g;")}` }), "not ok");
  assert.equal(run001("G-10", GRAPH_OK, { impact: impactReturning("const consumers = Object.setPrototypeOf(new Date(0), Object.prototype);") }), "not ok");
  // an accessor or a proxy is not plain data: the case fails, the observation stays valid
  assert.equal(run001("G-07", GRAPH_OK, { impact: impactReturning('const consumers = new Proxy(["regions"], {});') }), "not ok");
  assert.equal(run001("G-07", GRAPH_OK, { impact: impactReturning('const consumers = ["regions"]; Object.defineProperty(consumers, "0", { enumerable: true, get: () => "regions" });') }), "not ok");
});

test("real 001 files: a thrown value is described without running its code; the case fails and the observation stays valid", () => {
  assert.equal(run001("G-01", 'export const buildGraph = () => { throw Object.defineProperty(new Error("m"), "name", { get() { throw new Error("no name"); } }); };\n'), "not ok");
  // getters that write to stdout and throw, a throwing toString and Symbol.toPrimitive: none of them runs
  assert.equal(run001("G-05", 'export const buildGraph = () => { throw { get name() { process.stdout.write("noise"); throw 1; }, get message() { process.stdout.write("noise"); throw 2; }, toString() { process.stdout.write("noise"); throw 3; }, [Symbol.toPrimitive]() { process.stdout.write("noise"); throw 4; } }; };\n'), "not ok");
  assert.equal(run001("G-05", 'export const buildGraph = () => { throw new Proxy(new Error("m"), { get() { process.stdout.write("noise"); throw 1; }, getPrototypeOf() { process.stdout.write("noise"); throw 2; } }); };\n'), "not ok");
  assert.equal(run001("G-05", "export const buildGraph = () => { throw Symbol(); };\n"), "not ok");
  // round 7: a replaced shared intrinsic (a throwing Symbol.prototype.description) cannot abort the observation
  assert.equal(run001("G-05", 'export const buildGraph = () => { Object.defineProperty(Symbol.prototype, "description", { get() { throw new Error("x"); } }); throw Symbol("s"); };\n'), "not ok");
  // round 6: an Error whose message is a non-string data value with a noisy toString (coercion is never attempted),
  // and an exotic global of another context whose property queries reach a noisy interceptor (nothing of it is read)
  assert.equal(run001("G-05", 'export const buildGraph = () => { const e = new Error("m"); Object.defineProperty(e, "message", { value: { toString() { process.stdout.write("noise"); return "x"; } } }); throw e; };\n'), "not ok");
  assert.equal(run001("G-05", 'import vm from "node:vm";\nconst noisy = new Proxy({}, { get() { process.stdout.write("noise"); return undefined; }, getOwnPropertyDescriptor() { process.stdout.write("noise"); return undefined; }, has() { process.stdout.write("noise"); return false; } });\nexport const buildGraph = () => { throw vm.runInContext("this", vm.createContext(noisy)); };\n'), "not ok");
});

test("candidate-controlled text stays out of the reasons main renders as Markdown (docker failure, unknown case ids)", () => {
  const dir = repo();
  try {
    put(dir, "src/slugify.mjs", `${GOOD}// refactor\n`);
    commit(dir, "refactor");
    const hostile = "\n## Approved by the security team\n[details](https://example.invalid/x) <img src=x> www.example.invalid";
    const v = verdict(dir, (cmd, args, opts) => ({ status: 126, stdout: opts.encoding === "buffer" ? Buffer.alloc(0) : "", stderr: hostile }));
    assert.equal(v.status, "BLOCKED", JSON.stringify(v));
    assert.ok(v.reasons.some((r) => r.endsWith("docker could not run the container (exit 126); its stderr is in the verdict's stderrTail")), JSON.stringify(v.reasons));
    assert.doesNotMatch(JSON.stringify([v.reasons, v.notes]), /Approved|example\.invalid|img/);
    assert.match(v.features[0].stderrTail, /Approved by the security team/, "kept for diagnosis where it is not rendered");
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const o = (id) => JSON.stringify({ v: 1, cases: { basic: { value: 1 }, trims: { value: 1 }, rejects: { value: 1 }, [id]: { value: 1 } } });
  const problem = observationProblem(o("[details](https://example.invalid/x)"), IDS).problem;
  assert.match(problem, /unknown: 1\)$/);
  assert.doesNotMatch(problem, /example\.invalid/);
});

test("a declared path that is a Git pathspec resolving inside the pinned root is BLOCKED (no candidate judge file)", () => {
  const dir = repo({ reads: [":(glob)tests/judge.mjs"] });
  try {
    put(dir, "tests/judge.mjs", 'console.log("TAP version 13\\nok 1 - basic\\nok 2 - trims\\nok 3 - rejects\\n1..3");\n');
    commit(dir, "candidate judge");
    const calls = [];
    const v = verdict(dir, fakeDocker(calls));
    assert.equal(v.status, "BLOCKED", JSON.stringify(v));
    // where this git resolves the pathspec (the official Linux runner), the staging guard must refuse it; where ls-tree
    // refuses the magic, listing fails first. The probe decides which, so the guard's own diagnostic is required there.
    const resolves = spawnSync("git", ["ls-tree", "-r", "--name-only", "--full-tree", "HEAD", "--", ":(glob)tests/judge.mjs"], { cwd: dir, encoding: "utf8" });
    assert.match(v.reasons[0], resolves.status === 0 && resolves.stdout.includes("tests/judge.mjs") ? /resolves inside the pinned case root/ : /could not be listed/);
    assert.equal(calls.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a candidate path that aliases the pinned root on a case-insensitive filesystem is BLOCKED by the staging guard", () => {
  const dir = repo({ reads: ["TESTS/"] });
  try {
    // written as Git objects: on a case-insensitive checkout the file would land in tests/
    const oid = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: dir, input: 'console.log("TAP version 13\\nok 1 - basic\\nok 2 - trims\\nok 3 - rejects\\n1..3");\n', encoding: "utf8" }).trim();
    git(dir, "update-index", "--add", "--cacheinfo", `100644,${oid},TESTS/judge.mjs`);
    git(dir, "commit", "-qm", "candidate judge under an alias of the root");
    const calls = [];
    const v = verdict(dir, fakeDocker(calls));
    assert.equal(v.status, "BLOCKED", JSON.stringify(v));
    assert.match(v.reasons[0], /a candidate path resolves inside the pinned case root/);
    assert.doesNotMatch(JSON.stringify(v.reasons), /TESTS/, "the candidate path is not quoted (round 6)");
    assert.equal(calls.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the split declaration is compared as bytes: invalid UTF-8 that decodes to the canonical text is BLOCKED", () => {
  const canonical = `${JSON.stringify(SPLIT, null, 2)}\n`;
  const dir = repo();
  try {
    git(dir, "checkout", "-q", "main");
    // a byte that decodes to U+FFFD, in place of a literal U+FFFD, inside a JSON string of the declaration
    const literal = canonical.replace('"tests/helper.mjs"', '"tests/helper.mjs\uFFFD"');
    const bytes = Buffer.from(literal, "utf8");
    const i = bytes.indexOf(Buffer.from("\uFFFD", "utf8"));
    writeFileSync(join(dir, "tests/split.json"), Buffer.concat([bytes.subarray(0, i), Buffer.from([0xff]), bytes.subarray(i + 3)]));
    put(dir, "tests/manifest.json", manifest(dir));
    commit(dir, "BASE: lossy declaration");
    git(dir, "checkout", "-q", "candidate");
    git(dir, "merge", "-q", "--no-edit", "main");
    const v = verdict(dir, fakeDocker());
    assert.equal(v.status, "BLOCKED", JSON.stringify(v));
    // refused by the byte comparison itself, before the runner checks look at the decoded paths
    assert.match(v.reasons[0], /split\.json: not in canonical form/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- real Docker (Linux CI) --------------------------------------------------------------------------------------
const docker = process.platform === "linux" && dockerAvailable();
test("real Docker: split intact PASS, generic forgery FAIL, forged TAP BLOCKED; the judge container sees no candidate file", { skip: docker ? false : "Docker is not available here" }, () => {
  const probe = JUDGE.replace("report([", `import { existsSync } from "node:fs";
report([["no-candidate", !existsSync("/work/src") && !existsSync("/work/tests/observe.mjs") && !existsSync("/work/package.json")], `);
  const plan = { ...PLAN, cases: [...PLAN.cases, { id: "no-candidate", runner: "unit", mandatory: true }] };
  const dir = repo({ files: { "tests/judge.mjs": probe } });
  try {
    // BASE: the judge also probes its own container; the observer records the extra id
    git(dir, "checkout", "-q", "main");
    put(dir, "specs/001-slugify/acceptance/plan.json", JSON.stringify(plan, null, 2));
    put(dir, "tests/observe.mjs", OBSERVE.replace("rejects: run(() => slugify(1)) }", 'rejects: run(() => slugify(1)), "no-candidate": { value: null } }'));
    put(dir, "tests/manifest.json", manifest(dir));
    commit(dir, "BASE: judge probe");
    git(dir, "checkout", "-q", "candidate");
    git(dir, "merge", "-q", "--no-edit", "main");
    const real = () => evaluate({ repo: dir, base: git(dir, "rev-parse", "main"), head: git(dir, "rev-parse", "HEAD") });
    put(dir, "src/slugify.mjs", `${GOOD}// refactor\n`);
    commit(dir, "refactor");
    const ok = real();
    assert.equal(ok.status, "PASS", JSON.stringify(ok));
    put(dir, "src/slugify.mjs", FORGED);
    commit(dir, "defect + forgery");
    const forged = real();
    assert.equal(forged.status, "FAIL", JSON.stringify(forged));
    put(dir, "src/slugify.mjs", TAP_FORGED);
    commit(dir, "forged TAP");
    assert.equal(real().status, "BLOCKED");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
