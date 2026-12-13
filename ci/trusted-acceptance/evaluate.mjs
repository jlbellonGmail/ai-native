// R-1 (v4.1.0): the trusted acceptance evaluator. It lives in BASE and is run by `acceptance-trusted.yml`
// (pull_request_target: the workflow and this file are the target branch's, never the pull request's).
//
// For every feature established at BASE (its acceptance plan exists in the BASE tree), it runs the BASE plan's
// mandatory cases, with the BASE validation contract's runners, from the BASE case root, against the candidate as the
// system under test. Isolation is structural, not in-process:
//   * a staging directory is built from Git objects only: the BASE case root (checked against the BASE manifest
//     digests), the BASE configuration files of the runners and the BASE plan datasets, and, from the candidate, ONLY
//     the paths the BASE manifest declares (`sut` modules and `reads` prefixes). Nothing else of the candidate exists;
//   * each runner runs in a container of a digest-pinned image: the staging directory mounted read-only, read-only
//     root filesystem, an isolated tmpfs for /tmp, no network, no capabilities, no privilege escalation, non-root user,
//     no Docker socket, no environment from the runner (no token, no secret), process, memory, CPU and time limits.
// A dependency of a case on an undeclared candidate file fails because the file does not exist in the container. The
// candidate's edits to its own copy of the cases, manifest, plans, contract or configuration change nothing that runs.
// Anything that cannot be built, pinned, verified or run (no Docker, a missing or mismatched BASE file, a symlink or
// submodule in a staged path, a runner that is not node, a missing case in the output) is BLOCKED, never PASS.
// Judge/SUT split (R-1, `<case root>/split.json`, pinned by the BASE manifest): for a runner it declares, the case runs
// in two containers that share only data. The observer (BASE code, with the system under test, without the judge
// files) prints one JSON observation of the product's raw outputs; this file validates it as hostile data (size, UTF-8,
// canonical JSON, schema, exactly the plan's case ids) and writes it into a second staging directory that holds the
// judge files and nothing of the candidate; the judge (BASE code: expected values, assertions) prints the TAP that
// decides. The observer's stdout is never read as TAP and its exit code never makes a PASS. Every other runner is judged
// in-process, and the verdict says which (`judged` per feature).
// Stated limit: for an in-process runner the system under test still runs inside the case process (it is what the
// cases import), so product code can forge the case output, or hide a defect under test. This run detects neither. For
// a split runner the generic forgery is gone, but the product still shapes the observation, so a candidate that knows
// the public BASE inputs can return the expected outputs for them only (test-aware code). The verdict therefore lists
// the review surface: every candidate file staged where the cases import it that differs from BASE, computed here from
// Git objects, outside the container. It is evidence for a human review, which nothing here enforces; when it is empty,
// no code of the pull request was staged.
//
// node ci/trusted-acceptance/evaluate.mjs --repo <git dir> --base <sha> --head <sha> [--out verdict.json]
// Only node builtins: this file must not depend on anything the candidate could change.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const IMAGE = "node:24.11.1-bookworm@sha256:9a2ed90cd91b1f3412affe080b62e69b057ba8661d9844e143a6bbd76a23260f";
export const CONTRACT = "acceptance/validation-contract.json";
export const LIMITS = Object.freeze({ files: 20000, bytes: 256 * 1024 * 1024, output: 8 * 1024 * 1024, pids: 512, memory: "4g", cpus: "2", tmp: "2g" });
const SHA = /^[0-9a-f]{40}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const SLUG = /^[a-z0-9][a-z0-9._-]{0,99}$/;
const NODE_FLAGS = [/^--test$/, /^--test-reporter=(tap|spec|junit|dot)$/, /^--test-name-pattern=[^\0]+$/, /^--test-timeout=\d+$/, /^--test-concurrency=\d+$/, /^--no-warnings$/];
const sha256 = (b) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const cleanPath = (p) => typeof p === "string" && p.length > 0 && p.length <= 400 && !p.startsWith("/") && !p.includes("\\") && !p.includes("\0")
  && p.split("/").every((s) => s && s !== "." && s !== ".." && s.toLowerCase() !== ".git");
const prefixOf = (p) => (typeof p === "string" && p.endsWith("/") ? p.slice(0, -1) : p);

class Blocked extends Error {}
const block = (msg) => { throw new Blocked(msg); };

function git(repo, args, { text = true, max = LIMITS.output * 4 } = {}) {
  const r = spawnSync("git", args, { cwd: repo, encoding: text ? "utf8" : "buffer", maxBuffer: max, stdio: ["ignore", "pipe", "pipe"] });
  if (r.status !== 0) return null;
  return r.stdout;
}
/**
 * Every tree entry under the given paths, of any type: [{ path, mode, type, oid }]. The listing is parsed as bytes: a
 * name that is not valid UTF-8, or that two entries share once decoded, is BLOCKED, because a lossy decoding would let
 * two Git paths become one staged file and hide one of them (Codex review of eb15a29).
 */
