// Observer side of the R-1 judge/SUT split (specs 002 and 003; 001 carries its own copy of plain and threw). Runs with
// the system under test: it holds no assertion (only the value a some() compared, to stop where it stopped). An observer records, per case, the raw values its
// judge will assert on, each copied as plain JSON data at the moment the in-process case asserted on it.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { types } from "node:util";

/**
 * A digest of a snapshot the observer took itself (file trees, cache state): the judge compares two digests where the
 * in-process case compared two snapshots with deepEqual. Snapshots are built with sorted keys, so equal snapshots have
 * equal digests. Computed with node:crypto, never with a product module, over a record() copy: a snapshot that holds
 * anything but plain data (an undefined or non-finite value JSON would drop or collapse, a hook) throws instead of
 * losing a difference (Codex review of M2). The text hashed is built here, not by JSON.stringify of an object, so no
 * inherited toJSON runs (JSON.stringify of a string or finite number primitive consults no hook).
 */
const canonicalText = (v) => (Array.isArray(v) ? `[${v.map(canonicalText).join(",")}]`
  : v !== null && typeof v === "object" ? `{${Object.keys(v).map((k) => `${JSON.stringify(k)}:${canonicalText(v[k])}`).join(",")}}`
  : JSON.stringify(v));
export const digestOf = (snapshot) => `sha256:${createHash("sha256").update(canonicalText(record(snapshot))).digest("hex")}`;
/** The sha256 hex of bytes the observer read itself, with node:crypto (a snapshot never uses the product's hash). */
export const hashOf = (bytes) => createHash("sha256").update(bytes).digest("hex");

/**
 * Maps a product collection a case iterated with some() or map(), as those did: in index order, each element read live
 * when its turn comes (an element an earlier callback changed is seen changed), with the length taken once. The
 * collection must be an ordinary array of this realm whose own properties are its indices and length, so no method of
 * its own (some, map, constructor) runs, and each element must be a data property when it is read. Anything else
 * fails the case: stricter than the in-process case for unusual collections, never looser. The projection reads every
 * element read, up to the first match when `stop` is given: a some() projection passes the value the case's some()
 * compared, so it stops exactly where some() stopped and reads no later element. The observer still decides nothing:
 * the judge asserts on what was read (Codex review of M2, rounds 1 to 5).
 */
export function each(value, fn, stop = null) {
  const bad = () => new TypeError("the product returned a collection that is not an ordinary array of data elements");
  if (!Array.isArray(value) || types.isProxy(value) || Object.getPrototypeOf(value) !== Array.prototype) throw bad();
  const n = Object.getOwnPropertyDescriptor(value, "length").value;
  // the own keys are exactly the indices 0..n-1 and length (a count alone would admit a hole plus an own `some`)
  const keys = Reflect.ownKeys(value);
  if (keys.length !== n + 1 || !keys.every((k) => k === "length" || (typeof k === "string" && /^(0|[1-9][0-9]*)$/.test(k) && Number(k) < n))) throw bad();
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const d = Object.getOwnPropertyDescriptor(value, String(i));
    if (!d || !Object.hasOwn(d, "value")) throw bad();
    const projected = fn(d.value);
    out.push(projected);
    // where the case's some() stopped, the projection stops: no later element is read (Codex review of M2, round 5)
    if (stop && stop(projected)) break;
  }
  return out;
}
/**
 * The property a case's some() or map() compared, read as the case read it: one ordinary read per element (a getter
 * runs once, as it did); the value if it is a string, else null (Codex review of M2, round 4: a descriptor read can
 * differ from the ordinary read for an exotic element).
 */
export const field = (k) => (x) => { const v = x[k]; return typeof v === "string" ? v : null; };
/**
 * The file hashes of a snapshot as sorted [path, hash] entries (paths in the given order): with node:crypto, and with
 * the product's hash as the suite did (a file it cannot hash is left out of that list, as the suite's try did).
 * Entries, not object keys, so every path counts, including one named __proto__.
 */
export function fileHashes(root, paths, productHash) {
  const trusted = [];
  const product = [];
  for (const q of paths) {
    let bytes;
    try { bytes = readFileSync(join(root, q)); } catch { continue; }
    trusted.push([q, hashOf(bytes)]);
    let h;
    try { h = productHash(bytes); } catch { continue; /* left out of the product list, as the suite's try did */ }
    // a successful product hash must be a string: an object result could be changed by a later call
    if (typeof h !== "string") throw new TypeError("the product hash returned a value that is not a string");
    product.push([q, h]);
  }
  return { trusted, product };
}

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
export const plain = (value) => copy(value, false);
/** A record the observer built itself around copied results (the value of one case). */
export const record = (value) => copy(value, true);

