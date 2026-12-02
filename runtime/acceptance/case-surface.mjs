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
// entry that exists at BASE (a new conftest.py or setup file there changes how the existing cases run; a directory the
// change creates holds a new feature's cases). A file added elsewhere is reachable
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
// Python: `from pkg import ...` always names pkg (whatever follows: names, `*`, a parenthesised list on later lines);
// the names may be submodules. `import a.b, c as d` names modules. importlib / __import__ calls are computed.
const PY_FROM_PAREN = /^[ \t]*from[ \t]+(\.*[\w.]*)[ \t]+import[ \t]*\(([^)]*)\)/gm;
const PY_FROM = /^[ \t]*from[ \t]+(\.*[\w.]*)[ \t]+import\b([^\r\n]*)/gm;
const PY_IMPORT = /^[ \t]*import[ \t]+([^\r\n#;]+)/gm;
const PY_DYNAMIC = /\b(?:importlib\s*\.\s*import_module|__import__)\s*\(/;

// JavaScript: every `import(` / `require(` call (comments allowed between tokens) must take ONE plain string literal
// as its first argument (a template literal without substitution included); anything else is computed
function skipTrivia(t, i) {
  for (;;) {
    while (i < t.length && /\s/.test(t[i])) i++;
    if (t.startsWith("//", i)) { const n = t.indexOf("\n", i); i = n < 0 ? t.length : n; continue; }
    if (t.startsWith("/*", i)) { const n = t.indexOf("*/", i + 2); i = n < 0 ? t.length : n + 2; continue; }
    return i;
  }
}
function literalEnd(t, i) {
  const q = t[i];
  for (let j = i + 1; j < t.length; j++) {
    const c = t[j];
    if (c === "\\") { j++; continue; }
    if (q === "`" && c === "$" && t[j + 1] === "{") return -1;
    if (c === q) return j + 1;
    if (q !== "`" && (c === "\n" || c === "\r")) return -1;
  }
  return -1;
}
/** Does a JavaScript source call import() or require() with anything but one plain string literal? */
export function hasComputedImport(text) {
  for (const m of String(text).matchAll(/\b(?:import|require)\b/g)) {
    // a property (`x.require`) is not the loader, except Node's `module.require`
    if (m.index > 0 && text[m.index - 1] === "." && !/\bmodule\s*\.\s*$/.test(text.slice(Math.max(0, m.index - 40), m.index))) continue;
    let i = skipTrivia(text, m.index + m[0].length);
    if (text[i] !== "(") continue; // a static import, import.meta, require.resolve(...): literals are scanned anyway
    i = skipTrivia(text, i + 1);
    if (i >= text.length || !"\"'`".includes(text[i])) return true;
    const end = literalEnd(text, i);
    if (end < 0) return true;
    const k = skipTrivia(text, end);
    if (text[k] !== ")" && text[k] !== ",") return true; // "./a" + x, "./a".concat(x)
  }
  return false;
}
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
// exactly as the runner resolves them (runtime/acceptance/runner.mjs): a repository executable from the repository
// root; host argv from the cwd; container argv from /work, the repository root (docker -w /work)

/** Python module names of one file -> candidate repository paths (relative to the file, then to the runner cwd). */
// comments inside a parenthesised list are dropped before splitting, so one cannot hide the next name
const pyNames = (list) => String(list).replace(/#[^\r\n]*/g, "").split(",").map((x) => x.trim().split(/\s+/)[0].replace(/[()]/g, "")).filter((n) => /^[\w.]+$/.test(n));
const subName = (pkg, n) => `${pkg}${/\.$/.test(pkg) || !pkg ? "" : "."}${n}`;
function pyTargets(file, text, cwds) {
  const out = [];
  const names = [];
  // `from pkg import a, b`: pkg itself, and pkg.a / pkg.b (a submodule is imported that way, e.g. `from . import x`)
  for (const m of text.matchAll(PY_FROM)) names.push(m[1], ...pyNames(m[2]).map((n) => subName(m[1], n)));
  for (const m of text.matchAll(PY_FROM_PAREN)) names.push(m[1], ...pyNames(m[2]).map((n) => subName(m[1], n)));
  for (const m of text.matchAll(PY_IMPORT)) names.push(...pyNames(m[1]));
  for (const name of [...new Set(names)].filter(Boolean)) {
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
    cwds.push(r.isolation === "container" ? "" : cwd);
    let resolved = 0;
    if (typeof r.executable === "string" && r.executable.includes("/")) {
      const e = repoPath("", r.executable);
      if (e && kind(e) === "file") { files.add(e); entries.push(e); resolved++; }
    }
    const argBase = r.isolation === "container" ? "" : cwd;
    for (const arg of r.argv) {
      if (typeof arg !== "string" || arg.startsWith("-")) continue;
      const p = repoPath(argBase, arg);
      if (!p) continue;
      const k = kind(p);
      if (k === "file") { files.add(p); entries.push(p); resolved++; } else if (k === "dir") {
        dirs.add(p);
        resolved++;
        // a listing that fails, or that is over the bound, is unresolved: never an empty directory
        const listed = list(p);
        if (!Array.isArray(listed)) { unresolved.push(`${p}: the case directory could not be listed`); continue; }
        // unique paths only: overlapping directory entries do not count twice
        if (files.size + listed.filter((x) => !files.has(x)).length > MAX_FILES) { unresolved.push(`the case surface exceeds ${MAX_FILES} files: discovery stopped`); continue; }
        for (const f of listed) { files.add(f); entries.push(f); }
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
      if (hasComputedImport(text)) unresolved.push(`${f}: an import or require with a computed argument cannot be followed`);
      targets = [...text.matchAll(REL_LITERAL)].map((m) => repoPath(dirOf(f), m[2]));
    } else {
      if (PY_DYNAMIC.test(text)) unresolved.push(`${f}: an importlib or __import__ call with a computed argument cannot be followed`);
      for (const m of text.matchAll(/^[ \t]*from[ \t]+(\.*[\w.]*)[ \t]+import[ \t]*\*/gm)) {
        const pkg = pyTargets(f, `from ${m[1]} import x`, cwds).filter((t) => t.endsWith("/__init__.py") && !t.endsWith("/x/__init__.py") && kind(t) === "file");
        if (pkg.length) unresolved.push(`${f}: \`from ${m[1]} import *\` loads the package's __all__ submodules, which cannot be followed`);
      }
      targets = pyTargets(f, text, cwds);
    }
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
  // additions count only under a case directory that already exists at BASE (a new conftest.py there changes how the
  // existing cases run); a directory the change itself creates holds a new feature's cases, not a weakened existing one
  // (found by the GI pilot on 95b9cd1)
  const out = caseImplementationFindings({ baseSurface: baseReport.files, headSurface: headReport.files, same, atBase, dirs: baseReport.dirs });
  for (const [label, r] of [["BASE", baseReport], ["head", headReport]]) for (const u of r.unresolved) out.push({ kind: "CASE_SURFACE_UNRESOLVED", detail: `${label}: ${u}` });
  return out;
}