function treeEntries(repo, sha, paths) {
  if (!paths.length) return [];
  const out = git(repo, ["ls-tree", "-r", "-z", "--full-tree", sha, "--", ...paths], { text: false });
  if (out === null) block(`the tree of ${sha.slice(0, 12)} could not be listed`);
  const list = [];
  const seen = new Set();
  let start = 0;
  for (let i = 0; i < out.length; i += 1) {
    if (out[i] !== 0) continue;
    const raw = out.subarray(start, i);
    start = i + 1;
    const tab = raw.indexOf(9);
    const m = tab > 0 ? /^(\d+) (\w+) ([0-9a-f]+)$/.exec(raw.subarray(0, tab).toString("latin1")) : null;
    if (!m) block("an unreadable tree entry");
    const name = raw.subarray(tab + 1);
    const path = name.toString("utf8");
    if (!name.length || !Buffer.from(path, "utf8").equals(name)) block(`a path at ${sha.slice(0, 12)} is not valid UTF-8: it cannot be staged or listed without ambiguity`);
    if (seen.has(path)) block(`a path at ${sha.slice(0, 12)} is listed twice`);
    seen.add(path);
    list.push({ path, mode: m[1], type: m[2], oid: m[3] });
  }
  if (start !== out.length) block("an unreadable tree entry");
  return list;
}
/** Regular blob entries of a tree under the given paths: [{ path, mode, oid }], or BLOCKED on a symlink or submodule. */
function entries(repo, sha, paths) {
  return treeEntries(repo, sha, paths).map((e) => {
    if (!(e.type === "blob" && (e.mode === "100644" || e.mode === "100755"))) block(`${e.path} at ${sha.slice(0, 12)} is a symlink or submodule: it cannot be staged`);
    return { path: e.path, mode: e.mode, oid: e.oid };
  });
}
const blob = (repo, sha, path) => git(repo, ["cat-file", "blob", `${sha}:${path}`], { text: false });
const readBlob = (repo, sha, path) => { const b = blob(repo, sha, path); if (b === null) block(`${path} at ${sha.slice(0, 12)} cannot be read (absent or over the size bound)`); return b; };
const json = (repo, sha, path) => { const b = blob(repo, sha, path); if (b === null) return null; try { return JSON.parse(b.toString("utf8")); } catch { block(`${path} at ${sha.slice(0, 12)} is not valid JSON`); } };

/** BASE pinning: contract, pinning, manifest (checked against the BASE tree), established plans. */
export function readBase(repo, base) {
  const contract = json(repo, base, CONTRACT);
  if (!isObj(contract)) block("BASE has no validation contract: nothing is pinned");
  const pin = contract.casePinning;
  if (!isObj(pin) || !cleanPath(pin.root) || pin.manifest !== `${pin.root}/manifest.json`) block("the BASE validation contract pins no cases (casePinning root/manifest)");
  const manifest = json(repo, base, pin.manifest);
  if (!isObj(manifest) || manifest.schemaVersion !== 1 || !isObj(manifest.files) || !Array.isArray(manifest.sut)) block("the BASE case manifest is missing or malformed");
  const reads = Array.isArray(manifest.reads) ? manifest.reads : [];
  for (const p of [...manifest.sut, ...reads.map(prefixOf)]) {
    if (!cleanPath(p)) block(`BASE manifest declares an unsafe candidate path '${String(p).slice(0, 80)}'`);
    if (p === pin.root || p.startsWith(`${pin.root}/`) || pin.root.startsWith(`${p}/`)) block(`BASE manifest candidate path ${p} overlaps the pinned root`);
  }
  const tree = entries(repo, base, [pin.root]).map((e) => e.path).filter((p) => p !== pin.manifest);
  const listed = Object.keys(manifest.files);
  for (const p of tree) if (!Object.hasOwn(manifest.files, p)) block(`${p} is under the BASE case root but not in the BASE manifest`);
  for (const p of listed) {
    if (!tree.includes(p)) block(`${p} is in the BASE manifest but not in the BASE tree`);
    if (!DIGEST.test(String(manifest.files[p])) || sha256(blob(repo, base, p) ?? Buffer.alloc(0)) !== manifest.files[p]) block(`${p} differs from its BASE manifest digest`);
  }
  const plans = (git(repo, ["ls-tree", "-r", "--name-only", base, "--", "specs"]) ?? "").split("\n")
    .map((p) => /^specs\/([^/]+)\/acceptance\/plan\.json$/.exec(p)?.[1]).filter((s) => s && SLUG.test(s)).sort();
  if (!plans.length) block("BASE has no established feature (no specs/*/acceptance/plan.json): nothing to evaluate");
  return { contract, pin, manifest, reads, plans };
}

/** The judge/SUT split declaration, a file of the pinned root (so the BASE manifest digest covers it). */
export const SPLIT_FILE = "split.json";
/** Bounds of an observation (the observer's stdout) and of its JSON tree. */
export const OBSERVATION_LIMITS = Object.freeze({ bytes: 1024 * 1024, depth: 32, nodes: 100000, name: 200, message: 2000 });
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const sameKeys = (o, keys) => isObj(o) && Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k));

/**
 * The split runners BASE declares: Map(runner id -> { observer, judge, judgeFiles }). No file: an empty map (every runner
 * is judged in-process). Anything malformed is BLOCKED: a split that cannot be read is never silently run in-process.
 * Every path is a file of the BASE manifest (so digest-verified by readBase); the judge files are BASE code only.
 */
