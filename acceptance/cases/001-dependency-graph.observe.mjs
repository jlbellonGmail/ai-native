// Observer of the acceptance cases of spec 001 (dependency graph). Plan: specs/001-dependency-graph/acceptance/plan.json.
// R-1 judge/SUT split: this file builds each case's inputs, calls the product and records only its raw outputs. It
// holds no expected value and no assertion. The trusted evaluator runs it with the system under test and reads one JSON
// document from its stdout, the observation; the judge (001-dependency-graph.judge.mjs) runs in another container,
// without any candidate file, and decides each case from that data. The in-process runner (cases.mjs) chains the two.
// Each case records { value } (plain JSON data, unchanged by a JSON round trip) or { threw: { name, message } }.
// Nothing else may be written to stdout: a product that prints diagnostics to stdout makes the observation invalid.
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { types } from "node:util";
import { validateManifest } from "../../runtime/acceptance/manifest.mjs";
import { buildGraph } from "../../runtime/acceptance/graph.mjs";
import { analyzeImpact, gitRefResolver, sha256Hex, validateDeclaration } from "../../runtime/acceptance/impact.mjs";

export const CASE_IDS = Object.freeze(["G-01", "G-02", "G-03", "G-04", "G-05", "G-06", "G-07", "G-08", "G-09", "G-10", "G-11"]);

const manifest = () => ({
  schemaVersion: 1,
  modules: [
    { id: "locales", contracts: [{ id: "locales.api", path: "locales/contract.json" }] },
    { id: "regions", contracts: [{ id: "regions.api", path: "regions/contract.json" }] },
    { id: "countries", contracts: [{ id: "countries.api", path: "countries/contract.json" }] },
  ],
  dependencies: [
    { consumer: "regions", provider: "locales", contract: "locales.api" },
    { consumer: "countries", provider: "regions", contract: "regions.api" },
  ],
});

