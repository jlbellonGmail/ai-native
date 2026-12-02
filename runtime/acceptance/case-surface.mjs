// Residual R-1 of v4.1.0: the code that IMPLEMENTS the acceptance cases is written by the same candidate it judges.
// A candidate that weakens or deletes an assertion of an existing case, without touching the plan, the spec or the
// validation contract, would still see that case PASS. This module computes the "case implementation surface" of a
// validation contract, read as data at one revision (never executed):
//   * every runner argv element that names a repository file or directory (resolved against the runner cwd);
//   * for a directory entry, every file under it;
//   * for a JavaScript entry, its transitive relative imports that are test support: under the directory of an entry,
//     or named as test support (*.test.*, *.spec.*, *.fixture.*, *.cases.*, harness.*, or under tests/, test/,
//     __tests__/, fixtures/). Imports outside that set are the system under test, which the unchanged cases judge.
// The governance finding CASE_IMPLEMENTATION_CHANGED (never a silent PASS, only the human decision clears it) is
// raised for a surface file that existed at BASE and was changed or deleted, and for a file ADDED under a directory
// entry (a new conftest.py or setup file there changes how the existing cases run). A file added elsewhere cannot
// weaken an existing case on its own: it is reachable only through an import from a changed (so flagged) file, or
// through a changed runner argv (RUNNER_ARGV_CHANGED). A new feature's new case files are therefore not a finding.
//
// Limits (stated, not simulated): bare-specifier imports (installed packages, package.json "imports") are not
// followed; code under test that runs in the same process can still write to the runner's output (RF-31 shares the
// same limit: only the container tier and the human review of the diff address it).

const JS = /\.(?:mjs|cjs|js|ts|mts|cts)$/;
const SUPPORT_NAME = /(?:^|\/)(?:[^/]+\.(?:test|spec|fixture|cases)\.[cm]?[jt]s|harness\.[cm]?[jt]s)$/;
const SUPPORT_DIR = /(?:^|\/)(?:tests?|__tests__|fixtures?)\//;
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["'](\.{1,2}\/[^"'\r\n]+)["']/g;
const MAX_FILES = 2000;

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

/**
 * @param contract  parsed validation contract at one revision (or null)
 * @param kind      (path) => "file" | "dir" | null at that revision
 * @param read      (path) => text | null at that revision
 * @param list      (dir) => every file path under dir at that revision
 * @returns sorted repository paths
 */
export function caseSurface({ contract, kind, read, list }) {
  const out = new Set();
  if (!contract || contract.__invalid || !Array.isArray(contract.runners)) return [];
  const entries = [];
  for (const r of contract.runners) {
    if (!r || typeof r !== "object" || !Array.isArray(r.argv)) continue;
    const cwd = r.cwd === undefined || r.cwd === "." ? "" : repoPath("", String(r.cwd)) ?? "";
    for (const arg of r.argv) {
      if (typeof arg !== "string" || arg.startsWith("-")) continue;
      const p = repoPath(cwd, arg);
      if (!p) continue;
      const k = kind(p);
      if (k === "file") { out.add(p); entries.push(p); } else if (k === "dir") for (const f of list(p)) out.add(f);
    }
  }
  const entryDirs = [...new Set(entries.map(dirOf))];
  const queue = entries.filter((e) => JS.test(e));
  const seen = new Set(queue);
  while (queue.length && out.size < MAX_FILES) {
    const f = queue.shift();
    const text = read(f);
    if (typeof text !== "string") continue;
    for (const m of text.matchAll(IMPORT)) {
      const p = repoPath(dirOf(f), m[1]);
      if (!p || seen.has(p)) continue;
      seen.add(p);
      if (!isSupport(p, entryDirs)) continue;
      out.add(p);
      if (JS.test(p)) queue.push(p);
    }
  }
  return [...out].sort();
}

/** The directory entries of a contract's runners at one revision (files under them are case code). */
export function caseSurfaceDirs({ contract, kind }) {
  const dirs = new Set();
  if (!contract || contract.__invalid || !Array.isArray(contract.runners)) return [];
  for (const r of contract.runners) {
    if (!r || typeof r !== "object" || !Array.isArray(r.argv)) continue;
    const cwd = r.cwd === undefined || r.cwd === "." ? "" : repoPath("", String(r.cwd)) ?? "";
    for (const arg of r.argv) {
      if (typeof arg !== "string" || arg.startsWith("-")) continue;
      const p = repoPath(cwd, arg);
      if (p && kind(p) === "dir") dirs.add(p);
    }
  }
  return [...dirs].sort();
}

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