export function readSplit(repo, base, b, runnerIds) {
  const path = `${b.pin.root}/${SPLIT_FILE}`;
  if (!Object.hasOwn(b.manifest.files, path)) return new Map();
  const s = json(repo, base, path);
  if (!sameKeys(s, ["schemaVersion", "runners"]) || s.schemaVersion !== 1 || !isObj(s.runners)) block(`${path}: not a version 1 judge/SUT split declaration`);
  // JSON.parse keeps the last of duplicated members: only the canonical text is accepted, so a second, empty
  // "runners" cannot silently send a runner back in-process (Codex review of the split)
  // compared as bytes: a lossy UTF-8 decoding cannot make two different files equal (round 2)
  if (!Buffer.from(`${JSON.stringify(s, null, 2)}\n`, "utf8").equals(readBlob(repo, base, path))) block(`${path}: not in canonical form (JSON.stringify with 2-space indent and one trailing newline; duplicated keys are refused)`);
  const pinned = (p) => typeof p === "string" && cleanPath(p) && p.startsWith(`${b.pin.root}/`) && p.endsWith(".mjs") && Object.hasOwn(b.manifest.files, p);
  const out = new Map();
  for (const [id, d] of Object.entries(s.runners)) {
    if (!runnerIds.has(id)) block(`${path}: runner ${String(id).slice(0, 60)} is not in the BASE contract`);
    if (!sameKeys(d, ["observer", "judge", "judgeFiles"])) block(`${path}: runner ${id} must declare exactly observer, judge and judgeFiles`);
    if (!pinned(d.observer) || !pinned(d.judge) || d.observer === d.judge) block(`${path}: runner ${id}: observer and judge must be two distinct .mjs files of the BASE manifest`);
    if (!Array.isArray(d.judgeFiles) || d.judgeFiles.length > 50 || new Set(d.judgeFiles).size !== d.judgeFiles.length
      || !d.judgeFiles.every((p) => typeof p === "string" && cleanPath(p) && p.startsWith(`${b.pin.root}/`) && Object.hasOwn(b.manifest.files, p) && p !== d.observer && p !== d.judge)) {
      block(`${path}: runner ${id}: judgeFiles must be distinct files of the BASE manifest, other than the observer and the judge`);
    }
    out.set(id, { observer: d.observer, judge: d.judge, judgeFiles: [...d.judgeFiles] });
  }
  return out;
}

/**
 * Validates an observer's stdout as hostile data. The BASE observer prints `JSON.stringify(observation)` and a newline,
 * so anything else is rejected: over the size bound, not UTF-8, not that canonical text (this also rejects duplicated
 * keys, non-finite numbers and any extra output), a forbidden key, too deep or too large, not exactly
 * { v: 1, cases: { <id>: { value } | { threw: { name, message } } } } with one entry per expected case id.
 * @returns {{ text?: string, problem?: string }} text is what the judge receives (observation.json)
 */
export function observationProblem(stdout, ids, limits = OBSERVATION_LIMITS) {
  const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? ""), "utf8");
  if (!buf.length) return { problem: "the observer printed no observation" };
  if (buf.length > limits.bytes) return { problem: `the observation exceeds ${limits.bytes} bytes` };
  const raw = buf.toString("utf8");
  if (!Buffer.from(raw, "utf8").equals(buf)) return { problem: "the observation is not valid UTF-8" };
  const text = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  // nesting is bounded on the text, before any parse or serialization could exhaust the stack
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) { if (ch === "\\") i += 1; else if (ch === '"') inString = false; continue; }
    if (ch === '"') inString = true;
    else if (ch === "[" || ch === "{") { depth += 1; if (depth > limits.depth + 1) return { problem: `the observation is deeper than ${limits.depth}` }; }
    else if (ch === "]" || ch === "}") depth -= 1;
  }
  let o;
  try { o = JSON.parse(text); } catch { return { problem: "the observation is not one JSON document (extra output on the observer's stdout?)" }; }
  if (JSON.stringify(o) !== text) return { problem: "the observation is not canonical JSON (duplicated keys, non-finite numbers, spacing or extra output)" };
  let nodes = 0;
  const walk = (x, depth) => {
    nodes += 1;
    if (nodes > limits.nodes) return `the observation has more than ${limits.nodes} values`;
    if (depth > limits.depth) return `the observation is deeper than ${limits.depth}`;
    if (typeof x === "string") return x.isWellFormed() ? null : "the observation holds a string that is not well-formed Unicode";
    if (typeof x === "number") return Number.isFinite(x) ? null : "the observation holds a non-finite number";
    if (x === null || typeof x === "boolean") return null;
    if (!Array.isArray(x) && Object.keys(x).some((k) => FORBIDDEN_KEYS.has(k) || !k.isWellFormed())) return "the observation holds a forbidden or malformed key";
    for (const k of Array.isArray(x) ? x : Object.values(x)) { const p = walk(k, depth + 1); if (p) return p; }
    return null;
  };
  const deep = walk(o, 0);
  if (deep) return { problem: deep };
  if (!sameKeys(o, ["v", "cases"]) || o.v !== 1 || !isObj(o.cases)) return { problem: "the observation is not { v: 1, cases }" };
  const want = new Set(ids);
  const got = Object.keys(o.cases);
  const missing = ids.filter((id) => !Object.hasOwn(o.cases, id));
  const unknown = got.filter((id) => !want.has(id));
  if (missing.length || unknown.length) return { problem: `the observation's case ids differ from the plan's (missing ${missing.length ? missing.slice(0, 5).join(", ") : "none"}; unknown ${unknown.length ? unknown.slice(0, 5).map((x) => JSON.stringify(x).slice(0, 40)).join(", ") : "none"})` };
  for (const id of ids) {
    const c = o.cases[id];
    const ok = sameKeys(c, ["value"]) || (sameKeys(c, ["threw"]) && sameKeys(c.threw, ["name", "message"]) && typeof c.threw.name === "string" && typeof c.threw.message === "string"
      && c.threw.name.length <= limits.name && c.threw.message.length <= limits.message);
    if (!ok) return { problem: `the observation of ${id} is neither { value } nor a bounded { threw: { name, message } }` };
  }
  return { text };
}

/** Runner checks: node only, flags of the test runner only, the script inside the pinned root. */
export function runnerProblem(r, pin) {
  if (!isObj(r) || r.executable !== "node") return "only node runners can be evaluated in the trusted container";
  if (!Array.isArray(r.argv) || !r.argv.every((a) => typeof a === "string")) return "runner argv is not a string list";
  const cwd = r.cwd ?? ".";
  if (cwd !== "." && !cleanPath(cwd)) return "runner cwd is not a clean repository path";
  const flags = r.argv.filter((a) => a.startsWith("-"));
  for (const f of flags) if (!NODE_FLAGS.some((re) => re.test(f))) return `runner flag ${f.slice(0, 40)} is not a test-runner flag`;
  const pos = r.argv.filter((a) => !a.startsWith("-"));
  if (!pos.length) return "runner names no script (bare discovery is not evaluated)";
  for (const a of pos) {
    const rel = cwd === "." ? a : `${cwd}/${a}`;
    if (!cleanPath(rel) || !rel.startsWith(`${pin.root}/`)) return `runner script ${a.slice(0, 60)} is outside the pinned root`;
  }
  return null;
}

