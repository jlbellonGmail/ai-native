#!/usr/bin/env node
// Consumer acceptance governance decision (spec 002 RF-25/RF-31/RF-35 in consumers, plan "RF-25 in consumers").
// Runs in the `acceptance-governance` job of the reusable l3-consumer.yml, from the platform commit pinned by the
// consumer's BASE lock (never from the PR). Inputs: the verdict JSON produced by runtime/acceptance/verdict.mjs in
// the `acceptance-analyze` job (candidate read as Git objects, no product test, no candidate code), the result of
// the consumer-owned human Environment job and the run's approval records from the API. Exit 0 only for PASS, or
// NEEDS_HUMAN approved in that Environment by a pinned human reviewer who is not the PR author; FAIL and BLOCKED
// never pass. A job result alone is not an approval: an Environment GitHub auto-creates without reviewers would
// "succeed" with no approval record, so the record is required (third review R3).
// The verdict file is an artifact of THIS run, and earlier jobs of the same run (l3 product tests,
// acceptance-closure) execute candidate code that can upload artifacts under any name. So the file is trusted only
// when its SHA-256 equals the `verdict_sha256` output of the acceptance-analyze job, which runs no candidate code;
// a missing or different digest is BLOCKED (CodeQL #58 review).
//
// R-3/R-4 (2026-12-02): the approver must also be a required reviewer of that Environment as GitHub reports it
// (repository settings, which the PR cannot write, unlike the reviewer input of its caller workflow), and the
// approval comment must carry the token that binds it to this repository, run, attempt, head and verdict digest
// (runtime/acceptance/approval-binding.mjs).
//
// node runtime/consumer/acceptance-gate.mjs --verdict <file> --verdict-sha256 <hex> --head <sha> --human <job result>
//   --environment <name> --reviewers <login,login> --author <pr author> --repo <owner/repo> --run-id <id>
//   --attempt <n> [--approvals <run approvals JSON>] [--environment-config <GET environments/{name} JSON>]
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bindApproval } from "../acceptance/approval-binding.mjs";

const STATUSES = new Set(["PASS", "NEEDS_HUMAN", "FAIL", "BLOCKED"]);
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
// a PR author may also be a GitHub App bot (e.g. dependabot[bot]); reviewers must be plain user logins
const AUTHOR = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;

// GitHub logins are case-insensitive
const same = (x, y) => typeof x === "string" && typeof y === "string" && x.toLowerCase() === y.toLowerCase();

/**
 * R-3: the user reviewers GitHub enforces on the Environment (GET /repos/{o}/{r}/environments/{name}). Team reviewers
 * cannot be resolved with a read-only token, so only User reviewers count; none means nothing can be approved.
 */
export function environmentReviewers(config, environment) {
  if (!config || typeof config !== "object" || Array.isArray(config)) return { ok: false, reason: `the configuration of Environment ${environment} could not be read: its required reviewers cannot be verified (R-3)` };
  if (config.name !== undefined && config.name !== environment) return { ok: false, reason: `the Environment configuration read is for '${config.name}', not '${environment}'` };
  const rules = Array.isArray(config.protection_rules) ? config.protection_rules : [];
  const users = rules.filter((r) => r?.type === "required_reviewers").flatMap((r) => (Array.isArray(r.reviewers) ? r.reviewers : []))
    .filter((x) => x?.type === "User" && typeof x.reviewer?.login === "string").map((x) => x.reviewer.login);
  if (!users.length) return { ok: false, reason: `Environment ${environment} has no required User reviewer in the repository settings: its approval proves nothing (R-3)` };
  return { ok: true, users };
}

/**
 * The approval of `environment` in this run, bound to this verdict (R-4), by a pinned human reviewer who is a
 * required reviewer of that Environment (R-3) and not the PR author.
 */
