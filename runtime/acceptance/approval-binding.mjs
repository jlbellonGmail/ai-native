// Residual R-4 of v4.1.0: a GitHub Environment approval approves a JOB of a run, not a verdict. Without a binding,
// the human cannot be shown to have approved THIS verdict: the approval of one attempt could stand for a re-run whose
// verdict differs, and nothing ties it to the repository, head SHA or verdict bytes.
//
// Binding (GitHub-native, no App, key or receipt): the approval comment must carry the exact token
//
//   AI-NATIVE-APPROVE repo=<owner/repo> run=<run id> attempt=<run attempt> head=<40-hex> verdict=sha256:<64-hex>
//
// which the trusted analyze step prints for that run attempt. The decision accepts an approval only when:
//   * it is an `approved` record of the expected Environment in THIS run (the API lists only this run's records);
//   * its comment carries exactly the expected token (repository, run, attempt, head and verdict digest);
//   * no record of that Environment in this run carries a DIFFERENT token (a discrepancy fails closed);
//   * the approver passes the caller's authorisation (pinned human, not the author, Environment reviewer...).
// Single use: the token names one run attempt, and the decision job runs once per attempt; a re-run is another
// attempt, so the old approval no longer matches. The verdict must come from the same attempt (no partial re-run).
//
// Limit (stated, not simulated): this binds WHAT was approved, not WHO can approve. While the agent session holds
// the human's GitHub credentials (U0 pending), it could post a matching approval; only U0 removes that.

export const TOKEN_PREFIX = "AI-NATIVE-APPROVE";
const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const TOKEN_RE = /AI-NATIVE-APPROVE repo=(\S+) run=(\S+) attempt=(\S+) head=(\S+) verdict=sha256:(\S+)/g;

/** @returns {{ token: string|null, error: string|null }} */
export function approvalToken({ repo, runId, attempt, headSha, verdictSha256 }) {
  const r = String(repo ?? ""), id = String(runId ?? ""), at = String(attempt ?? ""), h = String(headSha ?? ""), v = String(verdictSha256 ?? "");
  if (!REPO.test(r)) return { token: null, error: "invalid repository for the approval binding" };
  if (!/^[1-9][0-9]{0,19}$/.test(id)) return { token: null, error: "invalid run id for the approval binding" };
  if (!/^[1-9][0-9]{0,5}$/.test(at)) return { token: null, error: "invalid run attempt for the approval binding" };
  if (!/^[0-9a-f]{40}$/.test(h)) return { token: null, error: "invalid head SHA for the approval binding" };
  if (!/^[0-9a-f]{64}$/.test(v)) return { token: null, error: "invalid verdict digest for the approval binding" };
  return { token: `${TOKEN_PREFIX} repo=${r} run=${id} attempt=${at} head=${h} verdict=sha256:${v}`, error: null };
}

/**
 * @param approvals   GET /repos/{o}/{r}/actions/runs/{run}/approvals of THIS run
 * @param environment the Environment whose approval clears the findings
 * @param expected    fields of approvalToken for this run attempt
 * @param verdictRun  { id, attempt } of the analyze job that produced the verdict (must be this run and attempt)
 * @param authorize   (record) => { ok, reason } — the caller's approver rules
 * @returns {{ ok: boolean, reason?: string, token?: string, record?: object }}
 */
export function bindApproval({ approvals, environment, expected, verdictRun, authorize }) {
  const t = approvalToken(expected ?? {});
  if (t.error) return { ok: false, reason: t.error };
  if (String(verdictRun?.id ?? "") !== String(expected.runId)) return { ok: false, reason: `the verdict was not produced by this run (${verdictRun?.id ?? "unknown"} != ${expected.runId})`, token: t.token };
  if (String(verdictRun?.attempt ?? "") !== String(expected.attempt)) return { ok: false, reason: `the verdict comes from run attempt ${verdictRun?.attempt ?? "unknown"}, this decision runs in attempt ${expected.attempt}: re-run all jobs (an approval never carries over to another attempt)`, token: t.token };
  const list = (Array.isArray(approvals) ? approvals : []).filter((a) => a && typeof a === "object" && Array.isArray(a.environments) && a.environments.some((e) => e?.name === environment));
  // every token in any record of this Environment in this run must be THE token: a different one is a discrepancy
  for (const a of list) {
    const comment = typeof a.comment === "string" ? a.comment : "";
    for (const m of comment.matchAll(TOKEN_RE)) {
      if (m[0] !== t.token) return { ok: false, reason: `an approval record of ${environment} in this run is bound to a different repository, run, attempt, head or verdict: ${m[0].slice(0, 220)}`, token: t.token };
    }
  }
  const approved = list.filter((a) => a.state === "approved");
  if (!approved.length) return { ok: false, reason: `no approval record of Environment ${environment} in this run`, token: t.token };
  const bound = approved.filter((a) => typeof a.comment === "string" && a.comment.includes(t.token));
  if (!bound.length) return { ok: false, reason: `the approval of ${environment} is not bound to this verdict: its comment must contain "${t.token}"`, token: t.token };
  const refusals = [];
  for (const a of bound) {
    const r = typeof authorize === "function" ? authorize(a) : { ok: false, reason: "no approver rule" };
    if (r?.ok) return { ok: true, token: t.token, record: { ...(r.record ?? {}), environment, token: t.token, reviewer: a.user?.login ?? null, id: a.user?.id ?? null } };
    refusals.push(r?.reason ?? "approver refused");
  }
  return { ok: false, reason: refusals[0], token: t.token };
}

// CLI (the analyze job prints the token the human must paste; the format comes from this module only):
//   node runtime/acceptance/approval-binding.mjs --repo <o/r> --run-id <id> --attempt <n> --head <sha> --verdict-sha256 <hex>
const isMain = process.argv[1] && import.meta.url === (await import("node:url")).pathToFileURL(process.argv[1]).href;
if (isMain) {
  const a = process.argv.slice(2);
  const v = (n) => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] ?? "" : ""; };
  const t = approvalToken({ repo: v("--repo"), runId: v("--run-id"), attempt: v("--attempt"), headSha: v("--head"), verdictSha256: v("--verdict-sha256") });
  if (t.error) { console.error(t.error); process.exit(1); }
  console.log(t.token);
}
