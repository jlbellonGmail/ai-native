import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { evaluateReleaseGate } from "../audit/framework.mjs";
import { validateReport } from "../audit/report.mjs";

// One release only. The owner must authorize the exact merged SHA and report
// after the human merge. A PR comment never changes the underlying audit.
const SCOPE = Object.freeze({ tag: "v4.1.0", repo: "jlbellonGmail/ai-native", pr: 204, owner: "jlbellonGmail", base: "e2a525fe923395abb074dcc6c61dc00c7b798856" });
const SHA = /^[0-9a-f]{40}$/;
const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");

export function authorizationText(candidate, report) {
  return [
    "AI-NATIVE-RELEASE-EXCEPTION v4.1.0",
    `candidate=${candidate}`,
    `report=${report.name}`,
    `report-sha256=${sha256(report.text)}`,
    "Autorizo la release excepcional con el gate PLATFORM en FAIL y las aceptaciones BLOCKED documentadas.",
    "Acepto para esta release el riesgo residual documentado de R-1 y U0 pendiente, sin declararlos cerrados.",
    "La autorizaci�n no sustituye los checks ni las aprobaciones de Environment."
  ].join("\n");
}

/** Returns the original gate and a separate, fail-closed release decision. */
export function releaseDecision({ root, tag, repo, candidate, reports, profiles, gh, scopeBase = SCOPE.base }) {
  const gate = evaluateReleaseGate({ root, candidate, profile: "PLATFORM", reports, profiles });
  if (gate.status !== "FAIL") return { allowed: true, status: gate.status, gate };
  const deny = (reason) => ({ allowed: false, status: "FAIL", reason, gate });
  if (tag !== SCOPE.tag || repo !== SCOPE.repo || !SHA.test(candidate ?? "")) return deny("outside exception scope");
  if (!gate.report || !Number.isFinite(gate.score) || gate.score < 77 || !gate.errors.every((e) => e.startsWith("score ") && e.includes("below the release threshold"))) return deny("no current valid audit within the documented exception range");
  // Bound the exception to the reviewed release tree and this policy change.
  const git = (args) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (!SHA.test(scopeBase ?? "") || git(["merge-base", "--is-ancestor", scopeBase, candidate]).status !== 0) return deny("candidate is not descended from the scoped base");
  const diff = git(["diff", "--no-renames", "--name-only", "-z", scopeBase, candidate]);
  const allowed = new Set([".github/workflows/release.yml", ".github/workflows/v410-policy-review.yml", "runtime/release/pretag.mjs", "runtime/release/release-decision.mjs", "runtime/release/release-decision.test.mjs", "governance/versioning/V4.1.0-RELEASE-EXCEPTION-PROPOSAL.md", "governance/execution/current/V4.1.0-ACCEPTANCE-EXCEPTION-e2a525f.md"]);
  if (diff.status !== 0 || diff.stdout.split("\0").filter(Boolean).some((p) => !p.startsWith(".audit/") && p !== "STATUS.md" && !allowed.has(p))) return deny("candidate contains changes outside the scoped release policy");
  const report = reports.find((r) => r.name === gate.report);
  if (!report || validateReport(report.text).errors.length) return deny("invalid report");
  try {
    const read = (path, paginate = false) => {
      const r = gh(["api", ...(paginate ? ["--paginate", "--slurp"] : []), path]);
      if (r.status !== 0) throw new Error("GitHub read failed");
      return JSON.parse(r.stdout);
    };
    const pr = read(`repos/${repo}/pulls/${SCOPE.pr}`);
    if (!pr.merged || pr.merge_commit_sha !== candidate || pr.base?.ref !== "main" ||
        pr.base?.repo?.full_name !== repo || pr.merged_by?.type !== "User" ||
        pr.merged_by?.login !== SCOPE.owner || !pr.merged_at) return deny("exact human merge not verified");
    const pages = read(`repos/${repo}/issues/${SCOPE.pr}/comments?per_page=100`, true);
    if (!Array.isArray(pages) || !pages.every(Array.isArray)) return deny("invalid comment response");
    const expected = authorizationText(candidate, report);
    const comment = pages.flat().find((c) => c.user?.type === "User" && c.user?.login === SCOPE.owner &&
      typeof c.body === "string" && c.body.trim() === expected &&
      Number.isFinite(Date.parse(c.created_at)) && Date.parse(c.created_at) >= Date.parse(pr.merged_at));
    if (!comment) return deny("exact owner authorization after merge not found");
    return { allowed: true, status: "EXCEPTION_AUTHORIZED", gate, commentId: comment.id };
  } catch (e) { return deny(e.message); }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const args = process.argv.slice(2);
  const value = (n) => args.includes(n) ? args[args.indexOf(n) + 1] : null;
  const root = process.cwd();
  const candidate = value("--candidate"), tag = value("--tag"), repo = value("--repo");
  const git = (a) => spawnSync("git", a, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (!SHA.test(candidate ?? "")) { console.error("full candidate SHA required"); process.exit(1); }
  const ls = git(["ls-tree", "-z", "--name-only", `${candidate}:.audit/reports`]);
  if (ls.status !== 0) { console.error("cannot read candidate reports"); process.exit(1); }
  const reports = ls.stdout.split("\0").filter((n) => n.endsWith(".md") && n !== "README.md").map((name) => {
    const r = git(["show", `${candidate}:.audit/reports/${name}`]);
    if (r.status !== 0) throw new Error("cannot read report");
    return { name, text: r.stdout };
  });
  const gh = (a) => spawnSync("gh", a, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const method = git(["show", `${candidate}:audit/method.json`]);
  if (method.status !== 0) { console.error("cannot read candidate audit method"); process.exit(1); }
  let profiles;
  try { profiles = JSON.parse(method.stdout).profiles; }
  catch { console.error("invalid candidate audit method"); process.exit(1); }
  if (profiles?.PLATFORM !== "Activo") { console.error("candidate PLATFORM profile is not active"); process.exit(1); }
  const result = releaseDecision({ root, tag, repo, candidate, reports, profiles, gh });
  if (result.status === "FAIL" && result.gate.report) {
    const report = reports.find((r) => r.name === result.gate.report);
    console.log("Owner authorization text (post-merge):\n" + authorizationText(candidate, report));
  }
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.allowed ? 0 : 1);
}
