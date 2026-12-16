// Adapter for a trusted caller that already obtained the analyze job's digest and GitHub API records.
// This module does not authenticate local files or API responses and must not be wired to arbitrary CLI inputs.
import { boundVerdict, humanApproval } from "../consumer/acceptance-gate.mjs";
import { canonical, sha256 } from "./evidence.mjs";

/** Derive only DOWNGRADE items present in the exact approved verdict. Default is deny. */
export function approvedDowngradeLookup({ verdictBytes, verdictSha256, headSha, baseSha, slug, humanResult, ...binding }) {
  const deny = (reason) => ({ ok: false, reason, approves: () => false });
  if (!/^[0-9a-f]{40}$/.test(String(headSha)) || !/^[0-9a-f]{40}$/.test(String(baseSha))) return deny("invalid head or base");
  if (typeof slug !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(slug)) return deny("invalid feature");
  const checked = boundVerdict(verdictBytes, verdictSha256);
  if (checked.error) return deny(checked.error);
  const v = checked.verdict;
  if (!v || v.schemaVersion !== 1 || v.status !== "NEEDS_HUMAN" || v.headSha !== headSha || v.baseSha !== baseSha || !Array.isArray(v.findings)) return deny("verdict does not match this base, head and pending decision");
  if (humanResult !== "success") return deny("human Environment job did not succeed");
  const approval = humanApproval({ ...binding, expected: { repo: binding.repo, runId: binding.runId, attempt: binding.attempt, headSha, verdictSha256 }, verdictRun: v.analysisRun });
  if (!approval.ok) return deny(approval.reason);
  const items = new Set();
  for (const f of v.findings) {
    if (!f || typeof f.kind !== "string" || typeof f.detail !== "string" || (f.slug && f.slug !== slug)) continue;
    items.add(JSON.stringify({ kind: "DOWNGRADE", id: `${f.kind}:${f.detail}`, justificationDigest: sha256(canonical(f)) }));
  }
  return { ok: true, record: approval.record, approves: (item) => Boolean(item && items.has(JSON.stringify({ kind: item.kind, id: item.id, justificationDigest: item.justificationDigest }))) };
}
