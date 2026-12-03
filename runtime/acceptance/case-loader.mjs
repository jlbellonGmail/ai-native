// R-1 (v4.1.0): the BASE-pinned case loader. The closure producer preloads it (`--import`, through NODE_OPTIONS so
// every node process of the run inherits it) into a runner whose cases are pinned by the BASE validation contract.
// It enforces, at load time and for every module node loads (ESM and CommonJS, static and dynamic):
//   * a file under the pinned case root is loaded only when its bytes equal the BASE case manifest digest;
//   * a module imported BY a pinned file is a node builtin, another pinned file of the manifest, or a SUT module the
//     BASE manifest declares; anything else (a helper outside the root, a redirected specifier, a data:/http: module,
//     a package, a file the manifest does not list) is a violation;
//   * the entry module of a node process is a pinned file, a declared SUT entry, or a file outside the repository
//     under the system temp directory (fixtures generated at run time).
// A violation is appended to the run's report and the load throws: the producer marks the runner BLOCKED.
// The configuration comes from AI_NATIVE_PIN_CONFIG (a JSON file the producer writes outside the repository). Without
// it the loader refuses to run anything (fail closed).
import { registerHooks } from "node:module";
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";

const cfgFile = process.env.AI_NATIVE_PIN_CONFIG;
if (!cfgFile) throw new Error("AI-NATIVE PINNING: the case loader was preloaded without AI_NATIVE_PIN_CONFIG");
const cfg = JSON.parse(readFileSync(cfgFile, "utf8"));
const win = process.platform === "win32";
const norm = (p) => (win ? p.toLowerCase() : p);
// the producer passes the repository's real path; the permission tier may forbid realpath outside the read allowlist
const real = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
const repo = norm(resolve(cfg.repo));
const temp = norm(real(tmpdir()));
const root = norm(String(cfg.root).replace(/\/+$/, ""));
const files = new Map(Object.entries(cfg.files ?? {}));
const sut = new Set(cfg.sut ?? []);
const report = cfg.report;

const record = (event, detail = {}) => appendFileSync(report, `${JSON.stringify({ event, pid: process.pid, ...detail })}\n`);
record("start");

const sha256 = (b) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const within = (base, p) => p === base || p.startsWith(base.endsWith(sep) ? base : base + sep);

/** file URL -> { rel } inside the repository, { outside, temp } outside it, or null for a non-file URL. */
function classify(url) {
  if (typeof url !== "string" || !url.startsWith("file:")) return null;
  let abs;
  try { abs = norm(resolve(fileURLToPath(url))); } catch { return null; }
  if (!within(repo, abs)) return { outside: true, temp: within(temp, abs) };
  const rel = relative(repo, abs).split(sep).join("/");
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return { outside: true, temp: false };
  // repository paths are compared case-sensitively against the manifest (Git paths); on Windows the manifest paths
  // were recorded from Git, so the comparison uses the same lowercase form for both sides
  return { rel, pinned: rel === root || rel.startsWith(`${root}/`) };
}
const manifestHas = (rel) => (win ? [...files.keys()].some((k) => k.toLowerCase() === rel) : files.has(rel));
const digestOf = (rel) => (win ? [...files.entries()].find(([k]) => k.toLowerCase() === rel)?.[1] : files.get(rel));
const isSut = (rel) => (win ? [...sut].some((k) => k.toLowerCase() === rel) : sut.has(rel));

function violation(message) {
  record("violation", { message: String(message).slice(0, 500) });
  throw new Error(`AI-NATIVE PINNING: ${message}`);
}

function checkTarget(url, parentRel, specifier) {
  if (url.startsWith("node:")) return;
  const c = classify(url);
  if (c === null) violation(`${parentRel} loads a non-file module (${String(specifier).slice(0, 80)})`);
  if (c.outside) {
    if (!c.temp) violation(`${parentRel} loads a module outside the repository and the temp directory (${String(specifier).slice(0, 80)})`);
    return;
  }
  if (c.pinned) { if (!manifestHas(c.rel)) violation(`${parentRel} loads ${c.rel}, which the BASE case manifest does not list`); return; }
  if (!isSut(c.rel)) violation(`${parentRel} loads ${c.rel}: outside the pinned case root and not a SUT module the BASE manifest declares`);
}

function checkEntry(url) {
  const c = classify(url);
  if (c === null) return; // `node -e`/stdin: no module entry
  if (c.outside) { if (!c.temp) violation(`process entry outside the repository and the temp directory: ${url.slice(0, 120)}`); return; }
  if (c.pinned) { if (!manifestHas(c.rel)) violation(`process entry ${c.rel} is not in the BASE case manifest`); return; }
  if (!isSut(c.rel)) violation(`process entry ${c.rel} is neither a pinned case file nor a SUT entry the BASE manifest declares`);
}

registerHooks({
  resolve(specifier, context, next) {
    const parent = context.parentURL ? classify(context.parentURL) : undefined;
    let r;
    try { r = next(specifier, context); } catch (error) {
      if (parent?.pinned) violation(`${parent.rel} cannot resolve ${String(specifier).slice(0, 80)}: ${String(error?.code ?? error?.message).slice(0, 80)}`);
      throw error;
    }
    if (parent === undefined) checkEntry(r.url);
    else if (parent?.pinned) checkTarget(r.url, parent.rel, specifier);
    return r;
  },
  load(url, context, next) {
    const c = classify(url);
    if (!c?.pinned) return next(url, context);
    const expected = digestOf(c.rel);
    if (!expected) violation(`${c.rel} is under the pinned case root but not in the BASE case manifest`);
    let bytes;
    try { bytes = readFileSync(fileURLToPath(url)); } catch { violation(`${c.rel} cannot be read`); }
    if (sha256(bytes) !== expected) violation(`${c.rel} differs from its BASE bytes (digest mismatch)`);
    const r = next(url, context);
    // what node compiles must be the verified bytes: compare when it read the file itself, supply them otherwise
    if (r.source === undefined || r.source === null) return { ...r, source: bytes };
    if (sha256(typeof r.source === "string" ? Buffer.from(r.source) : Buffer.from(r.source)) !== expected) violation(`${c.rel} changed between verification and load`);
    return r;
  },
});
