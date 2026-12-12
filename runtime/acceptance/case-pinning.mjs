// R-1 (v4.1.0): cases pinned by BASE. The validation contract of the protected branch (BASE) names the case root, its
// manifest and the platform loader:
//   "casePinning": { "root": "acceptance/cases", "manifest": "acceptance/cases/manifest.json", "loader": "ai-native-case-loader/1" }
// The manifest lists EVERY file under the root with its sha256, and the SUT modules pinned files may load:
//   { "schemaVersion": 1, "files": { "acceptance/cases/x.cases.mjs": "sha256:..." }, "sut": ["runtime/x.mjs"] }
// For a feature whose plan exists at BASE, the CI closure runs the BASE plan's mandatory cases with the BASE contract's
// runners, from the BASE bytes of the whole root (written over the candidate's root from Git objects), with the
// loader preloaded into every node process (case-loader.mjs). The candidate is the system under test: what it does to
// its own copy of the root, the manifest, the plan or the contract does not change the bytes the verdict runs. The
// trusted analyzer checks the run declares the BASE manifest digest, the BASE SHA, the platform loader and no loader
// violation; anything else is BLOCKED. A feature without BASE-pinned cases is a governance finding, never a PASS.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { normalizeRepoPath } from "./manifest.mjs";

export const PIN_LOADER_ID = "ai-native-case-loader/1";
export const CONTRACT_PATH = "acceptance/validation-contract.json";
export const LOADER_FILE = fileURLToPath(new URL("./case-loader.mjs", import.meta.url));
export const MAX_PINNED_FILES = 2000;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const sha256 = (b) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const gitDirSegment = (p) => String(p).split("/").some((s) => s.toLowerCase() === ".git");
const cleanRepoPath = (p) => typeof p === "string" && p.length > 0 && p.length <= 400 && normalizeRepoPath(p) === p && !p.endsWith("/") && !gitDirSegment(p);
const under = (root, p) => p.startsWith(`${root}/`);
// one descriptor: a regular file read without following a link, or null (no check-then-read race, CodeQL #63/#64)
function readRegular(abs) {
  let fd;
  try { fd = openSync(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); } catch { return null; }
  try { return fstatSync(fd).isFile() ? readFileSync(fd) : null; } catch { return null; } finally { closeSync(fd); }
}

/** The digest of the loader this platform ships (the analyzer compares the run's declared loader against its own). */
export const loaderDigest = () => sha256(readFileSync(LOADER_FILE));

/** Structural rules of contract.casePinning (absent is valid: the contract then pins nothing). */
export function pinningErrors(p) {
  if (p === undefined) return [];
  if (!isObj(p)) return ["casePinning must be an object"];
  const errors = [];
  if (!cleanRepoPath(p.root) || p.root === ".") errors.push("casePinning.root must be a normalized repository directory (no '..', no trailing '/', not the git directory)");
  if (p.manifest !== `${p.root}/manifest.json`) errors.push("casePinning.manifest must be <root>/manifest.json");
  if (p.loader !== PIN_LOADER_ID) errors.push(`casePinning.loader must be '${PIN_LOADER_ID}' (the loader this platform ships)`);
  return errors;
}