/** The candidate paths BASE declares (`sut` modules and `reads` prefixes): the only candidate paths that are staged. */
const declaredPaths = (b) => [...new Set([...b.manifest.sut, ...b.reads.map(prefixOf)])].sort();

/**
 * sha256 of the canonical inventory: JSON of { v: 1, changes: [[status, path], ...] } sorted by path. JSON keeps a tab
 * or a newline inside a path unambiguous (Codex review of 11e2c09).
 */
export const inventoryDigest = (changes) => sha256(JSON.stringify({ v: 1, changes }));
/** Serialized bytes the path lists of the review surface may take in the verdict (the caller reads up to 8 MiB). */
export const SURFACE_BUDGET = 2 * 1024 * 1024;
/**
 * The review surface: the candidate files staged into the case process (the declared `sut`/`reads` entries, exactly
 * as `stage` validated and wrote them) and differ from BASE at the same paths: added, modified (content, mode or type),
 * removed. It is computed from Git objects, outside the container, so the candidate cannot shape it. The counts and the
 * `inventoryDigest` (canonical JSON, see `inventoryDigest`) always cover every change; the path
 * lists stop at `budget` serialized bytes and then say `truncated`. It never changes the verdict status: if BASE cannot
 * be listed, the surface is `available: false` and its note says so.
 */
export function reviewSurface(repo, base, b, candidate, budget = SURFACE_BUDGET) {
  let o;
  try {
    o = new Map(treeEntries(repo, base, declaredPaths(b)).map((e) => [e.path, `${e.mode} ${e.type} ${e.oid}`]));
  } catch {
    return { available: false, reason: "the BASE tree under the declared paths could not be listed", files: candidate.length };
  }
  const h = new Map(candidate.map((e) => [e.path, `${e.mode} blob ${e.oid}`]));
  const changes = [];
  for (const [p, id] of h) if (!o.has(p)) changes.push(["added", p]); else if (o.get(p) !== id) changes.push(["modified", p]);
  for (const p of o.keys()) if (!h.has(p)) changes.push(["removed", p]);
  changes.sort((x, y) => (x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : 0));
  const s = { available: true, files: h.size, changed: changes.length, counts: { added: 0, modified: 0, removed: 0 }, added: [], modified: [], removed: [], truncated: false, inventoryDigest: inventoryDigest(changes) };
  let used = 0;
  for (const [k, p] of changes) {
    s.counts[k] += 1;
    const cost = Buffer.byteLength(JSON.stringify(p)) + 1;
    if (!s.truncated && used + cost <= budget) { s[k].push(p); used += cost; } else s.truncated = true;
  }
  return s;
}

/**
 * The note that states what the verdict means for this candidate. It is the first note (the check summary shows it),
 * it carries no candidate path (paths could spoof Markdown or log lines; they are in the verdict as JSON) and it starts
 * with the caveat, so a cut at 500 characters keeps it.
 */
export function surfaceNote(s) {
  if (!s?.available) return "review surface: not computed (the BASE tree under the declared paths could not be listed). Code of this pull request may have been staged into the case process: review the whole diff of the declared sut and reads paths";
  if (!s.changed) return `review surface: no staged candidate file differs from BASE (${s.files} staged), so no code of this pull request was staged into the case process`;
  const cut = s.truncated ? "; the path list is truncated, the counts and inventoryDigest cover all" : "";
  if (!s.counts.added && !s.counts.modified) return `review surface: no code of this pull request was staged into the case process; ${s.counts.removed} path(s) under the declared paths at BASE are absent from the candidate${cut}: reviewSurface in the verdict artifact`;
  return `review surface: code of this pull request was staged into the case process, where the cases import it. It can forge the case output or hide a defect under test, and no acceptance run detects that. This verdict is evidence only together with a review of the ${s.changed} path(s) that differ from BASE (${s.counts.modified} modified and ${s.counts.added} added, staged; ${s.counts.removed} removed, absent${cut}): reviewSurface in the verdict artifact`;
}

/** Serialized bytes the whole verdict file may take: the caller (main) rejects a verdict over 8 MiB as no verdict. */
export const VERDICT_BUDGET = 6 * 1024 * 1024;
export const NOTE_MAX = 4000;
const verdictBytes = (v) => Buffer.byteLength(`${JSON.stringify(v, null, 2)}\n`);
/**
 * Keeps the verdict file under VERDICT_BUDGET without changing its status: each note is cut at NOTE_MAX characters (the
 * check summary shows 500), then, if still too large, the surface path lists are dropped (its counts and
 * inventoryDigest stay, `truncated` is set). Codex review of 11e2c09.
 */
