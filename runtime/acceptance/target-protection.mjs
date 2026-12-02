// Residuals R-2 and R-3 of v4.1.0: preconditions on the TARGET branch that the trusted verdict verifies from data the
// candidate cannot write (the branch rules read from the GitHub API by the analyze job, and CODEOWNERS read as a Git
// object of the target branch tip). Pure functions: no network, no candidate code.
//
// R-2. A verdict is computed against one BASE. When the target branch moves and its required checks are not
//      "strict" (up to date before merging), GitHub keeps the old green check on the same head SHA, so the merge
//      lands a combination no verdict judged. Required: the gate's check is required by a rule with
//      strict_required_status_checks_policy=true (and, in analyze, the head must contain the target tip).
// R-3. In a consumer, the caller workflow runs from the PR head (pull_request): the candidate can edit the call, its
//      Environment and reviewer inputs, or drop the call. The platform cannot stop that edit from inside the run, so
//      it requires a verifiable precondition: code-owner review is required on the target branch and the BASE
//      CODEOWNERS assigns an owner to the caller workflow and to the CODEOWNERS file itself. Without it the consumer
//      is BLOCKED (never PASS), and the reason names the missing configuration.
//
// Not verifiable with a read-only token, so stated as limits: ruleset bypass actors (the branch-rules endpoint does not
// list them) and whether the code owners are humans independent of the author.

export const CODEOWNERS_PATHS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];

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
    else body += c.replace(/[.+^${}()|[\]]/g, "\\$&");
  }
  return new RegExp(`^${anchored ? "" : "(?:.*/)?"}${body}${dirOnly ? "/.*" : "(?:/.*)?"}$`);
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

const ruleList = (rules) => (Array.isArray(rules) ? rules.filter((r) => r && typeof r === "object") : null);
const contextMatches = (context, required) => typeof context === "string" && (context === required || context.endsWith(` / ${required}`));

/**
 * @param rules          GET /repos/{o}/{r}/rules/branches/{branch} (array) or null when it could not be read
 * @param requiredContext the gate's check (platform: "ai-native/merge-gate"; consumer: "acceptance-governance",
 *                        which GitHub reports as "<caller job> / acceptance-governance")
 * @param mode           "platform" (the gate runs from BASE, pull_request_target) | "consumer" (caller runs from head)
 * @param callerPath     consumer only: the caller workflow path of this run
 * @param codeowners     consumer only: { path, text } of the CODEOWNERS file at the target tip, or null
 * @returns {{ ok: boolean, reasons: string[] }}
 */
export function targetProtection({ rules, requiredContext, mode = "platform", callerPath = null, codeowners = null }) {
  const reasons = [];
  const list = ruleList(rules);
  if (!list) return { ok: false, reasons: ["the target branch rules could not be read: the strict-check precondition cannot be verified (R-2)"] };
  if (typeof requiredContext !== "string" || !requiredContext) return { ok: false, reasons: ["no required gate context to verify"] };
  const checks = list.filter((r) => r.type === "required_status_checks");
  const holding = checks.filter((r) => (r.parameters?.required_status_checks ?? []).some((c) => contextMatches(c?.context, requiredContext)));
  if (!holding.length) reasons.push(`the target branch does not require the check '${requiredContext}': configure a ruleset required_status_checks rule with it (R-2)`);
  else if (!holding.some((r) => r.parameters?.strict_required_status_checks_policy === true)) reasons.push(`the target branch requires '${requiredContext}' without "Require branches to be up to date before merging" (strict): a verdict computed on an older base could be merged after the base moves (R-2)`);
  if (mode === "consumer") {
    if (typeof callerPath !== "string" || !/^\.github\/workflows\/[^/]+\.ya?ml$/.test(callerPath)) reasons.push("the caller workflow path of this run is unknown: its protection cannot be verified (R-3)");
    const pr = list.filter((r) => r.type === "pull_request");
    if (!pr.some((r) => r.parameters?.require_code_owner_review === true && Number(r.parameters?.required_approving_review_count) >= 1)) {
      reasons.push("the target branch does not require a code-owner review (ruleset pull_request: require_code_owner_review=true, required_approving_review_count>=1): the PR can edit its own caller workflow, Environment and reviewers (R-3)");
    }
    if (!codeowners || typeof codeowners.text !== "string") reasons.push(`no CODEOWNERS file at the target branch tip (${CODEOWNERS_PATHS.join(", ")}) (R-3)`);
    else {
      if (callerPath && !codeownersFor(codeowners.text, callerPath).length) reasons.push(`CODEOWNERS at the target tip assigns no owner to ${callerPath} (R-3)`);
      if (!codeownersFor(codeowners.text, codeowners.path).length) reasons.push(`CODEOWNERS at the target tip assigns no owner to ${codeowners.path} itself (R-3)`);
    }
  }
  return { ok: reasons.length === 0, reasons };
}