/** Rules of the case manifest against its pinning. */
export function caseManifestErrors(m, pinning) {
  if (!isObj(m)) return ["the case manifest must be a JSON object"];
  const errors = [];
  if (m.schemaVersion !== 1) errors.push("the case manifest schemaVersion must be 1");
  if (!isObj(m.files) || Object.keys(m.files).length === 0) errors.push("the case manifest lists no files");
  else {
    const keys = Object.keys(m.files);
    if (keys.length > MAX_PINNED_FILES) errors.push(`the case manifest lists more than ${MAX_PINNED_FILES} files`);
    for (const k of keys) {
      if (!cleanRepoPath(k) || !under(pinning.root, k)) errors.push(`case manifest entry '${String(k).slice(0, 80)}' is not a normalized path under ${pinning.root}/`);
      else if (k === pinning.manifest) errors.push("the case manifest lists itself");
      if (typeof m.files[k] !== "string" || !DIGEST.test(m.files[k])) errors.push(`case manifest entry '${String(k).slice(0, 80)}' has no sha256 digest`);
    }
  }
  if (!Array.isArray(m.sut)) errors.push("the case manifest has no sut list");
  else {
    if (new Set(m.sut).size !== m.sut.length) errors.push("the case manifest sut list has duplicates");
    for (const s of m.sut) {
      if (!cleanRepoPath(s)) errors.push(`case manifest sut entry '${String(s).slice(0, 80)}' is not a normalized repository file path`);
      else if (s === pinning.root || under(pinning.root, s)) errors.push(`case manifest sut entry ${s} is inside the pinned root (pinned files are never SUT)`);
    }
  }
  // reads: the SUT artifact paths pinned code may read as data (a directory prefix ends with "/"); everything else of the
  // candidate's tree it reads is a violation at run time (case-loader.mjs)
  if (m.reads !== undefined) {
    if (!Array.isArray(m.reads)) errors.push("the case manifest reads list is not an array");
    else for (const r of m.reads) {
      const bare = typeof r === "string" && r.endsWith("/") ? r.slice(0, -1) : r;
      if (!cleanRepoPath(bare) || /[*?[\]]/.test(String(r))) errors.push(`case manifest reads entry '${String(r).slice(0, 80)}' is not a normalized repository path or directory prefix`);
      else if (bare === pinning.root || under(pinning.root, bare) || under(bare, pinning.root)) errors.push(`case manifest reads entry ${r} overlaps the pinned root`);
    }
  }
  const extra = Object.keys(m).filter((k) => !["schemaVersion", "files", "sut", "reads"].includes(k));
  if (extra.length) errors.push(`the case manifest has unknown keys: ${extra.join(", ")}`);
  return errors;
}

/** Builds the manifest of a working tree's case root (the generator; the result is reviewed and committed). */
export function buildCaseManifest(project, pinning, sut, reads = []) {
  const rootAbs = join(project, ...pinning.root.split("/"));
  const files = {};
  const walk = (abs, rel) => {
    for (const d of readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = `${rel}/${d.name}`;
      const st = lstatSync(join(abs, d.name));
      if (st.isSymbolicLink()) throw new Error(`${r} is a symlink: a pinned case root holds regular files only`);
      if (st.isDirectory()) walk(join(abs, d.name), r);
      else if (st.isFile()) { if (r !== pinning.manifest) files[r] = sha256(readFileSync(join(abs, d.name))); }
      else throw new Error(`${r} is not a regular file`);
    }
  };
  walk(rootAbs, pinning.root);
  return { schemaVersion: 1, files, sut: [...new Set(sut)].sort(), reads: [...new Set(reads)].sort() };
}

export const manifestText = (m) => `${JSON.stringify(m, null, 2)}\n`;

const git = (repo, args, opts = {}) => execFileSync("git", args, { cwd: repo, stdio: ["ignore", "pipe", "ignore"], maxBuffer: MAX_FILE_BYTES + 1024, ...opts });
function blobAt(repo, sha, path, { regular = false } = {}) {
  try {
    // a symlink or submodule at BASE is never materialized as a regular file holding the link target's name
    if (regular) {
      const e = /^(\d+) (\w+) /.exec(git(repo, ["ls-tree", sha, "--", path], { encoding: "utf8" }));
      if (e && !(e[2] === "blob" && (e[1] === "100644" || e[1] === "100755"))) return { notRegular: true };
    }
    const size = Number(git(repo, ["cat-file", "-s", `${sha}:${path}`], { encoding: "utf8" }).trim());
    if (!Number.isFinite(size) || size > MAX_FILE_BYTES) return { tooLarge: true };
    return { bytes: git(repo, ["cat-file", "blob", `${sha}:${path}`]) };
  } catch { return { absent: true }; }
}

/**
 * The pinned closure of one revision, read ONLY from Git objects: { status: "PINNED", contract, pinning, manifest,
 * manifestDigest, files: Map(path -> Buffer), manifestBytes } | { status: "UNPINNED" | "ABSENT" | "INVALID", reasons }.
 * The tree under the root must hold exactly the manifest's files (regular blobs, no symlink or submodule) with exactly
 * its digests.
 */
