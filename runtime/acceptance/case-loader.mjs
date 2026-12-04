// R-1 (v4.1.0): the BASE-pinned case loader. The closure producer preloads it (`--import`, through NODE_OPTIONS) into
// the runner of a feature whose cases are pinned by the BASE validation contract. It enforces, at load time and for
// every module node resolves or loads under these hooks (ESM and CommonJS, static and dynamic):
//   * a file under the pinned case root is loaded only when its bytes equal the BASE case manifest digest;
//   * a module imported BY a pinned file is a node builtin, another pinned file of the manifest, or a SUT module the
//     BASE manifest declares (anything else, the temp directory included, is a violation);
//   * a module is resolved only from an origin that was itself loaded (a createRequire origin naming a file that was
//     never loaded cannot be used to load modules outside these rules);
//   * the entry module of a node process is a pinned file, a declared SUT module, or a temp-directory file
//     (fixtures generated at run time);
//   * node child processes and worker threads keep the hook (NODE_OPTIONS and the pin configuration are re-injected
//     when a caller replaces the environment or the worker execArgv).
// Run-time provenance (no static analysis): every module resolution, file read and process spawn is attributed to the
// innermost user frame of the real call stack that initiates it. When that frame is a pinned file (or the importing
// module is), the operation may touch only: pinned files (digest-verified), the BASE configuration and dataset files
// the producer materialized (digest-verified), declared SUT modules (loads) and declared SUT artifact paths (reads,
// manifest `reads`), the temp directory, or paths outside the repository. Any other repository file is a file the
// candidate controls: a violation (BLOCKED). A shell started by pinned code is a violation (its commands cannot be
// attributed).
// Repository paths are compared with their exact case against the manifest (Git paths); only the repository and temp
// containment test folds case on Windows. A violation is appended to the run's report and the load throws: the
// producer marks the runner BLOCKED. These are in-process controls: code under test that runs in the same process can
// undo them at run time (stated limit; the restricted tier is never PASS without a human, CLOSURE_NOT_ISOLATED).
// Without AI_NATIVE_PIN_CONFIG the loader refuses to run anything (fail closed).
import { registerHooks, syncBuiltinESMExports, createRequire } from "node:module";
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
const rawRead = readFileSync;
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";

const cfgFile = process.env.AI_NATIVE_PIN_CONFIG;
if (!cfgFile) throw new Error("AI-NATIVE PINNING: the case loader was preloaded without AI_NATIVE_PIN_CONFIG");
const PIN_ENV = { NODE_OPTIONS: process.env.NODE_OPTIONS, AI_NATIVE_PIN_CONFIG: cfgFile };
const cfg = JSON.parse(readFileSync(cfgFile, "utf8"));
const win = process.platform === "win32";
const fold = (p) => (win ? p.toLowerCase() : p);
// the permission tier may forbid realpath outside its read allowlist: fall back to the resolved path
const real = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
const repo = resolve(cfg.repo);
const temp = real(tmpdir());
const root = String(cfg.root).replace(/\/+$/, "");
const files = new Map(Object.entries(cfg.files ?? {}));
const sut = new Set(cfg.sut ?? []);
const readsDeclared = (cfg.reads ?? []).map(String);
const materialized = new Map(Object.entries(cfg.materialized ?? {}));
const report = cfg.report;
// the loader itself is an origin (its own createRequire below); it is loaded before its hooks exist
const loaded = new Set([import.meta.url]);

const record = (event, detail = {}) => appendFileSync(report, `${JSON.stringify({ event, pid: process.pid, ...detail })}\n`);
record("start");

const sha256 = (b) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const within = (base, p) => { const b = fold(base); const q = fold(p); return q === b || q.startsWith(b.endsWith(sep) ? b : b + sep); };

/** file URL -> { rel, pinned } inside the repository (exact case), { outside, temp } outside it, or null (non-file). */
function classify(url) {
  if (typeof url !== "string" || !url.startsWith("file:")) return null;
  let abs;
  try { abs = resolve(fileURLToPath(url)); } catch { return null; }
  if (!within(repo, abs)) return { outside: true, temp: within(temp, abs) };
  const rel = relative(repo, abs).split(sep).join("/");
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return { outside: true, temp: false };
  // pinned if under the root in any case: an exact-case mismatch then fails the manifest lookup (fail closed)
  return { rel, pinned: fold(rel) === fold(root) || fold(rel).startsWith(`${fold(root)}/`) };
}

function violation(message) {
  record("violation", { message: String(message).slice(0, 500) });
  throw new Error(`AI-NATIVE PINNING: ${message}`);
}

function checkTarget(url, parentRel, specifier) {
  if (url.startsWith("node:")) return;
  const c = classify(url);
  if (c === null) violation(`${parentRel} loads a non-file module (${String(specifier).slice(0, 80)})`);
  if (c.outside) violation(`${parentRel} loads a module outside the repository (${String(specifier).slice(0, 80)})`);
  if (c.pinned) { if (!files.has(c.rel)) violation(`${parentRel} loads ${c.rel}, which the BASE case manifest does not list (exact path)`); return; }
  if (!sut.has(c.rel)) violation(`${parentRel} loads ${c.rel}: outside the pinned case root and not a SUT module the BASE manifest declares`);
}