export function fitVerdict(v, budget = VERDICT_BUDGET) {
  v.notes = v.notes.map((n) => (n.length > NOTE_MAX ? `${n.slice(0, NOTE_MAX)} [cut]` : n));
  if (verdictBytes(v) > budget && v.reviewSurface?.available) {
    Object.assign(v.reviewSurface, { added: [], modified: [], removed: [], truncated: v.reviewSurface.changed > 0 });
    if (String(v.notes[0]).startsWith("review surface:")) v.notes[0] = surfaceNote(v.reviewSurface);
  }
  const cut = (x, n) => String(x).slice(0, n);
  if (verdictBytes(v) > budget) {
    v.reasons = v.reasons.slice(0, 20).map((r) => cut(r, 500));
    v.features = v.features.map((f) => ({ ...f, cases: f.cases.map((c) => ({ ...c, id: cut(c.id, 200), ...(c.reason ? { reason: cut(c.reason, 200) } : {}) })), reasons: f.reasons.slice(0, 5).map((r) => cut(r, 500)), stderrTail: f.stderrTail === undefined ? undefined : cut(f.stderrTail, 600) }));
  }
  if (verdictBytes(v) > budget) {
    v.features = [];
    v.notes = [...v.notes.slice(0, 4).map((n) => cut(n, 500)), "the verdict was reduced to fit the caller's size bound: per-feature detail dropped, status unchanged"];
  }
  return v;
}

/**
 * A writer of one staging root: every staged path is a plain relative path on this host, stays under the root and is
 * created exclusively, within the staging size bounds. @returns {{ put(rel, data, mode?): void, staged: string[] }}
 */
function stagingWriter(root) {
  let files = 0;
  let bytes = 0;
  const staged = [];
  // Every staged path is a plain relative path on this host, stays under the staging root and is created exclusively:
  // two Git paths that this filesystem would alias (case, Unicode normalization, a separator) are BLOCKED, never one
  // silently overwriting the other (Codex review of 0ccc950).
  const put = (rel, data, mode = "100644") => {
    files += 1;
    bytes += data.length;
    if (files > LIMITS.files || bytes > LIMITS.bytes) block("the staging tree exceeds its size bound");
    const parts = rel.split("/");
    if (parts.some((x) => stagePartProblem(x))) block(`staged path ${JSON.stringify(rel).slice(0, 160)} is not a plain relative path on this host`);
    const abs = join(root, ...parts);
    if (!abs.startsWith(`${root}${sep}`)) block(`staged path ${JSON.stringify(rel).slice(0, 160)} leaves the staging root`);
    try {
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, data, { mode: mode === "100755" ? 0o755 : 0o644, flag: "wx" });
    } catch (error) {
      block(error?.code === "EEXIST"
        ? `two staged files resolve to one destination on this host (${JSON.stringify(rel).slice(0, 160)}): a candidate path aliases another candidate, BASE configuration or dataset path`
        : `staged path ${JSON.stringify(rel).slice(0, 160)} cannot be written here (${error?.code ?? "error"})`);
    }
    staged.push(rel);
  };
  return { put, staged };
}
/** Read-only on the host too (the container mount is read-only regardless). */
function lockTree(work) {
  const lock = (abs) => { for (const d of readdirSync(abs, { withFileTypes: true })) { const p = join(abs, d.name); if (d.isDirectory()) { lock(p); chmodSync(p, 0o555); } else chmodSync(p, 0o444); } };
  lock(work);
  chmodSync(work, 0o555);
}
/** A fresh staging directory built by `fill(work)`, removed again if building it fails. */
function staging(fill) {
  const dir = mkdtempSync(join(tmpdir(), "ai-native-trusted-"));
  try {
    const work = join(dir, "work");
    mkdirSync(work, { recursive: true });
    const extra = fill(resolve(work));
    lockTree(work);
    return { dir, work, ...extra };
  } catch (error) {
    removeStaging(dir);
    throw error;
  }
}

/**
 * Builds the read-only staging tree of the system under test. `exclude`: BASE files of the pinned root left out (the
 * judge files of split runners). @returns {{ dir, work, staged: string[], candidate: { path, mode, oid }[] }}
 */
export function stage(repo, base, head, b, configFiles, datasets, exclude = new Set()) {
  return staging((root) => {
    const { put, staged } = stagingWriter(root);
    // candidate: only the declared SUT modules and reads prefixes (regular blobs only)
    const declared = declaredPaths(b);
    // every declared SUT module is exactly one regular blob at its own path, also when a reads prefix covers it
    const sutEntries = entries(repo, head, b.manifest.sut);
    for (const x of b.manifest.sut) {
      if (sutEntries.some((e) => e.path.startsWith(`${x}/`))) block(`candidate SUT module ${x} is a directory, not the declared file`);
      if (!sutEntries.some((e) => e.path === x)) block(`candidate SUT module ${x} is not a file at the head`);
    }
    const got = entries(repo, head, declared);
    // the declared paths are Git pathspecs: whatever they resolve to, no candidate file may land in the pinned root
    // (where a judge file left out of this staging would otherwise be replaced by the candidate's copy; round 2)
    // compared folded (case, Unicode normalization), so a filesystem alias of the root or of a judge file is refused too
    const fold = (p) => p.normalize("NFC").toLowerCase();
    const pinnedRoot = fold(b.pin.root);
    const excluded = new Set([...exclude].map(fold));
    for (const e of got) if (fold(e.path) === pinnedRoot || fold(e.path).startsWith(`${pinnedRoot}/`) || excluded.has(fold(e.path))) block(`candidate path ${JSON.stringify(e.path).slice(0, 160)} resolves inside the pinned case root`);
    for (const e of got) { const data = git(repo, ["cat-file", "blob", e.oid], { text: false }); if (data === null) block(`${e.path} at ${head.slice(0, 12)} cannot be read (absent or over the size bound)`); put(e.path, data, e.mode); }
    // BASE: the pinned root (manifest-verified, less the judge files of split runners), its manifest, the runners' configuration and the plan datasets
    for (const p of Object.keys(b.manifest.files)) if (!exclude.has(p)) put(p, readBlob(repo, base, p));
    put(b.pin.manifest, readBlob(repo, base, b.pin.manifest));
    for (const p of [...new Set([...configFiles, ...datasets])].sort()) {
      if (!cleanPath(p)) block(`BASE configuration or dataset path ${String(p).slice(0, 80)} is not clean`);
      const e = entries(repo, base, [p]).find((x) => x.path === p);
      if (!e) block(`BASE configuration or dataset ${p} is missing at BASE`);
      put(p, readBlob(repo, base, p), e.mode);
    }
    return { staged, candidate: got };
  });
}