export function pinnedClosureAt(repo, sha) {
  const c = blobAt(repo, sha, CONTRACT_PATH);
  if (c.absent) return { status: "ABSENT", reasons: [`no validation contract at ${String(sha).slice(0, 12)}`] };
  if (c.tooLarge) return { status: "INVALID", reasons: ["the validation contract exceeds the size bound"] };
  let contract;
  try { contract = JSON.parse(c.bytes.toString("utf8")); } catch { return { status: "INVALID", reasons: ["the validation contract is not valid JSON"] }; }
  if (!isObj(contract)) return { status: "INVALID", reasons: ["the validation contract is not an object"] };
  if (contract.casePinning === undefined) return { status: "UNPINNED", contract, reasons: ["the validation contract pins no cases (no casePinning)"] };
  const pinning = contract.casePinning;
  const pe = pinningErrors(pinning);
  if (pe.length) return { status: "INVALID", reasons: pe };
  const mb = blobAt(repo, sha, pinning.manifest);
  if (!mb.bytes) return { status: "INVALID", reasons: [`the case manifest ${pinning.manifest} is ${mb.tooLarge ? "over the size bound" : "absent"}`] };
  let manifest;
  try { manifest = JSON.parse(mb.bytes.toString("utf8")); } catch { return { status: "INVALID", reasons: ["the case manifest is not valid JSON"] }; }
  const me = caseManifestErrors(manifest, pinning);
  if (me.length) return { status: "INVALID", reasons: me.slice(0, 10) };
  let entries;
  try {
    entries = git(repo, ["ls-tree", "-r", "-z", "--full-tree", sha, "--", pinning.root], { encoding: "utf8" }).split("\0").filter(Boolean)
      .map((e) => /^(\d+) (\w+) [0-9a-f]+\t(.*)$/s.exec(e));
  } catch { return { status: "INVALID", reasons: ["the case root could not be listed"] }; }
  const reasons = [];
  const listed = new Set();
  for (const m of entries) {
    if (!m) { reasons.push("an unreadable tree entry under the case root"); continue; }
    if (!(m[2] === "blob" && (m[1] === "100644" || m[1] === "100755"))) { reasons.push(`${m[3]} under the case root is a symlink or submodule`); continue; }
    if (m[3] !== pinning.manifest) listed.add(m[3]);
  }
  for (const p of listed) if (!Object.hasOwn(manifest.files, p)) reasons.push(`${p} is under the case root but not in the case manifest`);
  const files = new Map();
  for (const [p, d] of Object.entries(manifest.files)) {
    if (!listed.has(p)) { reasons.push(`${p} is in the case manifest but not in the tree`); continue; }
    const b = blobAt(repo, sha, p);
    if (!b.bytes) { reasons.push(`${p} cannot be read (${b.tooLarge ? "size bound" : "absent"})`); continue; }
    if (sha256(b.bytes) !== d) { reasons.push(`${p} differs from its manifest digest`); continue; }
    files.set(p, b.bytes);
  }
  if (reasons.length) return { status: "INVALID", reasons: reasons.slice(0, 10) };
  return { status: "PINNED", contract, pinning, manifest, manifestBytes: mb.bytes, manifestDigest: sha256(mb.bytes), files };
}

/**
 * Writes the BASE bytes of the pinned root over the candidate's working tree (the candidate's files, extra files and
 * links under the root are removed first) and the BASE bytes of the given configuration files. Refuses a root whose
 * location resolves elsewhere (a symlinked parent). @returns {{ ok, reasons, configDiffers: string[] }}
 */
// a symlinked ancestor would redirect the removal and the writes outside the repository: refused before any write
function symlinkedAncestor(real, rel) {
  const segs = rel.split("/");
  for (let i = 1; i < segs.length; i++) {
    const abs = join(real, ...segs.slice(0, i));
    let st;
    try { st = lstatSync(abs); } catch { return null; }
    if (st.isSymbolicLink()) return segs.slice(0, i).join("/");
  }
  return null;
}