export function humanApproval({ approvals, environment, reviewers = [], author = "", environmentConfig = null, expected = null, verdictRun = null }) {
  const pinned = (Array.isArray(reviewers) ? reviewers : []).filter((r) => typeof r === "string" && LOGIN.test(r));
  if (!pinned.length) return { ok: false, reason: "no pinned human reviewer configured (input acceptance-reviewers)" };
  // the self-approval check needs the PR author: without a valid login it cannot be made, so nothing is approved
  if (typeof author !== "string" || !AUTHOR.test(author)) return { ok: false, reason: "no valid PR author login: the self-approval check cannot be made" };
  const env = environmentReviewers(environmentConfig, environment);
  if (!env.ok) return { ok: false, reason: env.reason };
  const authorize = (hit) => {
    const login = typeof hit.user?.login === "string" ? hit.user.login : null;
    // fail closed: a record without a user type is not proven human (fourth review)
    if (hit.user?.type !== "User") return { ok: false, reason: `approver ${login} is not a proven human user (type ${hit.user?.type ?? "missing"})` };
    if (!pinned.some((r) => same(r, login))) return { ok: false, reason: `approver ${login} is not a pinned reviewer` };
    if (!env.users.some((u) => same(u, login))) return { ok: false, reason: `approver ${login} is not a required reviewer of Environment ${environment} in the repository settings (R-3)` };
    if (same(login, author)) return { ok: false, reason: `approver ${login} is the PR author` };
    return { ok: true, record: { comment: typeof hit.comment === "string" ? hit.comment.slice(0, 300) : "" } };
  };
  const b = bindApproval({ approvals, environment, expected: expected ?? {}, verdictRun, authorize });
  return b.ok ? { ok: true, record: b.record } : { ok: false, reason: b.reason, token: b.token ?? null };
}

/**
 * The verdict, only if `bytes` are exactly the ones the acceptance-analyze job hashed.
 * @returns {{ verdict: object|null, error: string|null }}
 */
export function boundVerdict(bytes, expectedSha256) {
  if (!/^[0-9a-f]{64}$/.test(String(expectedSha256 ?? ""))) return { verdict: null, error: "no verdict digest from the acceptance-analyze job: the verdict artifact cannot be trusted" };
  if (!Buffer.isBuffer(bytes)) return { verdict: null, error: "no acceptance verdict artifact" };
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== expectedSha256) return { verdict: null, error: `the verdict artifact (sha256 ${actual}) is not the one the acceptance-analyze job produced (sha256 ${expectedSha256})` };
  try { return { verdict: JSON.parse(bytes.toString("utf8")), error: null }; } catch { return { verdict: null, error: "the acceptance verdict is not JSON" }; }
}