// a real throwaway git repository with two revisions of the provider contract
function withRepo(fn) {
  const dir = mkdtempSync(join(tmpdir(), "acc001-"));
  const git = (...a) => execFileSync("git", a, { cwd: dir, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  try {
    git("init", "-q");
    git("config", "user.email", "t@example.invalid");
    git("config", "user.name", "t");
    mkdirSync(join(dir, "locales"));
    writeFileSync(join(dir, "locales/contract.json"), '{"v":1}');
    git("add", "-A");
    git("commit", "-qm", "c1");
    const c1 = git("rev-parse", "HEAD");
    writeFileSync(join(dir, "locales/contract.json"), '{"v":2}');
    git("commit", "-qam", "c2");
    return fn({ dir, c1, c2: git("rev-parse", "HEAD") });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const ref = (commit, content) => ({ commit, path: "locales/contract.json", sha256: sha256Hex(content) });
const declaration = (c1, c2, over = {}) => ({ providerId: "locales", contractId: "locales.api", previousRef: ref(c1, '{"v":1}'), candidateRef: ref(c2, '{"v":2}'), compatibility: "incompatible", ...over });

const notPlain = () => new TypeError("the product returned a value that is not plain JSON data");
/**
 * A detached copy of a value as plain JSON data, read from property descriptors: no getter, toJSON hook, proxy trap or
 * other product code runs while it is copied, so the copy is what the value held when the case asserted on it (Codex
 * review of the split, rounds 1 and 5 to 7). Accepted: null, booleans, well-formed strings, finite numbers other than
 * -0, and ordinary arrays of this realm (prototype exactly Array.prototype, checked before any key is read) whose own
 * properties are exactly their indices, without holes, plus their length; with `objects`, also ordinary objects of this
 * realm whose own properties are exactly enumerable data properties with string keys. Anything else throws, so the case
 * fails: a function, undefined, a class instance, an accessor, a proxy, an exotic object, any other own property,
 * enumerable or not (a Symbol.toStringTag or other metadata that a strict deepEqual of the original could have compared).
 */
function copy(value, objects, depth = 0) {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") { if (!value.isWellFormed()) throw notPlain(); return value; }
  if (typeof value === "number") { if (!Number.isFinite(value) || Object.is(value, -0)) throw notPlain(); return value; }
  if (typeof value !== "object" || types.isProxy(value) || depth > 28) throw notPlain();
  const array = Array.isArray(value);
  // a product result is a primitive or an array of them: no object of the product is ever reflected on (a non-proxy
  // exotic object, such as a vm global, can still run code when its keys are listed; round 7)
  if (!array && !objects) throw notPlain();
  if (Object.getPrototypeOf(value) !== (array ? Array.prototype : Object.prototype)) throw notPlain();
  const data = (k, enumerable = true) => {
    const d = Object.getOwnPropertyDescriptor(value, k);
    if (!d || !Object.hasOwn(d, "value") || d.enumerable !== enumerable) throw notPlain();
    return d.value;
  };
  const keys = Reflect.ownKeys(value);
  if (array) {
    const length = data("length", false);
    if (keys.length !== length + 1 || keys[length] !== "length" || !keys.slice(0, length).every((k, i) => k === String(i))) throw notPlain();
    return Array.from({ length }, (_, i) => copy(data(String(i)), objects, depth + 1));
  }
  const out = {};
  for (const k of keys) { if (typeof k !== "string" || k === "__proto__") throw notPlain(); out[k] = copy(data(k), objects, depth + 1); }
  return out;
}
/** A product result, copied where the case asserted on it: a primitive or an array of them. */
const plain = (value) => copy(value, false);
/** A record the observer built itself around copied results (the value of one case). */
const record = (value) => copy(value, true);

// Each observation computes exactly the expressions the in-process case asserted on, in the same order, and copies each
// one (plain) at the point the case asserted on it, before any later product call or await: a result the product changes
// afterwards (a later call, a queued microtask) cannot change what the judge sees (Codex review of the split, rounds 3
// and 4). The split verdict equals the in-process one except in fail-closed directions only: every value must be plain
// JSON data (G-02 compares strings), every expression of a case is evaluated even past one the in-process form would have
// stopped at, and an observation over the evaluator's transport limits makes the whole runner BLOCKED (round 5).
const OBSERVATIONS = [
  // AC-1: valid Locales -> Regions -> Countries resolves; identical input, identical output
  ["G-01", () => {
    const r = buildGraph(manifest());
    const ok = plain(r.ok);
    const topologicalOrder = plain(r.graph.topologicalOrder);
    const transitiveConsumers = plain(r.graph.transitiveConsumers("locales"));
    return { ok, topologicalOrder, transitiveConsumers, transitiveProviders: plain(r.graph.transitiveProviders("countries")) };
  }],
  ["G-02", () => {
    const first = plain(buildGraph(manifest()).graph.serialize());
    const m = manifest();
    m.modules.reverse();
    m.dependencies.reverse();
    const reversed = plain(buildGraph(m).graph.serialize());
    return { first, reversed, again: plain(buildGraph(manifest()).graph.serialize()) };
  }],
  ["G-03", () => [null, { schemaVersion: 2, modules: [], dependencies: [] }, { ...manifest(), extra: true }].map((bad) => plain(validateManifest(bad).ok))],
  // AC-2: duplicates, unknown references, cycles and contract mismatches fail closed
  ["G-04", () => {
    const m = manifest();
    m.modules.push({ id: "locales", contracts: [] });
    return { errors: plain(validateManifest(m).errors.join("\n")) };
  }],
  ["G-05", () => {
    const m = manifest();
    m.dependencies.push({ consumer: "locales", provider: "countries", contract: "countries.api" });
    const r = buildGraph(m);
    const ok = plain(r.ok);
    return { ok, errors: plain(r.errors.join("\n")) };
  }],
  ["G-06", () => {
    const m = manifest();
    m.dependencies[0].contract = "nope";
    return { errors: plain(validateManifest(m).errors.join("\n")) };
  }],
  // AC-3: public change declarations resolve impact; undeclared or deceptive ones fail closed
  ["G-07", () => withRepo(({ dir, c1, c2 }) => {
    const { graph } = buildGraph(manifest());
    const r = analyzeImpact({ graph, changedPaths: ["locales/contract.json"], declarations: [declaration(c1, c2)], resolveRef: gitRefResolver(dir) });
    const status = plain(r.status);
    const consumers = plain(r.consumers);
    return { status, consumers, requiredChecks: plain(r.impacts[0].requiredChecks) };
  })],
  ["G-08", () => withRepo(({ dir }) => {
    const { graph } = buildGraph(manifest());
    const r = analyzeImpact({ graph, changedPaths: ["locales/contract.json"], resolveRef: gitRefResolver(dir) });
    const status = plain(r.status);
    return { status, errors: plain(r.errors.join()) };
  })],
  ["G-09", () => withRepo(({ dir, c1, c2 }) => {
    const { graph } = buildGraph(manifest());
    const resolve = gitRefResolver(dir);
    const d = declaration(c1, c2);
    const tampered = plain(validateDeclaration(graph, { ...d, candidateRef: { ...d.candidateRef, sha256: sha256Hex("tampered") } }, resolve).errors.join());
    const mutableRef = plain(validateDeclaration(graph, { ...d, candidateRef: { ...d.candidateRef, commit: "main" } }, resolve).errors.join());
    return { tampered, mutableRef, forgedOwner: plain(validateDeclaration(graph, { ...d, providerId: "forged" }, resolve).errors.join()) };
  })],
  // AC-4: internal-only changes are proven against the declared inventory
  ["G-10", () => {
    const { graph } = buildGraph(manifest());
    const r = analyzeImpact({ graph, changedPaths: ["locales/internal.py", "regions/service.py"], resolveRef: () => ({ ok: true }) });
    const classification = plain(r.classification);
    return { classification, consumers: plain(r.consumers) };
  }],
  ["G-11", () => {
    const { graph } = buildGraph(manifest());
    const r = analyzeImpact({ graph, changedPaths: ["../outside/contract.json"], resolveRef: () => ({ ok: true }) });
    const status = plain(r.status);
    return { status, classification: plain(r.classification) };
  }],
];

// bounded, well-formed text: a cut never leaves half of a surrogate pair, which the evaluator would refuse for the
// whole observation (Codex review of the split, round 2)
const text = (x, n) => { const s = String(x ?? "").toWellFormed().slice(0, n); return /[\uD800-\uDBFF]$/.test(s) ? s.slice(0, -1) : s; };
// The intrinsic error prototypes of this realm: the only objects other than the thrown error itself whose name is read.
const ERROR_PROTOTYPES = new Set([Error, TypeError, RangeError, SyntaxError, ReferenceError, EvalError, URIError, AggregateError].map((c) => c.prototype));
const stringData = (o, k) => { const d = Object.getOwnPropertyDescriptor(o, k); return d && Object.hasOwn(d, "value") && typeof d.value === "string" ? d.value : undefined; };
/**
 * The { name, message } of a thrown value, bounded and well-formed, without running any of its code (Codex review of
 * the split, rounds 4 to 7). Only a native Error (not a proxy) is described: its own string data properties, and the name
 * of an intrinsic error prototype. Any other object or function (an exotic object, a module namespace, a vm global)
 * and a Symbol get a fixed description; nothing of them is read. A string, number, bigint, boolean or undefined is
 * converted. Everything runs inside a fallback, so even a replaced shared intrinsic gives a valid record: a thrown
 * value fails its case only.
 */
function threw(error) {
  try {
    if (error !== null && (typeof error === "object" || typeof error === "function")) {
      if (types.isNativeError(error) && !types.isProxy(error)) {
        const proto = Object.getPrototypeOf(error);
        const name = stringData(error, "name") ?? (ERROR_PROTOTYPES.has(proto) ? stringData(proto, "name") : undefined);
        return { name: text(name, 200) || "Error", message: text(stringData(error, "message"), 2000) };
      }
      return { name: "Error", message: "a value that is not a native Error was thrown" };
    }
    if (typeof error === "symbol") return { name: "Error", message: "a Symbol was thrown" };
    return { name: "Error", message: text(error, 2000) };
  } catch {
    return { name: "Error", message: "a thrown value could not be described" };
  }
}
/** Runs every observation in order: { v: 1, cases: { [id]: { value } | { threw: { name, message } } } }. */
export async function observe() {
  const cases = {};
  for (const [id, fn] of OBSERVATIONS) {
    try {
      cases[id] = { value: record(await fn()) };
    } catch (error) {
      cases[id] = { threw: threw(error) };
    }
  }
  return { v: 1, cases };
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  process.stdout.write(`${JSON.stringify(await observe())}\n`);
}