export function materializePinned(project, closure, sha, configFiles = []) {
  const real = realpathSync(project);
  for (const rel of [closure.pinning.root, ...configFiles.filter(cleanRepoPath)]) {
    const link = symlinkedAncestor(real, rel);
    if (link) return { ok: false, reasons: [`${link} is a symlink: the pinned files would be written outside the repository`], configDiffers: [] };
  }
  const rootAbs = join(real, ...closure.pinning.root.split("/"));
  rmSync(rootAbs, { recursive: true, force: true });
  const write = (rel, bytes) => {
    const abs = join(real, ...rel.split("/"));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, bytes);
  };
  for (const [rel, bytes] of closure.files) write(rel, bytes);
  write(closure.pinning.manifest, closure.manifestBytes);
  // the root must be where the repository says it is (no symlinked ancestor redirecting the writes or the loads)
  // Windows paths are case-insensitive: compare folded there (an ancestor spelled in another case is the same path)
  const same = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (!same(realpathSync(rootAbs), resolve(rootAbs))) return { ok: false, reasons: ["the pinned case root resolves outside its repository location (symlinked parent)"], configDiffers: [] };
  const configDiffers = [];
  const materialized = {};
  for (const p of [...new Set(configFiles)].sort()) {
    if (!cleanRepoPath(p)) return { ok: false, reasons: [`configuration file ${String(p).slice(0, 80)} is not a normalized repository path`], configDiffers };
    const abs = join(real, ...p.split("/"));
    const b = blobAt(real, sha, p, { regular: true });
    if (b.notRegular) return { ok: false, reasons: [`configuration or dataset file ${p} is a symlink or submodule at BASE`], configDiffers };
    if (b.tooLarge) return { ok: false, reasons: [`configuration file ${p} exceeds the size bound at BASE`], configDiffers };
    const cur = readRegular(abs);
    // absent at BASE: whatever the candidate put there is removed (a non-file entry too)
    if (b.absent) { if (cur !== null) configDiffers.push(p); rmSync(abs, { recursive: true, force: true }); continue; }
    if (cur === null || !cur.equals(b.bytes)) { configDiffers.push(p); rmSync(abs, { recursive: true, force: true }); write(p, b.bytes); }
    materialized[p] = sha256(b.bytes);
  }
  return { ok: true, reasons: [], configDiffers, materialized };
}

export const PINNABLE_TIERS = new Set(["restricted", "node-permission"]);

/**
 * R-1 selection: the established features whose BASE-pinned cases depend on a changed path (the pinned root, a declared
 * SUT module or a declared SUT artifact path). A change to anything the pinned tests touch re-runs them.
 */
export function pinnedSelection(repo, sha, changed, established) {
  if (!established.length || !changed.length) return [];
  const c = pinnedClosureAt(repo, sha);
  if (c.status !== "PINNED") return [];
  const rootDir = `${c.pinning.root}/`;
  const sutSet = new Set(c.manifest.sut);
  const reads = (c.manifest.reads ?? []).map(String);
  const hit = changed.some((p) => p.startsWith(rootDir) || sutSet.has(p) || reads.some((r) => (r.endsWith("/") ? p.startsWith(r) : p === r)));
  return hit ? [...established] : [];
}

/** The loader report of one run: { starts, violations: string[] } (unreadable = no start, which is BLOCKED). */
export function readPinReport(file) {
  let text = "";
  try { text = readFileSync(file, "utf8"); } catch { return { starts: 0, violations: [] }; }
  let starts = 0;
  let spawns = 0;
  const violations = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch { violations.push("unparseable loader report line"); continue; }
    if (r?.event === "start") starts += 1;
    else if (r?.event === "spawn") spawns += 1;
    else if (r?.event === "violation") violations.push(String(r.message ?? "violation").slice(0, 300));
    else violations.push("unknown loader report event");
  }
  return { starts, spawns, violations };
}

/**
 * Producer side: runs the BASE plan's mandatory cases of one established feature from the materialized BASE root.
 * Writes `<rawDir>/<runner>.out|.json` like the unpinned closure, with `pinned` metadata, and reports each runner
 * through `onRaw` (the job-log anchor). `run` is the governed runner (runner.mjs runRunner).
 */