function checkEntry(url) {
  if (url === import.meta.url) return; // this loader, preloaded again in a worker or child
  const c = classify(url);
  if (c === null) return; // `node -e`/stdin: no module entry
  if (c.outside) { if (!c.temp) violation(`process entry outside the repository and the temp directory: ${url.slice(0, 120)}`); return; }
  if (c.pinned) { if (!files.has(c.rel)) violation(`process entry ${c.rel} is not in the BASE case manifest (exact path)`); return; }
  if (!sut.has(c.rel)) violation(`process entry ${c.rel} is neither a pinned case file nor a SUT entry the BASE manifest declares`);
}

const SELF = fileURLToPath(import.meta.url);
/** The innermost user frame of the current call stack (file URL or path), skipping node internals and this loader. */
function initiator() {
  const prep = Error.prepareStackTrace;
  const limit = Error.stackTraceLimit;
  let calls = [];
  try {
    Error.stackTraceLimit = 80;
    Error.prepareStackTrace = (_, cs) => cs;
    const holder = {};
    Error.captureStackTrace(holder, initiator);
    calls = Array.isArray(holder.stack) ? holder.stack : [];
  } finally { Error.prepareStackTrace = prep; Error.stackTraceLimit = limit; }
  for (const c of calls) {
    const f = c?.getFileName?.();
    if (!f || f.startsWith("node:")) continue;
    const abs = f.startsWith("file:") ? (() => { try { return fileURLToPath(f); } catch { return null; } })() : f;
    if (!abs || fold(resolve(abs)) === fold(SELF)) continue;
    return abs;
  }
  return null;
}
const urlOf = (abs) => `file:///${resolve(abs).split(sep).join("/").replace(/^\/+/, "")}`;
const pinnedInitiator = () => { const f = initiator(); if (!f) return null; const c = classify(urlOf(f)); return c?.pinned ? c.rel : null; };
const readAllowed = (rel) => readsDeclared.some((d) => (d.endsWith("/") ? rel.startsWith(d) : rel === d));

registerHooks({
  resolve(specifier, context, next) {
    // node resolves a process or worker entry against the working directory (a directory URL): that is an entry
    const parentURL = typeof context.parentURL === "string" && context.parentURL.endsWith("/") ? undefined : context.parentURL;
    const parent = parentURL ? classify(parentURL) : undefined;
    // an origin inside the repository that was never loaded (createRequire of an arbitrary path) is not an origin
    // any file origin that was never loaded (createRequire of an arbitrary or synthetic path) is not an origin
    if (parent && !loaded.has(parentURL)) violation(`a module was resolved from ${parent.outside ? parentURL.slice(0, 120) : parent.rel}, which was never loaded (createRequire origin)`);
    let r;
    try { r = next(specifier, context); } catch (error) {
      if (parent?.pinned) violation(`${parent.rel} cannot resolve ${String(specifier).slice(0, 80)}: ${String(error?.code ?? error?.message).slice(0, 80)}`);
      throw error;
    }
    if (parent === undefined) checkEntry(r.url);
    else if (parent?.pinned) checkTarget(r.url, parent.rel, specifier);
    else { const by = pinnedInitiator(); if (by) checkTarget(r.url, by, specifier); } // e.g. createRequire(SUT origin) called by pinned code
    return r;
  },
  load(url, context, next) {
    const c = classify(url);
    if (!c?.pinned) { loaded.add(url); return next(url, context); }
    const expected = files.get(c.rel);
    if (!expected) violation(`${c.rel} is under the pinned case root but not in the BASE case manifest (exact path)`);
    let bytes;
    try { bytes = rawRead(fileURLToPath(url)); } catch { violation(`${c.rel} cannot be read`); }
    if (sha256(bytes) !== expected) violation(`${c.rel} differs from its BASE bytes (digest mismatch)`);
    const r = next(url, context);
    // what node compiles must be the verified bytes: compare when it read the file itself, supply them otherwise
    if (r.source === undefined || r.source === null) { loaded.add(url); return { ...r, source: bytes }; }
    if (sha256(Buffer.from(r.source)) !== expected) violation(`${c.rel} changed between verification and load`);
    loaded.add(url);
    return r;
  },
});

