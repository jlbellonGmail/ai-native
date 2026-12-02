// Residual R-1 of v4.1.0: the code that IMPLEMENTS the acceptance cases is written by the same candidate it judges.
// A candidate that weakens or deletes an assertion of an existing case, without touching the plan, the spec or the
// validation contract, would still see that case PASS. This module computes the "case implementation surface" of a
// validation contract, read as data at one revision (never executed):
//   * a runner executable that is a repository path (it runs the cases);
//   * every runner argv element that names a repository file or directory (resolved against the runner cwd), and
//     every file under such a directory;
//   * the test-support files those reach, transitively: in JavaScript every relative string literal (a superset of
//     static and dynamic imports, so comments or formatting between tokens cannot hide one); in Python the
//     `import` / `from ... import` modules that resolve to a repository file. A reached file is test support when
//     it is under an entry's directory or named as test support (*.test.*, *.spec.*, *.fixture.*, *.cases.*,
//     harness.*, conftest.py, test_*.py, or under tests/, test/, __tests__/, fixtures/). Other reached files are the
//     system under test, which the unchanged cases judge.
// The governance finding CASE_IMPLEMENTATION_CHANGED (never a silent PASS, only the human decision clears it) is
// raised for a surface file that existed at BASE and was changed or deleted, and for a file ADDED under a directory
// entry (a new conftest.py or setup file there changes how the existing cases run). A file added elsewhere is reachable
// only through a changed (so flagged) surface file or a changed runner argv/executable (a DOWNGRADE finding).
// Where the surface cannot be resolved completely (a runner with no resolvable case entry, such as bare
// `node --test` discovery or an executable outside the repository with no file argument; a computed import; the file
// bound), the finding CASE_SURFACE_UNRESOLVED is raised instead: incomplete discovery is never read as "no change".
//
// Limits (stated, not simulated): bare-specifier imports (installed packages, package.json "imports") are not
// followed; code under test that runs in the same process can still write to the runner's output (RF-31 shares the
// same limit: only the container tier and the human review of the diff address it).

