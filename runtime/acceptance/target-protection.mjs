// Residuals R-2 and R-3 of v4.1.0: preconditions on the TARGET branch that the trusted verdict verifies from data the
// candidate cannot write (the branch rules and CODEOWNERS errors read from the GitHub API by the analyze job, and
// CODEOWNERS read as a Git object of the target branch tip). Pure functions: no network, no candidate code.
//
// R-2. A verdict is computed against one BASE. When the target branch moves and its required checks are not
//      "strict" (up to date before merging), GitHub keeps the old green check on the same head SHA, so the merge
//      lands a combination no verdict judged. Required: THIS gate's exact check name is required, from its expected
//      source, by a rule with strict_required_status_checks_policy=true (and, in analyze, the head must contain the
//      live target tip).
// R-3. In a consumer, the caller workflow runs from the PR head (pull_request): the candidate can edit the call, its
//      Environment and reviewer inputs, or drop the call. The platform cannot stop that edit from inside the run, so
//      it requires a verifiable precondition: a code-owner review is required on the target branch and dismissed on
//      a new push, the CODEOWNERS file GitHub uses at the target tip assigns owners to the caller workflow and to every
//      CODEOWNERS location (so a higher-priority CODEOWNERS cannot be added unreviewed), and GitHub reports no error
//      in it (an owner without write access is an error there). Without it the consumer is BLOCKED, never PASS.
//
// Not verifiable with a read-only token, so stated as limits: ruleset bypass actors (the branch-rules endpoint does not
// list them) and whether the code owners are humans independent of the author.

// GitHub's lookup order: the first file found is the only one used
export const CODEOWNERS_PATHS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];
// the GitHub Actions app: the source of every workflow job's check
export const GITHUB_ACTIONS_APP_ID = 15368;

const OWNER = /^(?:@[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\/[A-Za-z0-9._-]+)?|[^@\s]+@[^@\s]+\.[^@\s]+)$/;

/** gitignore-style CODEOWNERS pattern -> RegExp over repository paths (no negation: CODEOWNERS has none). */
export function codeownersPattern(raw) {
  let p = String(raw);
  if (!p || p.startsWith("!") || p.includes("\\")) return null;
  const dirOnly = p.endsWith("/");
  if (dirOnly) p = p.slice(0, -1);
  const anchored = p.startsWith("/") || p.includes("/");
  p = p.replace(/^\/+/, "");
  if (!p) return null;
  let body = "";
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === "*" && p[i + 1] === "*") {
      // "**/" = zero or more directories; a trailing "**" = everything below
      if (p[i + 2] === "/") { body += "(?:.*/)?"; i += 2; } else { body += ".*"; i += 1; }
    } else if (c === "*") body += "[^/]*";
    else if (c === "?") body += "[^/]";
    else body += c.replace(/[.+^${}()|[\]\\]/g, "\\$&"); // backslash included (patterns with one are refused above anyway)
  }
  // GitHub: a single-level wildcard in the last segment (`/docs/*`) matches the files directly there, not deeper
  // ones; a literal last segment also matches everything below a directory of that name
  const lastWild = /[*?]/.test(p.split("/").at(-1)) && !p.endsWith("**");
  return new RegExp(`^${anchored ? "" : "(?:.*/)?"}${body}${dirOnly ? "/.*" : lastWild ? "" : "(?:/.*)?"}$`, "s");
}

/** The owners of `path` under GitHub's rule (the LAST matching line wins; a line without owners unsets them). */
export function codeownersFor(text, path) {
  let owners = null;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const t = line.replace(/(^|\s)#.*$/, "").trim();
    if (!t) continue;
    const [pattern, ...rest] = t.split(/\s+/);
    const re = codeownersPattern(pattern);
    if (re && re.test(path)) owners = rest.filter((o) => OWNER.test(o));
  }
  return owners ?? [];
}

const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const ruleList = (rules) => (Array.isArray(rules) && rules.every(isObj) ? rules : null);

