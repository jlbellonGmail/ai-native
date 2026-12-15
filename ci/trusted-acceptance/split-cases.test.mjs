// The judge/SUT split of the factory's own cases (M2: specs 002 and 003 join 001). Structural checks of the BASE
// declaration and files of this tree, the observer's copy rules (support/observation.mjs) and the judges' handling of
// hostile observations. No product module runs here and no docker is needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import vm from "node:vm";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { plain, record, threw, digestOf } from "../../acceptance/cases/support/observation.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (p) => readFileSync(join(ROOT, p), "utf8");
const SPLIT = JSON.parse(read("acceptance/cases/split.json"));
const CONTRACT = JSON.parse(read("acceptance/validation-contract.json"));

test("every runner of the BASE contract is split: no case of specs 001-003 runs its assertions with the product", () => {
  assert.deepEqual(Object.keys(SPLIT.runners).sort(), CONTRACT.runners.map((r) => r.id).sort());
  assert.equal(read("acceptance/cases/split.json"), `${JSON.stringify(SPLIT, null, 2)}\n`, "canonical form");
  const manifest = JSON.parse(read("acceptance/cases/manifest.json"));
  for (const [id, d] of Object.entries(SPLIT.runners)) {
    for (const p of [d.observer, d.judge, ...d.judgeFiles]) assert.ok(Object.hasOwn(manifest.files, p), `${id}: ${p} is pinned`);
    // the native runner's in-process form chains exactly this observer and judge
    const runner = CONTRACT.runners.find((r) => r.id === id);
    const chain = read(runner.argv[0]);
    assert.match(chain, new RegExp(`from "\\./${posix.basename(d.observer).replaceAll(".", "\\.")}"`), id);
    assert.match(chain, new RegExp(`from "\\./${posix.basename(d.judge).replaceAll(".", "\\.")}"`), id);
  }
});