export async function runPinnedFeature({ project, slug, sha, closure, configDiffers = [], materialized = {}, rawDir, onRaw, run }) {
  const planBlob = blobAt(project, sha, `specs/${slug}/acceptance/plan.json`);
  let plan = null;
  try { plan = planBlob.bytes ? JSON.parse(planBlob.bytes.toString("utf8")) : null; } catch { plan = null; }
  const runners = new Map((Array.isArray(closure.contract.runners) ? closure.contract.runners : []).map((r) => [r.id, r]));
  const mandatory = Array.isArray(plan?.cases) ? plan.cases.filter((c) => c?.mandatory) : [];
  const out = [];
  const loader = loaderDigest();
  for (const runnerId of [...new Set(mandatory.map((c) => c.runner))].sort()) {
    const runner = runners.get(runnerId);
    const pinned = { base: sha, manifest: closure.manifestDigest, loaderId: PIN_LOADER_ID, loader, violations: 0, starts: 0, configDiffers };
    let meta;
    let stdout = "";
    if (!runner || runner.executable !== "node" || !PINNABLE_TIERS.has(runner.isolation)) {
      meta = { runnerId, status: "BLOCKED", exitCode: null, tier: runner?.isolation ?? null, isolated: false, outputDigest: null, pinned,
        reasons: [!runner ? `runner ${runnerId} is not in the BASE validation contract` : "BASE pinning supports node runners at the restricted or node-permission tier only (BLOCKED, never run unpinned)"] };
    } else {
      const outDir = mkdtempSync(join(tmpdir(), `ai-pin-${runnerId}-`));
      const report = join(outDir, "pin-report.jsonl");
      const config = join(outDir, "pin-config.json");
      writeFileSync(config, JSON.stringify({ repo: realpathSync(project), root: closure.pinning.root, files: Object.fromEntries([...closure.files].map(([p, b]) => [p, sha256(b)])), sut: closure.manifest.sut, reads: closure.manifest.reads ?? [], materialized, report }));
      const minTier = mandatory.filter((c) => c.runner === runnerId).map((c) => c.minTier ?? "restricted").includes("node-permission") ? "node-permission" : "restricted";
      const r = await run({ root: project, runner, outDir, minTier, pin: { loaderUrl: pathToFileURL(LOADER_FILE).href, loaderPath: LOADER_FILE, config } });
      const rep = readPinReport(report);
      pinned.starts = rep.starts;
      pinned.violations = rep.violations.length;
      stdout = r.stdout ?? "";
      let status = r.status;
      let reasons = r.reasons ?? [];
      if (status === "RAN" && rep.violations.length) { status = "BLOCKED"; reasons = [`pinned closure violation: ${rep.violations[0]}`]; }
      else if (status === "RAN" && rep.starts === 0) { status = "BLOCKED"; reasons = ["the pinned run has no loader start record: the BASE loader did not run"]; }
      // every node process or worker the run started must have started the loader too
      else if (status === "RAN" && rep.starts < rep.spawns + 1) { status = "BLOCKED"; reasons = [`${rep.spawns + 1 - rep.starts} node process(es) or worker(s) of the pinned run started without the case loader`]; }
      meta = { runnerId, status, exitCode: r.exitCode ?? null, tier: r.tier ?? runner.isolation, isolated: Boolean(r.isolated), reasons, outputDigest: stdout ? sha256(stdout) : null, pinned };
      rmSync(outDir, { recursive: true, force: true });
    }
    if (onRaw) onRaw({ runnerId, outputDigest: meta.outputDigest, status: meta.status, exitCode: meta.exitCode, tier: meta.tier, pinned: anchorPinned(meta.pinned) });
    if (rawDir) {
      mkdirSync(rawDir, { recursive: true });
      writeFileSync(join(rawDir, `${runnerId}.out`), stdout);
      writeFileSync(join(rawDir, `${runnerId}.json`), `${JSON.stringify(meta)}\n`);
    }
    out.push(meta);
  }
  return { slug, runners: out, planFound: Boolean(plan) };
}

/** The pinned fields the job-log anchor carries (the artifact metadata must equal them). */
export const anchorPinned = (p) => ({ base: p.base, manifest: p.manifest, loader: p.loader, violations: p.violations, starts: p.starts });

/**
 * Analyzer side: why a pinned runner's metadata cannot stand, or null. `expected` = { base, manifestDigest }.
 * The loader digest is compared separately (a candidate that changes the loader is a human finding, not a block).
 */
export function pinnedMetaProblem(meta, anchor, expected) {
  const p = meta?.pinned;
  if (!isObj(p)) return "the closure ran this BASE-pinned feature without pinning metadata";
  if (p.base !== expected.base) return `the closure pinned the cases of ${String(p.base).slice(0, 12)}, not of the evaluated BASE ${expected.base.slice(0, 12)}`;
  if (p.manifest !== expected.manifestDigest) return "the closure ran a case manifest other than the BASE manifest";
  if (p.loaderId !== PIN_LOADER_ID || typeof p.loader !== "string" || !DIGEST.test(p.loader)) return "the closure declares no platform case loader";
  if (!Number.isInteger(p.violations) || p.violations !== 0) return `the pinned run recorded a loader violation${Array.isArray(meta.reasons) && meta.reasons[0] ? ` (${String(meta.reasons[0]).slice(0, 240)})` : ""}`;
  if (!Number.isInteger(p.starts) || p.starts < 1) return "the pinned run has no loader start record";
  const a = anchor?.pinned;
  if (!isObj(a) || a.base !== p.base || a.manifest !== p.manifest || a.loader !== p.loader || a.violations !== p.violations || a.starts !== p.starts) return "the pinning metadata in the artifact differs from the record anchored in the producing job log";
  return null;
}