/**
 * @param rules            GET /repos/{o}/{r}/rules/branches/{branch} (array), or null when it could not be read
 * @param requiredContext  the gate's exact check name (platform "ai-native/merge-gate"; consumer the run's own
 *                         "<caller job> / acceptance-governance")
 * @param mode             "platform" (the gate runs from BASE, pull_request_target) | "consumer" (caller runs from head)
 * @param callerPath       consumer only: the caller workflow path of this run
 * @param codeowners       consumer only: { path, text } of the CODEOWNERS file GitHub uses at the target tip, or null
 * @param codeownersErrors consumer only: GET /repos/{o}/{r}/codeowners/errors?ref=<target SHA> (object), or null
 * @param appId            platform only: the trust App id from the BASE gate config (gates.json mergeGate.appId)
 * @param workflowFiles    consumer only: every file under .github/workflows/ at the target tip, or null when unlisted
 * @returns {{ ok: boolean, reasons: string[] }}
 */
// A workflow ADDED by a PR must be owned whatever its name. Probing sample names cannot prove that (Codex reviews of
// c9c829a and e2d35d3), so ownership is checked STRUCTURALLY under the last-match rule: some line WITH owners covers
// every file directly under .github/workflows/, and no LATER line without owners may match one. Then the last line
// matching any such file is that covering line or a later line with owners.

const segmentsOf = (raw) => {
  let p = String(raw);
  const dirOnly = p.endsWith("/");
  if (dirOnly) p = p.slice(0, -1);
  const anchored = p.startsWith("/") || p.includes("/");
  return { anchored, dirOnly, segs: p.replace(/^\/+/, "").split("/") };
};

// the forms accepted as covering every direct child of .github/workflows/ (any name, any extension). A closed list,
// each entry checked against codeownersPattern in the tests; anything else does not count as covering (fail closed)
const COVER_UNANCHORED = new Set(["*", "**", ".github", "workflows"]);
const COVER_ANCHORED = new Set([".github", ".github/workflows", ".github/workflows/*", ".github/workflows/**", ".github/**", "**", "**/*"]);
// a trailing "/" makes a pattern match DIRECTORIES only: it covers the files of a directory only when that directory is
// `.github` or `.github/workflows` itself, never for a wildcard last segment (`/.github/workflows/*/` matches the
// subdirectories, not the workflow files: Codex review of 50e870c)
const COVER_DIR_UNANCHORED = new Set([".github", "workflows"]);
const COVER_DIR_ANCHORED = new Set([".github", ".github/workflows"]);

/** Whether a CODEOWNERS pattern matches EVERY file directly under .github/workflows/ (closed list of forms). */
export function coversAllWorkflows(raw) {
  if (!codeownersPattern(raw)) return false;
  const { anchored, dirOnly, segs } = segmentsOf(raw);
  if (dirOnly) return anchored ? COVER_DIR_ANCHORED.has(segs.join("/")) : COVER_DIR_UNANCHORED.has(segs[0]);
  return anchored ? COVER_ANCHORED.has(segs.join("/")) : COVER_UNANCHORED.has(segs[0]);
}

/**
 * Whether a CODEOWNERS pattern may match some file directly under .github/workflows/ that GitHub could run (a
 * .yml/.yaml name, compared case-insensitively). Conservative (fail closed): a wildcard in any segment that could
 * reach such a file counts as a match.
 */
export function mayMatchWorkflow(raw) {
  // a pattern this matcher refuses (an escape `\`, a leading `!`) may still match under GitHub's rules: fail closed
  // (Codex review of e3badef: `/.github/workflows/new\.yml` without owners escaped detection)
  if (!codeownersPattern(raw)) return true;
  const { anchored, segs } = segmentsOf(raw);
  const wild = (s) => /[*?]/.test(s);
  const yaml = (s) => /\.ya?ml$/i.test(s);
  if (!anchored) return wild(segs[0]) || segs[0] === ".github" || segs[0] === "workflows" || yaml(segs[0]);
  const target = [".github", "workflows"];
  for (let i = 0; i < segs.length; i++) {
    if (wild(segs[i])) return true;
    if (i < 2 && segs[i] !== target[i]) return false;
    if (i === 2) return segs.length === 3 && yaml(segs[i]);
  }
  return true; // `.github` or `.github/workflows` itself: everything below
}

/**
 * The first CODEOWNERS line outside the canonical subset this gate can verify, or null. Parity with GitHub's own
 * parser cannot be proven for arbitrary text (Codex reviews of e3badef and 5e7f0d2: an escape, a U+2028 inside an
 * inline comment, repeated slashes), so the consumer precondition is a CLOSED grammar instead: printable ASCII, tab
 * and space only; a pattern with no escape `\`, no character range `[ ]` and no leading `!` (GitHub documents all
 * three as unsupported in CODEOWNERS), no repeated `/`, and `**` only as a whole segment. Anything else is BLOCKED and
 * the file is not interpreted at all.
 */