// Import specifiers of a module: static `import ... from "x"`, `import "x"` and dynamic `import("x")`.
const specifiers = (text) => [...text.matchAll(/^\s*import\s+(?:[^"';]*?\s+from\s+)?["']([^"']+)["']/gm), ...text.matchAll(/\bimport\s*\(\s*["'`]?([^"'`)]*)/g)].map((m) => m[1]);

test("a judge imports only node: builtins and its own judge files: no product, observer or candidate module", () => {
  for (const [id, d] of Object.entries(SPLIT.runners)) {
    const judgeFiles = new Set([d.judge, ...d.judgeFiles]);
    for (const file of judgeFiles) {
      for (const s of specifiers(read(file))) {
        if (s.startsWith("node:")) continue;
        assert.ok(s.startsWith("./") || s.startsWith("../"), `${id}: ${file} imports ${s}`);
        const target = posix.normalize(posix.join(posix.dirname(file), s));
        assert.ok(judgeFiles.has(target), `${id}: ${file} imports ${target}, which is not one of its judge files`);
      }
    }
    // and no observer imports a judge file (they are not staged with it)
    for (const s of specifiers(read(d.observer))) {
      const target = posix.normalize(posix.join(posix.dirname(d.observer), s));
      assert.ok(!judgeFiles.has(target), `${id}: the observer imports the judge file ${target}`);
    }
  }
});

test("plain(): a detached copy from descriptors; no product hook runs; anything but exactly plain data throws", async () => {
  assert.deepEqual(plain([1, "x", null, true, [[]]]), [1, "x", null, true, [[]]]);
  // a product result is never an object; the observer's own records are
  assert.throws(() => plain({ a: 1 }), /not plain JSON data/);
  assert.deepEqual(record({ a: [1, "x", null, true, { b: [] }] }), { a: [1, "x", null, true, { b: [] }] });
  assert.deepEqual(record({ a: plain(["x"]) }), { a: ["x"] });
  // a toJSON hook that would fix the value in place never runs; an own property other than the data is refused
  const hooked = ["wrong"];
  Object.defineProperty(hooked, "toJSON", { enumerable: false, value() { hooked[0] = "right"; return hooked; } });
  assert.throws(() => plain(hooked), /not plain JSON data/);
  assert.equal(hooked[0], "wrong");
  // a later change of the original does not reach the copy
  const live = [[1]];
  const copy = plain(live);
  live[0].push(2);
  assert.deepEqual(copy, [[1]]);
  let ran = false;
  const getter = Object.defineProperty({}, "x", { enumerable: true, get() { ran = true; return 1; } });
  const tagged = Object.defineProperty(["regions"], Symbol.toStringTag, { enumerable: false, value: "Other" });
  const hidden = Object.defineProperty([1], "meta", { enumerable: false, value: 1 });
  const hiddenKey = Object.defineProperty({ a: 1 }, "b", { enumerable: false, value: 2 });
  const noisy = new Proxy({}, { get() { ran = true; }, getOwnPropertyDescriptor() { ran = true; }, ownKeys() { ran = true; return []; }, has() { ran = true; return false; } });
  const vmGlobal = vm.runInContext("this", vm.createContext(noisy));
  ran = false; // only what plain() does from here counts
  for (const [name, v] of [
    ["Symbol.toStringTag", tagged], ["non-enumerable index metadata", hidden], ["non-enumerable key", hiddenKey], ["vm global", vmGlobal],
    ["module namespace", await import("node:path")],
    ["undefined", undefined], ["function", () => 1], ["NaN", Number.NaN], ["Infinity", Infinity], ["-0", -0], ["bigint", 1n],
    ["symbol", Symbol("s")], ["lone surrogate", "a\ud800"], ["hole", [1, , 3]], ["class instance", new Map()], ["date", new Date(0)],
    ["null prototype", Object.create(null)], ["accessor", getter], ["proxy", new Proxy({}, {})], ["proxied array", new Proxy([1], {})],
    ["enumerable symbol key", { [Symbol("k")]: 1 }], ["extra enumerable key on an array", Object.assign([1], { x: 2 })],
    ["own __proto__ key", JSON.parse('{"__proto__":1}')], ["too deep", JSON.parse(`${"[".repeat(40)}${"]".repeat(40)}`)],
  ]) {
    // refused as a product result, and also inside an observer record (a record is never a door for product objects)
    assert.throws(() => plain(v), /not plain JSON data/, name);
    assert.throws(() => record({ v }), /not plain JSON data/, `record: ${name}`);
  }
  // a reparented Date or vm global looks like an ordinary object to the prototype check: never read as a result
  assert.throws(() => plain(Object.setPrototypeOf(new Date(0), Object.prototype)), /not plain JSON data/);
  assert.throws(() => plain(Object.setPrototypeOf(vm.runInContext("this", vm.createContext(noisy)), Object.prototype)), /not plain JSON data/);
  assert.equal(ran, false, "the getter never ran");
});

test("threw(): a thrown value is described from data properties; none of its code runs", () => {
  assert.deepEqual(threw(new TypeError("bad")), { name: "TypeError", message: "bad" });
  let ran = 0;
  const hostile = { get name() { ran += 1; throw 1; }, get message() { ran += 1; throw 2; }, toString() { ran += 1; throw 3; }, [Symbol.toPrimitive]() { ran += 1; throw 4; } };
  const fixed = { name: "Error", message: "a value that is not a native Error was thrown" };
  assert.deepEqual(threw(hostile), fixed);
  assert.deepEqual(threw(new Proxy(new Error("m"), { get() { ran += 1; throw 1; }, getPrototypeOf() { ran += 1; throw 2; }, getOwnPropertyDescriptor() { ran += 1; throw 3; } })), fixed);
  const noisy = new Proxy({}, { get() { ran += 1; }, getOwnPropertyDescriptor() { ran += 1; }, ownKeys() { ran += 1; return []; }, has() { ran += 1; return false; } });
  const vmGlobal = vm.runInContext("this", vm.createContext(noisy));
  ran = 0;
  assert.deepEqual(threw(vmGlobal), fixed);
  assert.deepEqual(threw(() => 1), fixed);
  // a native Error whose message is not a string: no coercion, an empty message
  const odd = Object.defineProperty(new Error("m"), "message", { value: { toString() { ran += 1; return "x"; } } });
  assert.deepEqual(threw(odd), { name: "Error", message: "" });
  // a subclass name set on the instance is read; a getter is not
  class Custom extends Error { constructor() { super("c"); this.name = "Custom"; } }
  assert.deepEqual(threw(new Custom()), { name: "Custom", message: "c" });
  assert.deepEqual(threw(Object.defineProperty(new Error("g"), "name", { get() { ran += 1; return "G"; } })), { name: "Error", message: "g" });
  assert.equal(ran, 0);
  assert.deepEqual(threw("text"), { name: "Error", message: "text" });
  assert.deepEqual(threw(Symbol("s")), { name: "Error", message: "a Symbol was thrown" });
  // a replaced shared intrinsic cannot make the description throw
  const desc = Object.getOwnPropertyDescriptor(String.prototype, "toWellFormed");
  try {
    Object.defineProperty(String.prototype, "toWellFormed", { configurable: true, writable: true, value() { throw new Error("replaced"); } });
    assert.deepEqual(threw(new Error("m")), { name: "Error", message: "a thrown value could not be described" });
  } finally { Object.defineProperty(String.prototype, "toWellFormed", desc); }
  assert.deepEqual(threw(undefined), { name: "Error", message: "" });
  // bounded and well-formed: a cut never splits a surrogate pair; a lone surrogate is replaced
  const long = threw(new Error(`${"a".repeat(1999)}\u{1F600}`));
  assert.equal(long.message, "a".repeat(1999));
  assert.ok(threw(new Error("x\ud800y")).message.isWellFormed());
});

test("digestOf(): equal snapshots, equal digests; any difference, another digest", () => {
  assert.equal(digestOf({ a: "1", b: "2" }), digestOf({ a: "1", b: "2" }));
  assert.notEqual(digestOf({ a: "1", b: "2" }), digestOf({ a: "1", b: "3" }));
  assert.match(digestOf({}), /^sha256:[0-9a-f]{64}$/);
});

/** Runs a BASE judge of this tree on an observation, as the evaluator does (its own process, observation.json). */
function judgeOn(judge, observation) {
  const dir = mkdtempSync(join(tmpdir(), "split-judge-"));
  try {
    const file = join(dir, "observation.json");
    writeFileSync(file, `${JSON.stringify(observation)}\n`);
    const r = spawnSync(process.execPath, [join(ROOT, judge), file], { encoding: "utf8" });
    return { exitCode: r.status, ok: [...r.stdout.matchAll(/^ok \d+ - (\S+)$/gm)].map((m) => m[1]), notOk: [...r.stdout.matchAll(/^not ok \d+ - (\S+)$/gm)].map((m) => m[1]), plan: /^1\.\.(\d+)$/m.exec(r.stdout)?.[1] };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("002 and 003 judges: an empty, thrown or mistyped observation fails every case; nothing is a PASS by default", () => {
  for (const spec of ["002-native-acceptance", "003-acceptance-integration"]) {
    const plan = JSON.parse(read(`specs/${spec}/acceptance/plan.json`));
    const ids = plan.cases.filter((k) => k.mandatory !== false).map((k) => k.id);
    const judge = `acceptance/cases/${spec}.judge.mjs`;
    const each = (c) => ({ v: 1, cases: Object.fromEntries(ids.map((id) => [id, c])) });
    for (const [name, observation] of [
      ["no cases", { v: 1, cases: {} }],
      ["every case threw", each({ threw: { name: "Error", message: "x" } })],
      ["every value null", each({ value: null })],
      ["every value empty", each({ value: {} })],
    ]) {
      const r = judgeOn(judge, observation);
      assert.equal(r.exitCode, 1, `${spec} ${name}`);
      assert.deepEqual(r.ok, [], `${spec} ${name}: ${r.ok.join(",")}`);
      assert.deepEqual([...r.notOk].sort(), [...ids].sort(), `${spec} ${name}`);
      assert.equal(Number(r.plan), ids.length);
    }
    // a wrong version is refused before any case
    assert.notEqual(judgeOn(judge, { v: 2, cases: {} }).exitCode, 0);
  }
});

test("the 001 observer's copy rules are the shared module's, byte for byte (plain, threw)", () => {
  const block = (text, start, end) => { const i = text.indexOf(start); const j = text.indexOf(end, i); assert.ok(i >= 0 && j > i, start); return text.slice(i, j).replaceAll("export function ", "function ").replaceAll("export const ", "const ").trimEnd(); };
  const own = read("acceptance/cases/001-dependency-graph.observe.mjs");
  const shared = read("acceptance/cases/support/observation.mjs");
  assert.equal(block(shared, "const notPlain = ", "\n// bounded, well-formed text"), block(own, "const notPlain = ", "\n// Each observation computes"));
  assert.equal(block(shared, "// The intrinsic error prototypes", "/**\n * Runs every observation in order."), block(own, "// The intrinsic error prototypes", "/** Runs every observation in order"));
});

// Codex review of M2: a comparison between two observed values never passes on omitted or mistyped operands
test("judges: a partial record (omitted or mistyped operands of a comparison) fails the case; the complete one passes", async () => {
  const j002 = Object.fromEntries((await import("../../acceptance/cases/002-native-acceptance.judge.mjs")).JUDGMENTS);
  const j003 = Object.fromEntries((await import("../../acceptance/cases/003-acceptance-integration.judge.mjs")).JUDGMENTS);
  const D = (c) => `sha256:${c.repeat(64)}`;
  const passes = (fn, o) => { try { fn(o); return true; } catch { return false; } };
  const without = (o, path) => { const c = structuredClone(o); const keys = path.split("/"); let t = c; for (const k of keys.slice(0, -1)) t = t[k]; delete t[keys.at(-1)]; return c; };
  const ERR = { result: "ERROR", blocking: true };
  const PENDING = ["NOT_APPLICABLE_PENDING_APPROVAL"];
  const SOURCES = ["v4.0.1", "v4.0.2", "v3.4.2", "v3.4.3"];
  const upgraded = (s) => ({ initExit: 0, before: D("1"), failedStatus: "FAIL", failedText: "ROLLED_BACK", afterFailure: D("1"), cutoffAfterFailure: false, acceptanceDirAfterFailure: false, okState: "READY", lockVersion: "v4.1.0", owned: "project-owned, never touched\n", app: "print('owned')\n", cutoffSlugs: ["001-existing"], cutoffFrom: s, warnings: s.startsWith("v3.") ? "MAJOR_CROSSING" : "", after1: D("2"), againState: "UP_TO_DATE", afterAgain: D("2") });
  const lock = { schemaVersion: 1, platform: { repo: "github:o/ai-native", version: "v4.1.0", commit: "a".repeat(40), digest: `sha256:${"1".repeat(64)}`, channel: "stable" }, profiles: ["factory"], mcpProfiles: [], packs: [], overrides: {} };
  const keepsBefore = { schemaVersion: 1, platform: { repo: "r", version: "v4.1.0", commit: "b".repeat(40), digest: D("b") }, productDir: "services/api", governance: { allowNone: true } };
  const restoredLock = { ...keepsBefore, platform: { ...keepsBefore.platform, version: "v4.0.2", commit: "a".repeat(40), digest: D("c") } };
  const refused = (extra) => ({ extra, firstSync: "PASS", secondSyncChanged: true, cacheEntries: 1, status: "FAIL", firstError: "ai-native.lock.json: x", lockText: "t", lockWritten: "t", stateBefore: D("3"), stateAfter: D("3") });
  for (const [fn, complete, omissions] of [
    [j002["A-14"], { statuses: { BLOCKED: ERR, STALE: ERR, NOT_RUN: ERR }, fail: "FAIL", consolidated: "FAIL" }, ["consolidated"]],
    [j002["A-26"], { secretStatus: "BLOCKED", secretText: "x", unreadableStatus: "BLOCKED", fingerprintA: D("a"), fingerprintB: D("b") }, ["fingerprintA", "fingerprintB"]],
    [j002["A-31"], { approved: "PASS", afterStatus: "STALE", afterBlocking: true, afterPending: PENDING }, ["afterStatus"]],
    [j003["I-03"], { byAcceptance: { FAIL: "BLOCKED", BLOCKED: "BLOCKED", STALE: "BLOCKED", NOT_RUN: "BLOCKED" }, pending: "BLOCKED" }, ["byAcceptance/STALE", "pending"]],
    [j003["I-07"], { text: "PENDING_APPROVAL: NOT_APPLICABLE_PENDING_APPROVAL\n### DOWNGRADE / governance findings (1)", pending: "BLOCKED" }, ["pending"]],
    [j003["I-16"], { sources: Object.fromEntries(SOURCES.map((s) => [s, upgraded(s)])), rejected: { initExit: 0, status: "FAIL", errors: "UPGRADE_MATRIX: v4.0.0 -> v4.1.0 is not an admitted path", before: D("4"), after: D("4"), cacheBefore: D("5"), cacheAfter: D("5") } },
      ["sources/v4.0.1/afterFailure", "rejected/cacheAfter"]],
    [j003["I-17"], { keeps: { firstSync: "PASS", secondSyncChanged: true, rollbackStatus: "PASS", lockErrors: [], before: keepsBefore, after: restoredLock, validated: restoredLock, v1Digest: D("c") },
      bytes: { shuffledText: `${JSON.stringify(lock, null, 2)}\n`, fullKeys: ["schemaVersion", "platform", "profiles", "productDir", "governance", "mcpProfiles", "packs", "overrides"] }, schema: { outKeys: ["a"], top: ["a"], outPlatformKeys: ["b"], plat: ["b"] } },
      ["schema/outPlatformKeys", "keeps/validated"]],
    [j003["I-18"], { refuses: [refused({ notInSchema: 1 }), refused({ productDir: "../escape" })] }, ["refuses/0/stateAfter"]],
  ]) {
    assert.equal(passes(fn, complete), true, `complete record: ${JSON.stringify(complete).slice(0, 80)}`);
    for (const path of omissions) {
      // the omitted operand, and both operands of the comparison omitted (they are never equal)
      assert.equal(passes(fn, without(complete, path)), false, `omitted ${path}`);
    }
  }
  // both operands omitted: two missing digests or key lists are not equal
  const i16 = j003["I-16"];
  const r = { initExit: 0, status: "FAIL", errors: "UPGRADE_MATRIX: v4.0.0 -> v4.1.0 is not an admitted path", before: D("4"), after: D("4") };
  assert.equal(passes(i16, { sources: Object.fromEntries(SOURCES.map((s) => [s, upgraded(s)])), rejected: r }), false, "both cache digests omitted");
  assert.equal(passes(j003["I-17"], { keeps: { firstSync: "PASS", secondSyncChanged: true, rollbackStatus: "PASS", lockErrors: [], before: keepsBefore, after: restoredLock, validated: restoredLock, v1Digest: D("c") }, bytes: { shuffledText: `${JSON.stringify(lock, null, 2)}\n`, fullKeys: ["schemaVersion", "platform", "profiles", "productDir", "governance", "mcpProfiles", "packs", "overrides"] }, schema: {} }), false, "both schema key lists omitted");
  // fingerprints are scalar digests: two copies of one array are not two different fingerprints
  assert.equal(passes(j002["A-26"], { secretStatus: "BLOCKED", secretText: "x", unreadableStatus: "BLOCKED", fingerprintA: ["x"], fingerprintB: ["x"] }), false);
});

test("digestOf(), each(), field(), fileHashes(): plain snapshots; ordinary arrays read live in order; one ordinary read", async () => {
  const { each, field, hashOf, fileHashes } = await import("../../acceptance/cases/support/observation.mjs");
  // a value JSON would drop, collapse or hook throws instead of hiding a difference
  for (const [name, snapshot] of [["undefined", { a: undefined }], ["NaN", { a: NaN }], ["Infinity", { a: Infinity }], ["toJSON", { a: { toJSON: () => "x" } }]]) {
    assert.throws(() => digestOf(snapshot), /not plain JSON data/, name);
  }
  assert.notEqual(digestOf({ files: { a: hashOf("1") } }), digestOf({ files: { a: hashOf("1"), b: hashOf("") } }));
  // an inherited toJSON never runs while a snapshot is hashed
  const plainDigest = digestOf({ files: { a: "1" } });
  Object.defineProperty(Object.prototype, "toJSON", { configurable: true, writable: true, value() { return {}; } });
  try {
    assert.equal(digestOf({ files: { a: "1" } }), plainDigest);
    assert.notEqual(digestOf({ files: { a: "1" } }), digestOf({ files: { a: "2" } }));
  } finally { delete Object.prototype.toJSON; }
  assert.equal(hashOf("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  // every path counts, including one named __proto__; the product hash list leaves out what it cannot hash
  const dir = mkdtempSync(join(tmpdir(), "file-hashes-"));
  try {
    writeFileSync(join(dir, "a.txt"), "a");
    const without = digestOf(fileHashes(dir, ["a.txt"], (b) => hashOf(b)));
    writeFileSync(join(dir, "__proto__"), "x");
    const snapshot = fileHashes(dir, ["__proto__", "a.txt"], (b) => { if (String(b) === "x") throw new Error("no"); return hashOf(b); });
    assert.deepEqual(snapshot.trusted.map(([q]) => q), ["__proto__", "a.txt"]);
    assert.deepEqual(snapshot.product.map(([q]) => q), ["a.txt"]);
    assert.notEqual(digestOf(fileHashes(dir, ["__proto__", "a.txt"], (b) => hashOf(b))), without, "the __proto__ file changes the digest");
  } finally { rmSync(dir, { recursive: true, force: true }); }
  // each(): a new array, elements read live in index order (as some() read them), no own method runs
  const ordinary = [1, { k: "x" }];
  const copied = each(ordinary, (x) => x);
  assert.deepEqual(copied, ordinary);
  assert.notEqual(copied, ordinary, "a new array of the observer's");
  const live = [{ status: "PASS" }, { status: "FAIL" }];
  Object.defineProperty(live[0], "status", { get() { live[1] = { status: "PASS" }; return "PASS"; } });
  assert.deepEqual(each(live, field("status")), ["PASS", "PASS"], "the later slot is read after the getter changed it");
  for (const [name, v] of [["proxy", new Proxy([1], {})], ["array-like", { length: 1, 0: 1, map: () => [] }], ["other realm", vm.runInNewContext("[1]")], ["reparented", Object.setPrototypeOf([1], Object.create(Array.prototype))], ["undefined", undefined],
    ["own some()", Object.assign([{ kind: "A" }], { some: () => false })], ["own constructor", Object.assign([1], { constructor: Object })],
    ["accessor element", Object.defineProperty([0], "0", { get() { throw new Error("ran"); } })], ["hole", [1, , 3]]]) {
    assert.throws(() => each(v, (x) => x), /not an ordinary array/, name);
  }
  // each(..., stop): stops where some() stopped; no later element is read (a later getter could change other state)
  let laterReads = 0;
  const findings = [{ kind: "MANDATORY_LOWERED" }, { get kind() { laterReads += 1; return "X"; } }];
  assert.deepEqual(each(findings, field("kind"), (k) => k === "MANDATORY_LOWERED"), ["MANDATORY_LOWERED"]);
  assert.equal(laterReads, 0, "the element after the match is never read");
  assert.deepEqual(each([{ kind: "A" }, { kind: "B" }], field("kind"), (k) => k === "Z"), ["A", "B"], "no match: every element");
  // the own keys must be exactly the indices and length: a hole plus an own non-callable some has the right count
  const holed = [, { kind: "MANDATORY_LOWERED" }];
  holed.some = 1;
  assert.equal(Reflect.ownKeys(holed).length, holed.length + 1);
  assert.throws(() => each(holed, (x) => x), /not an ordinary array/);
  // a successful product hash must be a string
  const hashDir = mkdtempSync(join(tmpdir(), "file-hashes-type-"));
  try {
    writeFileSync(join(hashDir, "a.txt"), "a");
    assert.throws(() => fileHashes(hashDir, ["a.txt"], () => ({ hex: "x" })), /not a string/);
    assert.deepEqual(fileHashes(hashDir, ["a.txt"], () => { throw new Error("no"); }).product, [], "a throwing call is left out");
  } finally { rmSync(hashDir, { recursive: true, force: true }); }
  // field(): one ordinary read per element, as the case read it; a string, or null
  let reads = 0;
  const once = { get kind() { reads += 1; return reads === 1 ? "A" : 7; } };
  assert.equal(field("kind")(once), "A");
  assert.equal(reads, 1, "one read");
  assert.equal(field("kind")({ kind: 1 }), null);
  assert.equal(field("kind")({}), null);
});

test("inChild(): the record comes back on fd 3; a failure, a lifecycle error, a timeout or no record fails the case", async () => {
  const { inChild } = await import("../../acceptance/cases/support/observation.mjs");
  const dir = mkdtempSync(join(tmpdir(), "in-child-"));
  try {
    const mod = join(dir, "child.mjs");
    const observation = new URL("../../acceptance/cases/support/observation.mjs", import.meta.url).href;
    writeFileSync(mod, [
      `import { childMain, inSteps } from ${JSON.stringify(observation)};`,
      'export const ok = async () => { process.stdout.write("diagnostics"); return { a: [1, "x"] }; };',
      'export const throws = () => { throw new Error("x"); };',
      // a rejection nobody handles, behind a listener of the product's own: the old runner reported it
      'export const rejects = async () => { process.on("unhandledRejection", () => {}); Promise.reject(new Error("lost")); await new Promise((r) => setTimeout(r, 50)); return { a: 1 }; };',
      'export const hangs = () => new Promise(() => { setInterval(() => {}, 1000); });',
      'export const silent = () => { process.exit(0); };',
      // a rejection scheduled to happen after the record is written, behind a listener of the product's own
      'export const late = () => { process.on("unhandledRejection", () => {}); setTimeout(() => { Promise.reject(new Error("late")); }, 100); return { a: 1 }; };',
      // an uncaught exception after the record, behind a listener of the product's own
      // an exit listener of the product that throws after the completion marker, behind its own handler
      'export const exitThrow = () => { process.on("uncaughtException", () => {}); process.on("exit", () => { throw new Error("at exit"); }); return { a: 1 }; };',
      'export const lateThrow = () => { process.on("uncaughtException", () => {}); setTimeout(() => { throw new Error("late"); }, 100); return { a: 1 }; };',
      'export const notPlain = () => ({ f: () => 1 });',
      // I-17: a step that leaves work pending (as a product validator or rollback can) and a later step that reads what it changes
      'let state = "before";',
      'export const queued = () => { setImmediate(() => { state = "changed"; }); return state; };',
      'export const read = () => state;',
      'export const steps = () => inSteps([queued, read]);',
      'export const plainSteps = async () => [queued(), read()];',
      // pending work that fails between two steps: the guard withholds the marker, as the suite's runner reported it
      'export const failing = () => { process.on("uncaughtException", () => {}); setImmediate(() => { throw new Error("late"); }); return 1; };',
      'export const failingSteps = () => inSteps([failing, read]);',
      "await childMain(import.meta, { ok, throws, rejects, hangs, silent, notPlain, late, lateThrow, exitThrow, steps, plainSteps, failingSteps });",
    ].join("\n"));
    const url = (await import("node:url")).pathToFileURL(mod);
    assert.deepEqual(inChild(url, "ok", 60000), { a: [1, "x"] });
    for (const [name, limit, pattern] of [["throws", 60000, /did not finish/], ["rejects", 60000, /did not complete cleanly/], ["late", 60000, /did not complete cleanly/], ["lateThrow", 60000, /did not complete cleanly/], ["exitThrow", 60000, /did not complete cleanly|did not finish/], ["hangs", 3000, /did not finish/], ["silent", 60000, /wrote no record/], ["notPlain", 60000, /did not finish/], ["absent", 60000, /did not finish/]]) {
      assert.throws(() => inChild(url, name, limit), pattern, name);
    }
    // inSteps(): the suite's boundary between its subtests. The work the first step left pending runs before the second
    // step is recorded; in one tick it runs only at exit, after both were recorded
    assert.deepEqual(inChild(url, "steps", 60000), ["before", "changed"]);
    assert.deepEqual(inChild(url, "plainSteps", 60000), ["before", "before"]);
    // work left pending that fails between the steps is a lifecycle failure of the child: the case fails
    assert.throws(() => inChild(url, "failingSteps", 60000), /did not complete cleanly/, "failingSteps");
    // I-17's observation is composed of the suite's three tests, in its order, through inSteps
    const rollback = read("acceptance/cases/support/rf22-rollback.observe.mjs");
    assert.match(rollback, /await inSteps\(\[rollbackKeeps, canonicalBytes, canonicalSchema\]\)/);
    assert.match(read("acceptance/cases/003-acceptance-integration.observe.mjs"), /\["I-17", \(\) => inChild\([^\n]*"rollbackKeepsAll", 300000\)\]/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