/** @returns {{ ok: boolean, status: string, title: string, lines: string[] }} */
export function consumerAcceptanceDecision({ verdict, verdictError = null, headSha, humanResult = "", environment = "", approvals = null, reviewers = [], author = "", environmentConfig = null, repo = "", runId = "", attempt = "", verdictSha256 = "" }) {
  const no = (status, title, lines = []) => ({ ok: false, status, title, lines });
  if (verdictError) return no("BLOCKED", `ACCEPTANCE_BLOCKED: ${verdictError}`);
  if (!verdict || typeof verdict !== "object" || Array.isArray(verdict) || verdict.schemaVersion !== 1) return no("BLOCKED", "no trusted acceptance verdict for this head SHA");
  if (!/^[0-9a-f]{40}$/.test(String(headSha)) || verdict.headSha !== headSha) return no("BLOCKED", "acceptance verdict is bound to another SHA");
  if (!STATUSES.has(verdict.status)) return no("BLOCKED", "acceptance verdict has an unknown status");
  const lines = [
    ...(Array.isArray(verdict.reasons) ? verdict.reasons : []).slice(0, 10).map((r) => `- ${String(r)}`),
    ...(Array.isArray(verdict.findings) ? verdict.findings : []).slice(0, 20).map((f) => `- finding ${f?.kind}${f?.slug ? ` (${f.slug})` : ""}: ${f?.detail}`),
  ];
  if (verdict.status === "PASS") {
    // a PASS is accepted only from the analysis of THIS run attempt: a partial re-run of acceptance-governance keeps
    // the earlier attempt's digest output and can download its artifact, and that analysis (target rules, live tip)
    // is not repeated (same defect as the factory merge-gate, Codex 01a26c7e). NEEDS_HUMAN is bound by humanApproval.
    const a = verdict.analysisRun;
    if (!/^[0-9]+$/.test(String(runId ?? "")) || !/^[0-9]+$/.test(String(attempt ?? ""))) return no("BLOCKED", "ACCEPTANCE_BLOCKED: the current run attempt is unknown: a PASS cannot be bound to its analysis", lines);
    if (!a || String(a.id) !== String(runId) || String(a.attempt) !== String(attempt)) {
      return no("BLOCKED", `ACCEPTANCE_BLOCKED: the verdict comes from analysis ${a ? `run ${String(a.id).slice(0, 20)} attempt ${String(a.attempt).slice(0, 6)}` : "of no recorded run"}, not from this run ${runId} attempt ${attempt}: re-run all jobs`, lines);
    }
    return { ok: true, status: "PASS", title: "ACCEPTANCE_PASS", lines };
  }
  if (verdict.status === "FAIL") return no("FAIL", "ACCEPTANCE_FAIL: a mandatory acceptance case failed", lines);
  if (verdict.status === "BLOCKED") return no("BLOCKED", "ACCEPTANCE_BLOCKED", lines);
  // NEEDS_HUMAN: only a recorded approval of the consumer-owned Environment by a pinned human clears it
  if (!environment) return no("BLOCKED", "ACCEPTANCE_BLOCKED: governance findings need a human, and no consumer-owned human Environment is configured (input acceptance-environment)", lines);
  if (humanResult === "failure" || humanResult === "cancelled") return no("BLOCKED", `ACCEPTANCE_BLOCKED: the review of Environment ${environment} ended '${humanResult}' (rejected, failed or timed out): no approval`, lines);
  if (humanResult !== "success") return no("NEEDS_HUMAN", `ACCEPTANCE_NEEDS_HUMAN: pending the approval of Environment ${environment}`, lines);
  const a = humanApproval({ approvals, environment, reviewers, author, environmentConfig, expected: { repo, runId, attempt, headSha, verdictSha256 }, verdictRun: verdict.analysisRun ?? null });
  if (!a.ok) return no("BLOCKED", `ACCEPTANCE_BLOCKED: ${a.reason}`, [...lines, ...(a.token ? [`- the approval comment must contain: ${a.token}`] : [])]);
  return { ok: true, status: "APPROVED", title: `ACCEPTANCE_APPROVED by ${a.record.reviewer} through Environment ${environment}`, lines: [...lines, `- approval: ${JSON.stringify(a.record)}`] };
}

function readBoundedBytes(file) {
  let fd;
  try { fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); } catch { return null; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 1024 * 1024) return null;
    return readFileSync(fd);
  } catch { return null; } finally { closeSync(fd); }
}

function readBounded(file) {
  const bytes = readBoundedBytes(file);
  if (!bytes) return null;
  try { return JSON.parse(bytes.toString("utf8")); } catch { return null; }
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  const a = process.argv.slice(2);
  const v = (n) => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] ?? "" : ""; };
  const bound = boundVerdict(v("--verdict") ? readBoundedBytes(resolve(v("--verdict"))) : null, v("--verdict-sha256"));
  const d = consumerAcceptanceDecision({
    verdict: bound.verdict, verdictError: bound.error,
    headSha: v("--head"), humanResult: v("--human"), environment: v("--environment"),
    approvals: v("--approvals") ? readBounded(resolve(v("--approvals"))) : null,
    reviewers: v("--reviewers").split(",").map((s) => s.trim()).filter(Boolean), author: v("--author"),
    environmentConfig: v("--environment-config") ? readBounded(resolve(v("--environment-config"))) : null,
    repo: v("--repo"), runId: v("--run-id"), attempt: v("--attempt"), verdictSha256: v("--verdict-sha256"),
  });
  const text = [d.title, ...d.lines].join("\n");
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### acceptance governance\n\n${text}\n`);
  process.exit(d.ok ? 0 : 1);
}