/**
 * R-1: CASE_DEFINITION_CHANGED for every changed path under the BASE or candidate pinned root (manifest included), a
 * changed casePinning, and a changed plan of a feature established at a pinning BASE. Pure: paths and parsed data.
 */
export function caseDefinitionFindings({ changed, baseContract, headContract, establishedAtBase = [] }) {
  const pin = (c) => (c && !c.__invalid && c.casePinning && typeof c.casePinning === "object" ? c.casePinning : null);
  const bp = pin(baseContract);
  const hp = pin(headContract);
  const roots = [...new Set([bp?.root, hp?.root].filter((r) => typeof r === "string" && r))];
  const out = [];
  const paths = changed.filter((p) => roots.some((r) => p === r || p.startsWith(`${r}/`)));
  for (const p of paths.slice(0, 20)) out.push({ kind: "CASE_DEFINITION_CHANGED", detail: `${p}: a pinned case file; a BASE-pinned closure runs the BASE bytes, and the change becomes the BASE of the next verdict` });
  if (paths.length > 20) out.push({ kind: "CASE_DEFINITION_CHANGED", detail: `${paths.length - 20} more changed path(s) under the pinned case root` });
  if (JSON.stringify(bp) !== JSON.stringify(hp)) out.push({ kind: "CASE_DEFINITION_CHANGED", detail: "acceptance/validation-contract.json: casePinning differs from BASE" });
  if (bp) for (const s of establishedAtBase) if (changed.includes(`specs/${s}/acceptance/plan.json`)) out.push({ kind: "CASE_DEFINITION_CHANGED", slug: s, detail: `specs/${s}/acceptance/plan.json: the plan of a BASE-pinned feature (a pinned closure runs the BASE plan)` });
  // the spec too: a pinned closure judges the BASE spec, so a changed criterion is not proven by this verdict
  if (bp) for (const s of establishedAtBase) if (changed.includes(`specs/${s}/spec.md`)) out.push({ kind: "CASE_DEFINITION_CHANGED", slug: s, detail: `specs/${s}/spec.md: the spec of a BASE-pinned feature (a pinned closure judges the BASE spec; a changed criterion is proven only when it becomes the BASE)` });
  return out;
}

// Generator CLI (the result is reviewed and committed; the BASE copy is what pins):
//   node runtime/acceptance/case-pinning.mjs --write <project>   recompute the file digests, keep the declared sut list
//   node runtime/acceptance/case-pinning.mjs --check <project>   exit 1 when the committed manifest is not current
if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  const [mode, dir = "."] = process.argv.slice(2);
  const project = resolve(dir);
  const contract = JSON.parse(readFileSync(join(project, CONTRACT_PATH), "utf8"));
  const pe = pinningErrors(contract.casePinning);
  if (contract.casePinning === undefined || pe.length) { console.error(`no valid casePinning: ${pe.join("; ") || "absent"}`); process.exit(1); }
  const file = join(project, ...contract.casePinning.manifest.split("/"));
  const currentBytes = readRegular(file);
  const current = currentBytes ? JSON.parse(currentBytes.toString("utf8")) : { sut: [] };
  const next = buildCaseManifest(project, contract.casePinning, current.sut ?? [], current.reads ?? []);
  const errors = caseManifestErrors(next, contract.casePinning);
  if (errors.length) { console.error(errors.join("\n")); process.exit(1); }
  if (mode === "--write") { writeFileSync(file, manifestText(next)); console.log(`${contract.casePinning.manifest}: ${Object.keys(next.files).length} files, ${next.sut.length} SUT modules`); }
  else if (mode === "--check") {
    const ok = currentBytes !== null && currentBytes.toString("utf8") === manifestText(next);
    console.log(ok ? "case manifest is current" : `${contract.casePinning.manifest} is not current: run --write and review the diff`);
    process.exit(ok ? 0 : 1);
  } else { console.error("usage: case-pinning.mjs --write|--check <project>"); process.exit(2); }
}