// keep the hook in node children and workers whose caller replaces the environment or the worker execArgv
const require = createRequire(import.meta.url);
const cp = require("node:child_process");
const wt = require("node:worker_threads");
const isNode = (cmd) => typeof cmd === "string" && (cmd === process.execPath || /(^|[\\/])node(\.exe)?$/i.test(cmd));
const withPin = (opts) => (opts && typeof opts === "object" && opts.env ? { ...opts, env: { ...opts.env, ...PIN_ENV } } : opts);
for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"]) {
  const orig = cp[name];
  cp[name] = function pinned(cmd, args, opts, ...rest) {
    if (!isNode(cmd)) return orig.call(this, cmd, args, opts, ...rest);
    if (Array.isArray(args)) return orig.call(this, cmd, args, withPin(opts), ...rest);
    return orig.call(this, cmd, withPin(args), opts, ...rest);
  };
}
const origFork = cp.fork;
cp.fork = function pinnedFork(mod, args, opts) { return Array.isArray(args) ? origFork.call(this, mod, args, withPin(opts ?? { env: process.env })) : origFork.call(this, mod, withPin(args ?? { env: process.env })); };
const BaseWorker = wt.Worker;
wt.Worker = class PinnedWorker extends BaseWorker {
  constructor(file, opts = {}) {
    const execArgv = [...(opts.execArgv ?? process.execArgv), ...String(PIN_ENV.NODE_OPTIONS ?? "").split(/\s+/).filter((a) => a.startsWith("--import="))];
    super(file, { ...opts, execArgv, ...(opts.env && typeof opts.env === "object" ? { env: { ...opts.env, ...PIN_ENV } } : {}) });
  }
};
// ---- file reads initiated by pinned code ----------------------------------------------------------------------------
const fs = require("node:fs");
const pathArg = (a) => {
  if (typeof a === "string") return a;
  if (a instanceof URL) { try { return fileURLToPath(a); } catch { return null; } }
  if (Buffer.isBuffer(a)) return a.toString();
  return null; // a file descriptor: its open was checked
};
function checkRead(arg, what, content = undefined) {
  const by = pinnedInitiator();
  if (!by) return;
  const p = pathArg(arg);
  if (p === null) return;
  const c = classify(urlOf(resolve(p)));
  if (!c || c.outside) return; // the temp directory and paths outside the repository are not candidate-controlled files
  if (c.pinned) {
    if (!files.has(c.rel) && c.rel !== root) violation(`${by} ${what} ${c.rel}, which the BASE case manifest does not list (exact path)`);
    if (content !== undefined && files.has(c.rel) && sha256(content) !== files.get(c.rel)) violation(`${by} ${what} ${c.rel}, which differs from its BASE bytes`);
    return;
  }
  if (materialized.has(c.rel)) {
    if (content !== undefined && sha256(content) !== materialized.get(c.rel)) violation(`${by} ${what} ${c.rel}, which differs from its BASE bytes`);
    return;
  }
  if (sut.has(c.rel) || readAllowed(c.rel)) return;
  violation(`${by} ${what} ${c.rel}: a file the candidate controls, neither pinned nor a SUT artifact the BASE manifest declares`);
}
const bytesOf = (r) => (typeof r === "string" ? Buffer.from(r) : Buffer.isBuffer(r) ? r : null);
const origReadFileSync = fs.readFileSync;
fs.readFileSync = function pinnedReadFileSync(file, ...rest) {
  const r = origReadFileSync.call(this, file, ...rest);
  if (typeof file !== "number") checkRead(file, "reads", bytesOf(r) ?? undefined);
  return r;
};
for (const name of ["readFile", "createReadStream", "readdir", "readdirSync", "opendir", "opendirSync", "existsSync", "statSync", "lstatSync", "stat", "lstat", "access", "accessSync", "open", "openSync"]) {
  const orig = fs[name];
  if (typeof orig !== "function") continue;
  fs[name] = function pinnedFs(file, ...rest) { if (typeof file !== "number") checkRead(file, name === "readFile" || name === "createReadStream" || name.startsWith("open") ? "reads" : "inspects"); return orig.call(this, file, ...rest); };
}
for (const name of ["readFile", "readdir", "opendir", "stat", "lstat", "access", "open"]) {
  const orig = fs.promises[name];
  if (typeof orig !== "function") continue;
  fs.promises[name] = function pinnedFsP(file, ...rest) { if (typeof file !== "number") checkRead(file, name === "readFile" || name === "open" ? "reads" : "inspects"); return orig.call(this, file, ...rest); };
}

// ---- shells started by pinned code ---------------------------------------------------------------------------------
const SHELL = /(^|[\\/])(sh|bash|zsh|dash|fish|cmd|cmd\.exe|powershell|powershell\.exe|pwsh|pwsh\.exe)$/i;
const refuseShell = (cmd, opts) => {
  const by = pinnedInitiator();
  if (!by) return;
  if ((opts && typeof opts === "object" && opts.shell) || (typeof cmd === "string" && SHELL.test(cmd))) violation(`${by} starts a shell (${String(cmd).slice(0, 60)}): its commands cannot be attributed`);
};
for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"]) {
  const inner = cp[name];
  cp[name] = function provenance(cmd, args, opts, ...rest) { refuseShell(cmd, Array.isArray(args) ? opts : args); return inner.call(this, cmd, args, opts, ...rest); };
}
for (const name of ["exec", "execSync"]) {
  const inner = cp[name];
  cp[name] = function provenanceExec(command, ...rest) { refuseShell(command, { shell: true }); return inner.call(this, command, ...rest); };
}
syncBuiltinESMExports();
