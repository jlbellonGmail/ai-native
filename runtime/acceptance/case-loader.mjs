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
import * as nodeModule from "node:module";
const { syncBuiltinESMExports, createRequire } = nodeModule;
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
const rawRead = readFileSync;
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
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

// the loader's own file operations (its report, its digest reads) go through node's public fs, which is patched below:
// while one of them runs, the checks are off (no self-attribution, no recursion that would swallow a violation)
let busy = 0;
const record = (event, detail = {}) => { busy += 1; try { appendFileSync(report, `${JSON.stringify({ event, pid: process.pid, ...detail })}
`); } finally { busy -= 1; } };
if (typeof nodeModule.registerHooks !== "function") {
  appendFileSync(report, `${JSON.stringify({ event: "violation", pid: process.pid, message: `BASE case pinning needs synchronous module hooks (Node >= 22.15); this runtime is ${process.version}` })}\n`);
  throw new Error("AI-NATIVE PINNING: this Node runtime has no synchronous module hooks (needs >= 22.15)");
}
const { registerHooks } = nodeModule;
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
  if (rel === "") return { rel: "", pinned: false };
  if (rel.startsWith("..") || isAbsolute(rel)) return { outside: true, temp: false };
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
// a declared directory prefix covers the directory itself (a listing of it) and everything below it
const readAllowed = (rel) => readsDeclared.some((d) => (d.endsWith("/") ? rel === d.slice(0, -1) || rel.startsWith(d) : rel === d));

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
      const by = parent?.pinned ? parent.rel : pinnedInitiator();
      if (by) violation(`${by} cannot resolve ${String(specifier).slice(0, 80)}: ${String(error?.code ?? error?.message).slice(0, 80)}`);
      throw error;
    }
    if (parent === undefined) checkEntry(r.url);
    else if (parent?.pinned) checkTarget(r.url, parent.rel, specifier);
    else if (parent?.outside) {
      // a temp entry (generated by a case) reaching into the candidate's tree: the same rule as for pinned code
      const t = classify(r.url);
      if (t && !t.outside && !(t.pinned ? files.has(t.rel) : sut.has(t.rel))) violation(`a module outside the repository (${parentURL.slice(0, 100)}) loads ${t.rel}: neither pinned nor a declared SUT module`);
    } else { const by = pinnedInitiator(); if (by) checkTarget(r.url, by, specifier); } // e.g. createRequire(SUT origin) called by pinned code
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

// ---- processes ------------------------------------------------------------------------------------------------------
const require = createRequire(import.meta.url);
const cp = require("node:child_process");
const wt = require("node:worker_threads");
const fs = require("node:fs");
const rawRealpath = fs.realpathSync;
const isNode = (cmd) => typeof cmd === "string" && (cmd === process.execPath || /(^|[\\/])node(\.exe)?$/i.test(cmd));
const SHELL = /(^|[\\/])(sh|bash|zsh|dash|fish|cmd|cmd\.exe|powershell|powershell\.exe|pwsh|pwsh\.exe)$/i;
// node flags pinned code may pass to a node process it starts (the test runner's own); anything else (a preload, inline
// code, symlink preservation, a permission switch) is a violation
const NODE_ARG_ALLOW = [/^--test$/, /^--test-reporter=(tap|spec|junit|dot)$/, /^--test-name-pattern=[^\0]+$/, /^--test-timeout=\d+$/, /^--test-concurrency=\d+$/, /^--test-isolation=(process|none)$/, /^--no-warnings$/];
const PIN_IMPORT = String(PIN_ENV.NODE_OPTIONS ?? "").split(/\s+/).filter((a) => a.startsWith("--import="));
const withPin = (opts) => (opts && typeof opts === "object" && opts.env ? { ...opts, env: { ...opts.env, ...PIN_ENV } } : opts);
const absArg = (a) => { if (typeof a !== "string") return null; if (a.startsWith("file:")) { try { return fileURLToPath(a); } catch { return null; } } return isAbsolute(a) ? a : null; };