export function nonCanonicalLine(text) {
  const lines = String(text ?? "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].endsWith("\r") ? lines[i].slice(0, -1) : lines[i];
    if (/[^\t\x20-\x7e]/.test(line)) return { line: i + 1, reason: "a character outside printable ASCII, tab and space" };
    const t = line.replace(/(^|[\t ])#.*$/, "").trim();
    if (!t) continue;
    const pattern = t.split(/[\t ]+/)[0];
    if (/[\\[\]]/.test(pattern)) return { line: i + 1, reason: "an escape or a character range in the pattern" };
    if (pattern.startsWith("!")) return { line: i + 1, reason: "a negated pattern" };
    if (pattern.includes("//")) return { line: i + 1, reason: "a repeated '/' in the pattern" };
    // `**` is modelled only as a whole segment; inside a segment GitHub keeps it within that segment, while the local
    // matcher would let it cross `/` (Codex review of 0bfcf3e: `/**CODEOWNERS` looked like it owned .github/CODEOWNERS)
    if (pattern.split("/").some((seg) => seg.includes("**") && seg !== "**")) return { line: i + 1, reason: "a '**' inside a path segment" };
  }
  return null;
}

/** CODEOWNERS lines in order: { pattern, owned } (owned = at least one valid owner token). */
export function codeownersLines(text) {
  const out = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const t = line.replace(/(^|\s)#.*$/, "").trim();
    if (!t) continue;
    const [pattern, ...rest] = t.split(/\s+/);
    out.push({ pattern, owned: rest.some((o) => OWNER.test(o)) });
  }
  return out;
}

/** Why a new workflow could be unowned, or null when every direct child of .github/workflows/ is owned. */
export function workflowOwnershipGap(text) {
  const lines = codeownersLines(text);
  let cover = -1;
  lines.forEach((l, i) => { if (l.owned && coversAllWorkflows(l.pattern)) cover = i; });
  if (cover < 0) return "no line with owners covers every file under .github/workflows/ (for example `/.github/workflows/ @owners`; per-extension rules such as `*.yml` are not accepted)";
  const later = lines.slice(cover + 1).find((l) => !l.owned && mayMatchWorkflow(l.pattern));
  return later ? `a line without owners after the covering rule may match a workflow file (${JSON.stringify(later.pattern.slice(0, 80))})` : null;
}

export function targetProtection({ rules, requiredContext, mode, callerPath = null, codeowners = null, codeownersErrors = null, appId = null, workflowFiles = null }) {
  const reasons = [];
  if (mode !== "platform" && mode !== "consumer") return { ok: false, reasons: [`unknown protection mode '${String(mode).slice(0, 40)}': the target preconditions cannot be verified`] };
  const list = ruleList(rules);
  if (!list) return { ok: false, reasons: ["the target branch rules could not be read (or are not a rule list): the strict-check precondition cannot be verified (R-2)"] };
  if (typeof requiredContext !== "string" || !requiredContext || requiredContext.length > 200) return { ok: false, reasons: ["the gate's exact check name is unknown: the strict-check precondition cannot be verified (R-2)"] };
  if (mode === "platform" && !(Number.isInteger(appId) && appId > 0 && appId !== GITHUB_ACTIONS_APP_ID)) return { ok: false, reasons: ["the trust App id is not configured at BASE (gates.json mergeGate.appId): the source of the required check cannot be verified (R-2)"] };
  // the exact check name, from the expected source: the platform check from THE trust App of the BASE config (never
  // "any source", another App, or GitHub Actions, which every workflow of the repository can post as); a consumer's
  // job from GitHub Actions
  const sourceOk = (id) => (mode === "platform" ? id === appId : id === GITHUB_ACTIONS_APP_ID);
  const holding = list.filter((r) => r.type === "required_status_checks" && isObj(r.parameters) && Array.isArray(r.parameters.required_status_checks)
    && r.parameters.required_status_checks.some((c) => isObj(c) && c.context === requiredContext && sourceOk(c.integration_id)));
  if (!holding.length) reasons.push(`the target branch does not require the check '${requiredContext}' from ${mode === "platform" ? `the trust App ${appId}` : "GitHub Actions"} (ruleset required_status_checks with that exact name and source) (R-2)`);
  else if (!holding.some((r) => r.parameters.strict_required_status_checks_policy === true)) reasons.push(`the target branch requires '${requiredContext}' without "Require branches to be up to date before merging" (strict): a verdict computed on an older base could be merged after the base moves (R-2)`);
  if (mode === "consumer") {
    if (typeof callerPath !== "string" || !/^\.github\/workflows\/[^/]+\.ya?ml$/.test(callerPath)) reasons.push("the caller workflow path of this run is unknown: its protection cannot be verified (R-3)");
    const pr = list.filter((r) => r.type === "pull_request" && isObj(r.parameters));
    const good = pr.filter((r) => r.parameters.require_code_owner_review === true && Number.isInteger(r.parameters.required_approving_review_count) && r.parameters.required_approving_review_count >= 1);
    if (!good.length) reasons.push("the target branch does not require a code-owner review (ruleset pull_request: require_code_owner_review=true, required_approving_review_count>=1): the PR can edit its own caller workflow, Environment and reviewers (R-3)");
    else if (!good.some((r) => r.parameters.dismiss_stale_reviews_on_push === true)) reasons.push("the code-owner review is not dismissed on a new push (dismiss_stale_reviews_on_push=false): an owner's approval of one caller edit would still count after the caller is rewritten (R-3)");
    if (codeowners && CODEOWNERS_PATHS.includes(codeowners.path) && typeof codeowners.text !== "string") reasons.push(`the CODEOWNERS file GitHub uses at the target tip (${codeowners.path}) could not be read: its coverage cannot be verified (R-3)`);
    else if (!codeowners || typeof codeowners.text !== "string" || !CODEOWNERS_PATHS.includes(codeowners.path)) reasons.push(`no CODEOWNERS file at the target branch tip (${CODEOWNERS_PATHS.join(", ")}) (R-3)`);
    else if (nonCanonicalLine(codeowners.text)) {
      // never interpreted: a line outside the subset could mean something else to GitHub (Codex review of 0bfcf3e)
      const odd = nonCanonicalLine(codeowners.text);
      reasons.push(`CODEOWNERS (${codeowners.path}) at the target tip has ${odd.reason} on line ${odd.line}: outside the canonical subset this gate verifies (printable ASCII; no escape, range, negation or repeated '/'; '**' only as a whole segment), so its ownership cannot be verified (R-3)`);
    } else {
      if (callerPath && !codeownersFor(codeowners.text, callerPath).length) reasons.push(`CODEOWNERS (${codeowners.path}) at the target tip assigns no owner to ${callerPath} (R-3)`);
      // every location, not only the file in use: an unowned higher-priority location could be added unreviewed
      for (const p of CODEOWNERS_PATHS) if (!codeownersFor(codeowners.text, p).length) reasons.push(`CODEOWNERS (${codeowners.path}) at the target tip assigns no owner to ${p} (R-3)`);
      // every workflow, and any NEW one: another workflow job could post the same required check name from GitHub
      // Actions when the genuine caller does not run (Codex review of f536e04)
      if (!Array.isArray(workflowFiles)) reasons.push("the workflows at the target tip could not be listed: their ownership cannot be verified (R-3)");
      else {
        const unownedFiles = workflowFiles.filter((p) => !codeownersFor(codeowners.text, p).length);
        if (unownedFiles.length) reasons.push(`CODEOWNERS (${codeowners.path}) at the target tip assigns no owner to ${unownedFiles.slice(0, 3).join(", ")}: an unowned workflow could post the required check (R-3)`);
        const gap = workflowOwnershipGap(codeowners.text);
        if (gap) reasons.push(`CODEOWNERS (${codeowners.path}) at the target tip: ${gap}: a new workflow could be unowned and post the required check (R-3)`);
      }
    }
    if (!isObj(codeownersErrors) || !Array.isArray(codeownersErrors.errors)) reasons.push("GitHub's CODEOWNERS validation could not be read: owners without write access or invalid lines cannot be ruled out (R-3)");
    else if (codeownersErrors.errors.length) reasons.push(`GitHub reports ${codeownersErrors.errors.length} CODEOWNERS error(s) at the target tip (for example an owner without write access): ${String(codeownersErrors.errors[0]?.message ?? codeownersErrors.errors[0]?.kind ?? "").slice(0, 160)} (R-3)`);
  }
  return { ok: reasons.length === 0, reasons };
}
