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