/** Checks a process start; records it when pinned code starts node (every such process must record its own start). */
function checkStart(cmd, args, opts, { shellString = false, execArgv = null } = {}) {
  const by = pinnedInitiator();
  if (!by) return;
  const o = opts && typeof opts === "object" ? opts : {};
  if (shellString || o.shell || (typeof cmd === "string" && SHELL.test(cmd))) violation(`${by} starts a shell (${String(cmd).slice(0, 60)}): its commands cannot be attributed`);
  const list = Array.isArray(args) ? args.map(String) : [];
  if (isNode(cmd) || execArgv) {
    // flags before the script are node's own; after it they are the script's arguments
    const flags = execArgv ? execArgv.map(String) : list.slice(0, Math.max(0, list.findIndex((a) => !a.startsWith("-")) === -1 ? list.length : list.findIndex((a) => !a.startsWith("-"))));
    for (const a of flags) if (!NODE_ARG_ALLOW.some((re) => re.test(a))) violation(`${by} starts node with ${a.slice(0, 60)}: only test-runner flags are allowed`);
    record("spawn", { by });
    return;
  }
  // any other executable runs outside these hooks: it must not run in, or be pointed at, the candidate's checkout
  const cwd = o.cwd ? resolve(o.cwd instanceof URL ? fileURLToPath(o.cwd) : String(o.cwd)) : process.cwd();
  if (within(repo, cwd)) violation(`${by} starts ${basename(String(cmd))} in the candidate's checkout: an external process cannot be attributed`);
  for (const a of list) { const abs = absArg(a); if (abs && within(repo, resolve(abs))) violation(`${by} starts ${basename(String(cmd))} with a path in the candidate's checkout`); }
}
for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"]) {
  const orig = cp[name];
  cp[name] = function pinnedProcess(cmd, args, opts, ...rest) {
    const argv = Array.isArray(args) ? args : [];
    const o = Array.isArray(args) ? opts : args;
    checkStart(cmd, argv, o);
    if (!isNode(cmd)) return orig.call(this, cmd, args, opts, ...rest);
    if (Array.isArray(args)) return orig.call(this, cmd, args, withPin(opts), ...rest);
    return orig.call(this, cmd, withPin(args), opts, ...rest);
  };
}
for (const name of ["exec", "execSync"]) {
  const orig = cp[name];
  cp[name] = function pinnedExec(command, ...rest) { checkStart(command, [], {}, { shellString: true }); return orig.call(this, command, ...rest); };
}
const origFork = cp.fork;
cp.fork = function pinnedFork(mod, args, opts) {
  const o = Array.isArray(args) ? opts : args;
  checkStart(process.execPath, [], o, { execArgv: o?.execArgv ?? [] });
  return Array.isArray(args) ? origFork.call(this, mod, args, withPin(opts ?? { env: process.env })) : origFork.call(this, mod, withPin(args ?? { env: process.env }));
};
const BaseWorker = wt.Worker;
wt.Worker = class PinnedWorker extends BaseWorker {
  constructor(file, opts = {}) {
    checkStart(process.execPath, [], opts, { execArgv: opts.execArgv ?? [] });
    super(file, { ...opts, execArgv: [...(opts.execArgv ?? process.execArgv), ...PIN_IMPORT], ...(opts.env && typeof opts.env === "object" ? { env: { ...opts.env, ...PIN_ENV } } : {}) });
  }
};

// ---- file access initiated by pinned code ----------------------------------------------------------------------------
const pathArg = (a) => {
  if (typeof a === "string") return a;
  if (a instanceof URL) { try { return fileURLToPath(a); } catch { return null; } }
  if (Buffer.isBuffer(a)) return a.toString();
  return null; // a file descriptor: its open was checked
};
/** One repository path (as given or resolved through links) against the closure; read = content is consumed. */
function checkPath(by, abs, what, read) {
  const c = classify(urlOf(abs));
  if (!c || c.outside) return; // the temp directory and paths outside the repository are not candidate-controlled files
  if (c.pinned || materialized.has(c.rel)) {
    const expected = c.pinned ? files.get(c.rel) : materialized.get(c.rel);
    if (!expected) { if (c.rel !== root) violation(`${by} ${what} ${c.rel}, which the BASE case manifest does not list (exact path)`); return; }
    // the bytes on disk now: the content any read API returns (whatever its encoding) comes from here
    if (read) { let b = null; try { b = rawRead(abs); } catch { b = null; } if (b && sha256(b) !== expected) violation(`${by} ${what} ${c.rel}, which differs from its BASE bytes`); }
    return;
  }
  if (sut.has(c.rel) || readAllowed(c.rel)) return;
  violation(`${by} ${what} ${c.rel || "the repository root"}: a file the candidate controls, neither pinned nor a SUT artifact the BASE manifest declares`);
}
function checkAccess(arg, what, read) {
  if (busy) return;
  busy += 1;
  try { checkAccessInner(arg, what, read); } finally { busy -= 1; }
}
function checkAccessInner(arg, what, read) {
  const by = pinnedInitiator();
  if (!by) return;
  const p = pathArg(arg);
  if (p === null) return;
  const abs = resolve(p);
  checkPath(by, abs, what, read);
  // the effective target: a link inside an allowed path may point at any other file of the checkout
  let realAbs = null;
  try { realAbs = rawRealpath(abs); } catch { realAbs = null; }
  if (realAbs && fold(realAbs) !== fold(abs)) checkPath(by, realAbs, what, read);
}
const READS = ["readFile", "readFileSync", "createReadStream", "open", "openSync", "openAsBlob", "copyFile", "copyFileSync", "cp", "cpSync", "readlink", "readlinkSync"];
const INSPECTS = ["readdir", "readdirSync", "opendir", "opendirSync", "existsSync", "statSync", "lstatSync", "stat", "lstat", "access", "accessSync"];
for (const name of [...READS, ...INSPECTS]) {
  const orig = fs[name];
  if (typeof orig !== "function") continue;
  const read = READS.includes(name);
  fs[name] = function pinnedFs(file, ...rest) { if (typeof file !== "number") checkAccess(file, read ? "reads" : "inspects", read); return orig.call(this, file, ...rest); };
}
for (const name of ["readFile", "open", "copyFile", "cp", "readlink", "readdir", "opendir", "stat", "lstat", "access"]) {
  const orig = fs.promises[name];
  if (typeof orig !== "function") continue;
  const read = ["readFile", "open", "copyFile", "cp", "readlink"].includes(name);
  fs.promises[name] = function pinnedFsP(file, ...rest) { if (typeof file !== "number") checkAccess(file, read ? "reads" : "inspects", read); return orig.call(this, file, ...rest); };
}
syncBuiltinESMExports();