const JS = /\.(?:mjs|cjs|js|ts|mts|cts)$/;
const PY = /\.py$/;
const SUPPORT_NAME = /(?:^|\/)(?:[^/]+\.(?:test|spec|fixture|cases)\.[cm]?[jt]s|harness\.[cm]?[jt]s|conftest\.py|test_[^/]+\.py|[^/]+_test\.py)$/;
const SUPPORT_DIR = /(?:^|\/)(?:tests?|__tests__|fixtures?)\//;
// every relative path literal: '...', "..." or a template literal without substitutions
const REL_LITERAL = /(["'`])(\.{1,2}\/[^"'`\r\n$]*)\1/g;
// an import or require whose argument is not a plain literal is computed: the surface cannot follow it (a variable,
// an expression, or a template literal with a substitution)
const COMPUTED = /\b(?:import|require)\s*\(\s*(?:(?!["'`)])|`[^`]*\$\{)/;
const PY_IMPORT = /^[ \t]*(?:from[ \t]+(\.*[\w.]*)[ \t]+import[ \t]+\(?[ \t]*([\w.]+(?:[ \t]*,[ \t]*[\w.]+)*)|import[ \t]+([\w.]+(?:[ \t]*,[ \t]*[\w.]+)*))/gm;
export const MAX_FILES = 2000;

/** posix-normalise `rel` against `dir` inside the repository; null when it escapes the root or is absolute. */
export function repoPath(dir, rel) {
  if (typeof rel !== "string" || !rel || rel.startsWith("/") || /^[A-Za-z]:/.test(rel) || rel.includes("\\") || rel.includes("\0")) return null;
  const parts = dir && dir !== "." ? dir.split("/").filter(Boolean) : [];
  for (const seg of rel.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") { if (!parts.length) return null; parts.pop(); } else parts.push(seg);
  }
  return parts.length ? parts.join("/") : null;
}

const dirOf = (p) => p.split("/").slice(0, -1).join("/");
// an entry at the repository root does not make the whole repository test support (only the naming rules apply)
const isSupport = (p, entryDirs) => SUPPORT_NAME.test(p) || SUPPORT_DIR.test(p) || entryDirs.some((d) => d !== "" && p.startsWith(`${d}/`));
const runnerCwd = (r) => (r.cwd === undefined || r.cwd === "." ? "" : repoPath("", String(r.cwd)) ?? "");
// the runner resolves a repository executable from the repository root, host argv from the cwd, container argv from
// /work (the repository root): both resolutions are taken (a superset never hides case code)
const bases = (cwd) => [...new Set([cwd, ""])];

/** Python module names of one file -> candidate repository paths (relative to the file, then to the runner cwd). */
function pyTargets(file, text, cwds) {
  const out = [];
  for (const m of text.matchAll(PY_IMPORT)) {
    // `from pkg import a, b`: pkg itself, and pkg.a / pkg.b (a submodule is imported that way, e.g. `from . import x`)
    const names = m[1] !== undefined
      ? [m[1], ...m[2].split(",").map((s) => s.trim().split(/\s/)[0]).filter(Boolean).map((n) => `${m[1]}${/\.$/.test(m[1]) ? "" : "."}${n}`)]
      : m[3].split(",").map((s) => s.trim());
    for (const name of names) {
      const dots = /^\.*/.exec(name)[0].length;
      const mod = name.slice(dots).split(".").filter(Boolean).join("/");
      // `from .x` is the file's package, each further dot one level up; absolute names resolve from the file's
      // directory or a runner cwd (a name that resolves nowhere is a package, not repository code)
      let up = dirOf(file);
      for (let i = 1; i < dots; i++) up = dirOf(up);
      const roots = dots ? [up] : [dirOf(file), ...cwds];
      for (const root of roots) {
        const base = mod ? (root ? `${root}/${mod}` : mod) : root;
        if (base) out.push(`${base}.py`, `${base}/__init__.py`);
      }
    }
  }
  return out;
}

/**
 * @param contract  parsed validation contract at one revision (or null)
 * @param kind      (path) => "file" | "dir" | null at that revision
 * @param read      (path) => text | null at that revision
 * @param list      (dir) => every file path under dir at that revision
 * @returns {{ files: string[], dirs: string[], unresolved: string[] }}
 */
export function caseSurfaceReport({ contract, kind, read, list }) {
  const files = new Set();
  const dirs = new Set();
  const unresolved = [];
  if (!contract || contract.__invalid || !Array.isArray(contract.runners)) return { files: [], dirs: [], unresolved: [] };
  const entries = [];
  const cwds = [];
  for (const r of contract.runners) {
    if (!r || typeof r !== "object" || !Array.isArray(r.argv)) continue;
    const cwd = runnerCwd(r);
    cwds.push(cwd);
    let resolved = 0;
    if (typeof r.executable === "string" && r.executable.includes("/")) {
      for (const b of bases(cwd)) {
        const e = repoPath(b, r.executable);
        if (e && kind(e) === "file") { files.add(e); entries.push(e); resolved++; }
      }
    }
    for (const arg of r.argv) {
      if (typeof arg !== "string" || arg.startsWith("-")) continue;
      for (const b of bases(cwd)) {
        const p = repoPath(b, arg);
        if (!p) continue;
        const k = kind(p);
        if (k === "file") { files.add(p); entries.push(p); resolved++; } else if (k === "dir") { dirs.add(p); resolved++; for (const f of list(p)) { files.add(f); entries.push(f); } }
      }
    }
    if (!resolved) unresolved.push(`runner ${typeof r.id === "string" ? r.id : "?"}: no case file or directory resolves from its executable and argv (for example bare test discovery): its case code cannot be compared with BASE`);
  }
  const entryDirs = [...new Set(entries.map(dirOf)), ...dirs];
  const queue = entries.filter((e) => JS.test(e) || PY.test(e));
  const seen = new Set(queue);
  while (queue.length) {
    if (files.size >= MAX_FILES) { unresolved.push(`the case surface exceeds ${MAX_FILES} files: discovery stopped`); break; }
    const f = queue.shift();
    const text = read(f);
    // an unreadable or oversized source cannot be scanned: its imports are unknown
    if (typeof text !== "string") { unresolved.push(`${f}: the source could not be read (missing, unreadable or over the size bound)`); continue; }
    let targets;
    if (JS.test(f)) {
      if (COMPUTED.test(text)) unresolved.push(`${f}: an import or require with a computed argument cannot be followed`);
      targets = [...text.matchAll(REL_LITERAL)].map((m) => repoPath(dirOf(f), m[2]));
    } else targets = pyTargets(f, text, cwds);
    for (const p of targets) {
      if (!p || seen.has(p)) continue;
      seen.add(p);
      if (!isSupport(p, entryDirs) || kind(p) !== "file") continue;
      files.add(p);
      if (JS.test(p) || PY.test(p)) queue.push(p);
    }
  }
  // the bound applies to the whole surface, including files listed from directory entries
  if (files.size >= MAX_FILES && !unresolved.some((u) => u.includes("exceeds"))) unresolved.push(`the case surface exceeds ${MAX_FILES} files: discovery stopped`);
  return { files: [...files].sort(), dirs: [...dirs].sort(), unresolved };
}

/** The surface files only (see caseSurfaceReport). */
export const caseSurface = (args) => caseSurfaceReport(args).files;

/** The directory entries of a contract's runners at one revision (files under them are case code). */
export const caseSurfaceDirs = (args) => caseSurfaceReport({ read: () => null, list: () => [], ...args }).dirs;

/**
 * The CASE_IMPLEMENTATION_CHANGED findings of a change.
 * @param same     (path) => byte-identical at BASE and candidate
 * @param atBase   (path) => the path exists at BASE
 * @param dirs     directory entries of the BASE and candidate contracts
 */
export function caseImplementationFindings({ baseSurface, headSurface, same, atBase, dirs = [] }) {
  const paths = [...new Set([...baseSurface, ...headSurface])].sort();
  const underDir = (p) => dirs.some((d) => p.startsWith(`${d}/`));
  return paths.filter((p) => !same(p) && (atBase(p) || underDir(p))).map((p) => ({
    kind: "CASE_IMPLEMENTATION_CHANGED",
    detail: atBase(p) ? `${p} implements acceptance cases and differs from BASE: an assertion may have been weakened or removed` : `${p} was added under a case directory and can change how the existing cases run`,
  }));
}

/** R-1 for one change: findings for changed case code, and for any part of either surface that could not be resolved. */
export function caseFindings({ baseReport, headReport, same, atBase }) {
  const out = caseImplementationFindings({ baseSurface: baseReport.files, headSurface: headReport.files, same, atBase, dirs: [...baseReport.dirs, ...headReport.dirs] });
  for (const [label, r] of [["BASE", baseReport], ["head", headReport]]) for (const u of r.unresolved) out.push({ kind: "CASE_SURFACE_UNRESOLVED", detail: `${label}: ${u}` });
  return out;
}