// bounded, well-formed text: a cut never leaves half of a surrogate pair, which the evaluator refuses for the whole
// observation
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
export function threw(error) {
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
/**
 * Runs every observation in order. Each one returns an object of named values, already copied with `plain` where the
 * in-process case asserted on them; the whole object is copied again here.
 * @returns {{ v: 1, cases: Record<string, { value } | { threw: { name, message } }> }}
 */
export async function observeAll(observations) {
  const cases = {};
  for (const [id, fn] of observations) {
    try {
      cases[id] = { value: record(await fn()) };
    } catch (error) {
      cases[id] = { threw: threw(error) };
    }
  }
  return { v: 1, cases };
}

/**
 * Runs one export of an observer module in a child process with a time limit, as the in-process cases ran their pinned
 * node:test suites (I-16 to I-18): the same process boundary and the same limit. support/child-guard.mjs is loaded
 * first (--import), before the module and the product. The child writes its record to its file descriptor 3, a pipe
 * this call reads under the same deadline and size bound (32 MiB) as its stdout and stderr, which are discarded as the
 * suite's diagnostics were; the guard appends its completion marker on a clean exit. A child that fails, is killed,
 * times out, exceeds the bound, has a lifecycle failure (an unhandled rejection or uncaught exception at any time,
 * which the suite's runner reported) or writes no record fails the case. The record is product-process data like any
 * observation, copied by observeAll.
 */
const CHILD_GUARD = new URL("./child-guard.mjs", import.meta.url).href;
const CHILD_COMPLETE = "\nai-native-observation-child-complete\n";
const CHILD_FAILED = "\nai-native-observation-child-failed\n";
export function inChild(moduleUrl, name, timeoutMs) {
  const r = spawnSync(process.execPath, ["--import", CHILD_GUARD, fileURLToPath(moduleUrl), name], { encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe", "pipe"] });
  if (r.error || r.signal || r.status !== 0) throw new Error(`the ${name} observation did not finish (exit ${r.status}${r.signal ? `, ${r.signal}` : ""}${r.error ? ", spawn error or output bound" : ""})`);
  const text = r.output?.[3];
  // a failure signal anywhere (even after the completion marker, from a later exit listener) fails the case; the
  // record is one JSON line, which cannot hold either marker's raw newlines
  if (typeof text !== "string" || text.includes(CHILD_FAILED) || !text.endsWith(CHILD_COMPLETE)) throw new Error(`the ${name} observation did not complete cleanly (a lifecycle failure, or no completion)`);
  const body = text.slice(0, -CHILD_COMPLETE.length);
  if (body === "") throw new Error(`the ${name} observation wrote no record`);
  return JSON.parse(body);
}
/**
 * Runs the steps of a child observation in order, each one after one turn of the event loop, which runs the work the
 * previous step left pending and that is ready by then: microtasks, due timers and the immediates that step queued.
 * node:test started each subtest of the old pinned suite only after the previous one completed, so work a product call
 * queued ran before the next subtest. Without a boundary it ran at exit, after every step was recorded: a later step
 * could be PASS where the suite's later subtest failed (focused review of the M2 head, I-17). This boundary is at
 * least the suite's and can run more of the product's work, never less: a product may FAIL here where the suite passed.
 * Work that is not ready within the turn still runs at exit, where the guard reports its failure.
 */
export async function inSteps(steps) {
  const out = [];
  for (const [i, step] of steps.entries()) {
    if (i > 0) await new Promise((resolve_) => setImmediate(resolve_));
    out.push(await step());
  }
  return out;
}
/** The entry of a module inChild runs: argv [export name]; writes record(await export()) to fd 3, once. */
export async function childMain(meta, exported) {
  if (!process.argv[1] || resolve(fileURLToPath(meta.url)) !== resolve(process.argv[1])) return;
  const [name] = process.argv.slice(2);
  if (!Object.hasOwn(exported, name)) throw new Error(`no observation ${name}`);
  writeSync(3, JSON.stringify(record(await exported[name]())));
}

/** The observer's whole stdout: one canonical JSON line. Nothing else may be written there. */
export const printObservation = async (observations) => process.stdout.write(`${JSON.stringify(await observeAll(observations))}\n`);