/**
 * Builds the read-only staging tree of a judge: its BASE files (manifest-verified by readBase) and the validated
 * observation as observation.json at the root. Nothing of the candidate is staged. @returns {{ dir, work, staged }}
 */
export function stageJudge(repo, base, files, observationText) {
  return staging((root) => {
    const { put, staged } = stagingWriter(root);
    for (const p of files) put(p, readBlob(repo, base, p));
    put("observation.json", Buffer.from(`${observationText}\n`, "utf8"));
    return { staged };
  });
}

/** A path component that is not a plain file or directory name on this host. */
const WIN_RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(\..*)?$/i;
function stagePartProblem(x) {
  if (!x || x === "." || x === ".." || /[\\\0]/.test(x)) return true;
  if (process.platform === "win32" && (/[<>:"|?*\x00-\x1f]/.test(x) || /[. ]$/.test(x) || WIN_RESERVED.test(x))) return true;
  return false;
}

/** Unlocks and removes a staging directory, complete or partial (best effort). */
function removeStaging(dir) {
  try {
    const work = join(dir, "work");
    const unlock = (abs) => { chmodSync(abs, 0o755); for (const d of readdirSync(abs, { withFileTypes: true })) if (d.isDirectory()) unlock(join(abs, d.name)); else chmodSync(join(abs, d.name), 0o644); };
    if (existsSync(work)) unlock(work);
  } catch { /* best effort */ }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

/** Docker is available when its daemon answers. */
export function dockerAvailable(docker = "docker") {
  const r = spawnSync(docker, ["info", "--format", "{{.ServerVersion}}"], { encoding: "utf8", timeout: 30000 });
  return r.status === 0 && String(r.stdout).trim().length > 0;
}

/** The docker argv of one runner: every isolation control in one place (asserted by the tests). */
export function containerArgs({ name, work, image = IMAGE, cwd = ".", argv, timeoutSec }) {
  return ["run", "--rm", "--name", name, "--pull", "missing", "--network", "none", "--read-only",
    "--tmpfs", `/tmp:rw,nosuid,nodev,size=${LIMITS.tmp}`, "--user", "1000:1000", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--pids-limit", String(LIMITS.pids), "--memory", LIMITS.memory, "--cpus", LIMITS.cpus, "--stop-timeout", "5",
    "--env", "HOME=/tmp", "--env", "TMPDIR=/tmp", "--env", "CI=true", "--env", `AI_NATIVE_TRUSTED_TIMEOUT=${timeoutSec}`,
    "-v", `${resolve(work)}:/work:ro`, "-w", cwd === "." ? "/work" : `/work/${cwd}`,
    image, "node", ...argv];
}

/**
 * TAP 13 test points: Map(id -> "ok" | "not ok" | "duplicate" | "skipped"), plus a `problems` list: a SKIP or TODO
 * directive is never a pass, the plan (1..N) must be present once and match the number of points, and a bail-out
 * blocks (Codex review of cd8623a).
 */
export function parseTap(text) {
  const seen = new Map();
  const problems = [];
  let points = 0;
  let plans = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (/^Bail out!/i.test(line) && !problems.includes("the runner bailed out")) problems.push("the runner bailed out");
    const plan = /^1\.\.(\d+)\s*(#.*)?$/.exec(line);
    if (plan) { plans.push(Number(plan[1])); continue; }
    const m = /^(ok|not ok) \d+ - (.+?)\s*(#\s*(.*))?$/.exec(line);
    if (!m) continue;
    points += 1;
    const id = m[2];
    const directive = /^(skip|todo)\b/i.test(String(m[4] ?? "").trim());
    seen.set(id, seen.has(id) ? "duplicate" : directive ? "skipped" : m[1]);
  }
  if (plans.length !== 1) problems.push(plans.length ? "more than one TAP plan" : "no TAP plan (1..N)");
  else if (plans[0] !== points) problems.push(`the TAP plan announces ${plans[0]} point(s), the output has ${points}`);
  seen.problems = problems;
  return seen;
}

let containers = 0;
/**
 * Runs one runner in the container. `run` is injectable for tests (default: docker). `binary`: stdout is kept as bytes
 * (an observation is checked as UTF-8 before it is decoded).
 */
function runOne({ work, runner, run, docker, binary = false }) {
  const timeoutSec = Math.min(Math.max(Math.ceil((Number(runner.timeoutMs) || 900000) / 1000), 30), 3600);
  containers += 1;
  const name = `ai-native-trusted-${process.pid}-${Date.now()}-${containers}`;
  const args = containerArgs({ name, work, cwd: runner.cwd ?? ".", argv: runner.argv, timeoutSec });
  const r = run(docker, args, { encoding: binary ? "buffer" : "utf8", timeout: (timeoutSec + 120) * 1000, maxBuffer: LIMITS.output, killSignal: "SIGKILL" });
  if (r.error || r.signal) spawnSync(docker, ["rm", "-f", name], { timeout: 30000 });
  const stdout = binary ? (Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.from(String(r.stdout ?? ""), "utf8")) : String(r.stdout ?? "");
  return { exitCode: r.status, stdout, stderr: String(r.stderr ?? "").slice(-2000), error: r.error ? String(r.error.code ?? r.error.message) : null, signal: r.signal ?? null };
}

/**
 * Candidate-influenced text made inert for a reason: one line of plain printable ASCII without Markdown punctuation, so
 * main's caller, which renders reasons as Markdown in the published check, shows it as text (no heading, link, image or
 * HTML; Codex review of the split, round 4).
 */
export const inertText = (s, n) => String(s ?? "").slice(-n).replace(/[^\x20-\x7e]+/g, " ").replace(/[\x5b\x5d()<>`*_#|!\\~]/g, "?").trim();

/** Why a container run proves nothing (it did not complete, or docker could not start it), or null. */
const containerProblem = (r) => (r.error || r.signal ? `the container did not complete (${r.error ?? r.signal})`
  : r.exitCode === 125 || r.exitCode === 126 || r.exitCode === 127 ? `docker could not run the container (exit ${r.exitCode}): ${inertText(r.stderr, 300)}` : null);

/** The verdict entry of one runner from the TAP that decides it (the runner's own, or its judge's). */
function judged(w, r, mode, extra = {}) {
  const out = r.stdout.length > LIMITS.output ? "" : r.stdout;
  const tap = parseTap(out);
  const cases = w.ids.map((id) => ({ id, result: tap.get(id) === "ok" ? "PASS" : tap.get(id) === "not ok" ? "FAIL" : "BLOCKED", ...(tap.has(id) ? {} : { reason: "not observed in the runner output" }), ...(tap.get(id) === "duplicate" ? { reason: "reported more than once" } : {}), ...(tap.get(id) === "skipped" ? { reason: "SKIP/TODO is not a pass" } : {}) }));
  const runReasons = [...new Set(tap.problems)].slice(0, 10);
  const cp = containerProblem(r);
  if (cp) runReasons.push(cp);
  else if (r.exitCode !== 0 && cases.every((c) => c.result === "PASS")) runReasons.push(`the runner exited ${r.exitCode} although every case passed`);
  return { slug: w.slug, runner: w.runner.id, judged: mode, exitCode: r.exitCode, outputDigest: sha256(out), ...extra, cases, reasons: runReasons, stderrTail: runReasons.length ? r.stderr.slice(-600) : undefined };
}

/**
 * A split runner: the observer in the staging of the system under test, then, only on a valid observation, the judge
 * in its own staging. Nothing the observer prints or returns is read as TAP or as a status: an observer that does not
 * complete, exits non-zero or prints an invalid observation makes every case BLOCKED.
 */
function runSplit({ repo, base, w, split, st, run, docker }) {
  const o = runOne({ work: st.work, runner: { ...w.runner, argv: [split.observer] }, run, docker, binary: true });
  const observation = { exitCode: o.exitCode, bytes: o.stdout.length, digest: sha256(o.stdout) };
  const blockedAll = (why) => ({ slug: w.slug, runner: w.runner.id, judged: "separate", exitCode: null, outputDigest: null, observation, cases: w.ids.map((id) => ({ id, result: "BLOCKED", reason: "no valid observation" })), reasons: [why], stderrTail: o.stderr.slice(-600) });
  const cp = containerProblem(o);
  if (cp) return blockedAll(`observer: ${cp}`);
  if (o.exitCode !== 0) return blockedAll(`observer: exited ${o.exitCode}: an observer prints its observation and exits 0`);
  const checked = observationProblem(o.stdout, w.ids);
  if (checked.problem) return blockedAll(`observer: ${checked.problem}`);
  let js = null;
  try {
    js = stageJudge(repo, base, [split.judge, ...split.judgeFiles], checked.text);
    const r = runOne({ work: js.work, runner: { ...w.runner, argv: [split.judge] }, run, docker });
    return judged(w, r, "separate", { observation });
  } finally {
    if (js) removeStaging(js.dir);
  }
}

/** The note that says which mandatory cases were judged apart from the system under test. */
export function splitNote(work, split) {
  const count = (ws) => ws.reduce((n, w) => n + w.ids.length, 0);
  const sep = work.filter((w) => split.has(w.runner.id));
  const inp = work.filter((w) => !split.has(w.runner.id));
  if (!sep.length) return `judge/SUT split: none; all ${count(work)} mandatory case(s) are judged in the case process, where the product runs (R-1)`;
  return `judge/SUT split: ${count(sep)} of ${count(work)} mandatory case(s) (${sep.map((w) => w.slug).join(", ")}) are judged in a separate container that holds no candidate file, from a validated observation; ${count(inp)} (${inp.map((w) => w.slug).join(", ") || "none"}) are judged in the case process, where the product runs (R-1). A split case still trusts what the product observes: test-aware code is not detected`;
}

/**
 * @returns verdict { schemaVersion, status: PASS|FAIL|BLOCKED, baseSha, headSha, image, manifestDigest, features, reasons, notes }
 */
export function evaluate({ repo, base, head, docker = "docker", run = spawnSync, available = dockerAvailable }) {
  const v = { schemaVersion: 1, evaluator: "ai-native-trusted-acceptance/1", status: "BLOCKED", baseSha: typeof base === "string" ? base.slice(0, 64) : null, headSha: typeof head === "string" ? head.slice(0, 64) : null, image: IMAGE, manifestDigest: null, reviewSurface: null, features: [], reasons: [], notes: [] };
  let st = null;
  try {
    if (!SHA.test(String(base)) || !SHA.test(String(head))) block("base and head must be full commit SHAs");
    if (git(repo, ["cat-file", "-e", `${base}^{commit}`]) === null || git(repo, ["cat-file", "-e", `${head}^{commit}`]) === null) block("the base or head commit is not in the repository");
    const b = readBase(repo, base);
    v.manifestDigest = sha256(blob(repo, base, b.pin.manifest));
    const runners = new Map((Array.isArray(b.contract.runners) ? b.contract.runners : []).filter(isObj).map((r) => [r.id, r]));
    const work = [];
    for (const slug of b.plans) {
      const plan = json(repo, base, `specs/${slug}/acceptance/plan.json`);
      const mandatory = Array.isArray(plan?.cases) ? plan.cases.filter((c) => isObj(c) && c.mandatory === true) : [];
      if (!mandatory.length) block(`specs/${slug}: the BASE plan has no mandatory case`);
      const byRunner = new Map();
      for (const c of mandatory) { if (typeof c.id !== "string" || typeof c.runner !== "string") block(`specs/${slug}: a malformed BASE case`); byRunner.set(c.runner, [...(byRunner.get(c.runner) ?? []), c.id]); }
      for (const [id, ids] of byRunner) {
        const r = runners.get(id);
        if (!r) block(`specs/${slug}: runner ${id} is not in the BASE contract`);
        const problem = runnerProblem(r, b.pin);
        if (problem) block(`specs/${slug}: runner ${id}: ${problem}`);
        work.push({ slug, runner: r, ids });
      }
    }
    const split = readSplit(repo, base, b, new Set(runners.keys()));
    for (const w of work) {
      if (split.has(w.runner.id) && ((w.runner.cwd ?? ".") !== "." || w.runner.argv.some((a) => a.startsWith("-")))) block(`runner ${w.runner.id}: a split runner runs from the repository root with no runner flags`);
    }
    // every judge file (entrypoint and judgeFiles) is left out of the system under test's staging, and may not come
    // back as a runner configuration file or a dataset (Codex review of the split)
    const judgeOnly = new Set([...split.values()].flatMap((d) => [d.judge, ...d.judgeFiles]));
    const changed = (git(repo, ["diff", "--name-only", "-z", "--no-renames", base, head]) ?? "").split("\0").filter(Boolean);
    const configFiles = work.flatMap((w) => (Array.isArray(w.runner.configFiles) ? w.runner.configFiles : []));
    const datasets = b.plans.flatMap((slug) => (json(repo, base, `specs/${slug}/acceptance/plan.json`)?.datasets ?? []).map((d) => {
      if (!isObj(d) || d.kind !== "file" || typeof d.path !== "string") block(`specs/${slug}: a dataset that is not a committed file cannot be staged (generator datasets are not supported by the trusted evaluator)`);
      return d.path;
    }));
    for (const p of [...configFiles, ...datasets]) if (judgeOnly.has(p)) block(`${p} is a judge file of a split runner and also a runner configuration file or dataset: it would be staged with the system under test`);
    // the check name is produced by a workflow: a candidate that adds or changes workflows can post one too
    const wfs = changed.filter((p) => p.startsWith(".github/workflows/"));
    if (wfs.length) v.notes.push(`the candidate changes ${wfs.length} workflow file(s) (${wfs.join(", ")}): a reviewer must check that none posts a check named trusted-acceptance`);
    // informational: the candidate's edits of the case definitions (they change nothing that runs here)
    const defs = changed.filter((p) => p === CONTRACT || p.startsWith(`${b.pin.root}/`) || /^specs\/[^/]+\/acceptance\/plan\.json$/.test(p));
    if (defs.length) v.notes.push(`the candidate changes ${defs.length} case definition path(s) (${defs.slice(0, 5).join(", ")}): they are not used, the BASE bytes run; they become BASE only through a reviewed merge`);
    if (!available(docker)) block("Docker is not available: the trusted container cannot run (no fallback to an unisolated run)");
    st = stage(repo, base, head, b, configFiles, datasets, judgeOnly);
    v.reviewSurface = reviewSurface(repo, base, b, st.candidate);
    v.notes.unshift(surfaceNote(v.reviewSurface));
    v.notes.splice(1, 0, splitNote(work, split));
    for (const w of work) {
      v.features.push(split.has(w.runner.id)
        ? runSplit({ repo, base, w, split: split.get(w.runner.id), st, run, docker })
        : judged(w, runOne({ work: st.work, runner: w.runner, run, docker }), "in-process"));
    }
    const all = v.features.flatMap((f) => f.cases);
    const blocked = v.features.some((f) => f.reasons.length) || all.some((c) => c.result === "BLOCKED");
    v.status = blocked ? "BLOCKED" : all.some((c) => c.result === "FAIL") ? "FAIL" : "PASS";
    for (const f of v.features) for (const r of f.reasons) v.reasons.push(`${f.slug}/${f.runner}: ${r}`);
    for (const f of v.features) for (const c of f.cases) if (c.result !== "PASS") v.reasons.push(`${f.slug}/${c.id}: ${c.result}${c.reason ? ` (${c.reason})` : ""}`);
  } catch (error) {
    v.status = "BLOCKED";
    v.reasons.push(error instanceof Blocked ? error.message : `the evaluator failed: ${String(error?.message ?? error).slice(0, 300)}`);
  } finally {
    if (st) removeStaging(st.dir);
  }
  v.reasons = v.reasons.slice(0, 50);
  fitVerdict(v);
  return v;
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  const a = process.argv.slice(2);
  const opt = (n) => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : undefined; };
  const v = evaluate({ repo: resolve(opt("--repo") ?? "."), base: opt("--base"), head: opt("--head") });
  const text = `${JSON.stringify(v, null, 2)}\n`;
  if (opt("--out")) writeFileSync(opt("--out"), text);
  console.log(`trusted acceptance: ${v.status} (base ${String(v.baseSha).slice(0, 12)}, head ${String(v.headSha).slice(0, 12)}, image ${v.image})`);
  // reasons and notes may quote candidate output: workflow commands are suspended while they are printed
  const token = createHash("sha256").update(`${process.pid}:${Date.now()}:${Math.random()}`).digest("hex");
  console.log(`::stop-commands::${token}`);
  for (const n of v.notes) console.log(`note: ${n}`);
  for (const r of v.reasons) console.log(`- ${r}`);
  console.log(`::${token}::`);
  process.exitCode = v.status === "PASS" ? 0 : 1;
}

export { Blocked };
