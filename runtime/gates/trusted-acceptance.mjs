#!/usr/bin/env node
// R-1 (v4.1.0): deployment of the trusted acceptance evaluator for pull requests to `develop`.
//
// GitHub runs `pull_request_target` with the workflow file and checkout of the DEFAULT branch (main), whatever branch the
// pull request targets. So the caller lives here, on main (.github/workflows/acceptance-trusted.yml), and the evaluator,
// cases, manifest and configuration come from the exact `develop` commit of the event (BASE).
// Two commands, run by two jobs:
//
//   run      job without the App credential, read-only token. Runs the BASE evaluator (ci/trusted-acceptance/evaluate.mjs)
//            from a clean checkout of the event BASE against the candidate, which is only Git objects here. The candidate
//            code runs only inside the evaluator's isolated container. A BASE without the evaluator, a dirty or misplaced
//            checkout, or an evaluator that leaves no valid verdict is BLOCKED, with the cause written in the verdict.
//   publish  job with the Environment `ai-native-trust` and the App token (checks: write). It never fetches or runs the
//            candidate: it reads the verdict as data, re-reads the live pull request and BASE branch, and publishes the
//            check on the evaluated head SHA. A PASS becomes `success` only if that head is still the PR head, the evaluated
//            BASE is still the tip of develop, and that BASE is contained in the head (the tested tree is the merge result).
//            Anything else is `failure`, never `neutral` (branch protection counts `neutral` as passing).
import { spawnSync } from "node:child_process";
import { closeSync, fstatSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const CHECK_NAME = "ai-native/trusted-acceptance";
export const APP_SLUG = "ai-native-trust";
export const TARGET_BRANCH = "develop";
export const EVALUATOR_PATH = "ci/trusted-acceptance/evaluate.mjs";
export const EVALUATOR_ID = "ai-native-trusted-acceptance/1";
export const CALLER_ID = "ai-native-trusted-acceptance-caller/1";
const SHA = /^[0-9a-f]{40}$/;
const STATUSES = new Set(["PASS", "FAIL", "BLOCKED"]);
const MAX_VERDICT_BYTES = 8 * 1024 * 1024;

const git = (repo, args) => {
  const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return r.status === 0 ? r.stdout : null;
};

const blockedVerdict = (base, head, code, reason, run = {}) => ({
  schemaVersion: 1, evaluator: CALLER_ID, status: "BLOCKED", code, baseSha: base, headSha: head, features: [], reasons: [reason], notes: [],
  caller: { id: CALLER_ID, runId: run.id ?? null, runAttempt: run.attempt ?? null },
});

/** A verdict object read as data: null when absent, unreadable, oversized or not the expected shape. */
export function readVerdict(path) {
  let fd = null;
  try {
    // one descriptor for the size check and the read (no check-then-use race on the path)
    fd = openSync(path, "r");
    if (fstatSync(fd).size > MAX_VERDICT_BYTES) return null;
    const v = JSON.parse(readFileSync(fd, "utf8"));
    if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
    if (!STATUSES.has(v.status) || !SHA.test(String(v.baseSha)) || !SHA.test(String(v.headSha))) return null;
    if (v.evaluator !== EVALUATOR_ID && v.evaluator !== CALLER_ID) return null;
    return v;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/**
 * Runs the BASE evaluator of `repo` (a checkout of exactly `base`) against `head`. Always writes `out`.
 * @returns the verdict written
 */
export function runFromBase({ repo, base, head, out, run = {}, spawn = spawnSync, node = process.execPath }) {
  const write = (v) => { writeFileSync(out, `${JSON.stringify(v, null, 2)}\n`); return v; };
  const blocked = (b, h, code, reason) => blockedVerdict(b, h, code, reason, run);
  if (!SHA.test(String(base)) || !SHA.test(String(head))) return write(blocked(String(base), String(head), "BAD_INPUT", "base and head must be full commit SHAs"));
  const at = git(repo, ["rev-parse", "HEAD"])?.trim();
  if (at !== base) return write(blocked(base, head, "BASE_CHECKOUT_MISMATCH", `the BASE checkout is at ${String(at).slice(0, 12)}, not at the event BASE ${base.slice(0, 12)}`));
  if ((git(repo, ["status", "--porcelain", "--untracked-files=all"]) ?? "x").trim() !== "") return write(blocked(base, head, "BASE_CHECKOUT_DIRTY", "the BASE checkout has local changes: the evaluator would not be the BASE bytes"));
  if (git(repo, ["cat-file", "-e", `${base}:${EVALUATOR_PATH}`]) === null) {
    return write(blocked(base, head, "BASE_WITHOUT_EVALUATOR",
      `BASE ${base.slice(0, 12)} (${TARGET_BRANCH}) has no ${EVALUATOR_PATH}: the trusted evaluator is not deployed in ${TARGET_BRANCH} yet (PR #194 merges it). Nothing was run.`));
  }
  if (git(repo, ["cat-file", "-e", `${head}^{commit}`]) === null) return write(blocked(base, head, "HEAD_NOT_FETCHED", `the head ${head.slice(0, 12)} is not in the repository (the pull request moved before the fetch)`));
  const tmp = `${out}.evaluator.json`;
  const r = spawn(node, [resolve(repo, EVALUATOR_PATH), "--repo", resolve(repo), "--base", base, "--head", head, "--out", resolve(tmp)], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 85 * 60 * 1000, maxBuffer: 64 * 1024 * 1024 });
  const v = readVerdict(tmp);
  const exit = typeof r.status === "number" ? r.status : null;
  if (!v || v.evaluator !== EVALUATOR_ID) return write(blocked(base, head, "EVALUATOR_NO_VERDICT", `the BASE evaluator left no valid verdict (exit ${exit}${r.error ? `, ${r.error.code ?? r.error.message}` : ""})`));
  if (v.baseSha !== base || v.headSha !== head) return write(blocked(base, head, "VERDICT_MISMATCH", "the BASE evaluator verdict names another base or head"));
  if (v.status === "PASS" && exit !== 0) return write(blocked(base, head, "EVALUATOR_EXIT", `the BASE evaluator reported PASS but exited ${exit}`));
  return write({ ...v, caller: { id: CALLER_ID, evaluatorExit: exit, runId: run.id ?? null, runAttempt: run.attempt ?? null } });
}

/**
 * What to publish. event = { headSha, baseSha, baseRef } of the triggering event; live = { state, headSha, baseRef,
 * baseTipSha, baseInHead } read at publish time; verdict as read by readVerdict (null when missing); run = { id, attempt,
 * evaluateResult } of THIS workflow run: a verdict from another run or attempt (an artifact replayed into a re-run) is
 * rejected, and a PASS also needs the evaluate job to have succeeded.
 * @returns {{ publish: boolean, code: string, conclusion?: "success"|"failure", title: string, findings: string[] }}
 */
export function decidePublication({ event, verdict, live, run }) {
  const skip = (code, why) => ({ publish: false, code, title: `${code}: ${why}`, findings: [] });
  if (live.state !== "open") return skip("PR_NOT_OPEN", `the pull request is ${live.state}; nothing published`);
  if (live.headSha !== event.headSha) return skip("HEAD_MOVED", `evaluated ${short(event.headSha)}, the pull request head is now ${short(live.headSha)}; the newer event publishes for it`);
  if (event.baseRef !== TARGET_BRANCH || live.baseRef !== TARGET_BRANCH) return skip("NOT_TARGETING_DEVELOP", `the pull request targets ${live.baseRef}, not ${TARGET_BRANCH}; nothing published`);
  const fail = (code, findings) => ({ publish: true, code, conclusion: "failure", title: `TRUSTED_ACCEPTANCE_${code}`, findings });
  if (!verdict) return fail("VERDICT_MISSING", ["the evaluation job left no readable verdict"]);
  if (verdict.headSha !== event.headSha || verdict.baseSha !== event.baseSha) return fail("VERDICT_MISMATCH", [`the verdict is for base ${short(verdict.baseSha)} head ${short(verdict.headSha)}, the event is base ${short(event.baseSha)} head ${short(event.headSha)}`]);
  if (run && (String(verdict.caller?.runId) !== String(run.id) || String(verdict.caller?.runAttempt) !== String(run.attempt))) {
    return fail("VERDICT_MISMATCH", [`the verdict is from run ${verdict.caller?.runId} attempt ${verdict.caller?.runAttempt}, this is run ${run.id} attempt ${run.attempt}`]);
  }
  if (verdict.status === "FAIL") return fail("FAIL", ["a mandatory BASE case failed against the candidate"]);
  if (verdict.status !== "PASS") return fail(`BLOCKED${verdict.code ? `_${verdict.code}` : ""}`, ["the evaluation is BLOCKED: nothing was proven"]);
  if (verdict.evaluator !== EVALUATOR_ID) return fail("VERDICT_MISMATCH", ["a PASS must come from the BASE evaluator"]);
  if (run && run.evaluateResult !== "success") return fail("EVALUATE_JOB_NOT_SUCCESS", [`the evaluate job ended ${run.evaluateResult}`]);
  if (live.baseTipSha !== event.baseSha) return fail("BASE_MOVED", [`evaluated with ${TARGET_BRANCH} at ${short(event.baseSha)}, ${TARGET_BRANCH} is now at ${short(live.baseTipSha)}: update the branch (or close and reopen it) to evaluate against the current BASE`]);
  if (live.baseInHead !== true) return fail("BASE_NOT_IN_HEAD", [`the head does not contain ${TARGET_BRANCH} ${short(event.baseSha)}: the tested tree is not the merge result; merge ${TARGET_BRANCH} into the branch`]);
  return { publish: true, code: "PASS", conclusion: "success", title: "TRUSTED_ACCEPTANCE_PASS", findings: [] };
}

const short = (s) => String(s ?? "none").slice(0, 7);

/** Check-run body. The summary may quote evaluator reasons (candidate text): it goes to the API, never to the log. */
export function checkRunBody({ event, verdict, decision, live, runUrl }) {
  const lines = [
    `${decision.title} for head ${event.headSha} against ${TARGET_BRANCH} ${event.baseSha}.`,
    "",
    `* live: head ${live.headSha}, ${TARGET_BRANCH} tip ${live.baseTipSha}, BASE contained in head: ${live.baseInHead}`,
    `* verdict: ${verdict ? `${verdict.status}${verdict.code ? ` (${verdict.code})` : ""} by ${verdict.evaluator}` : "none"}`,
    ...(verdict?.image ? [`* image: ${verdict.image}`] : []),
    ...(verdict?.manifestDigest ? [`* BASE manifest: ${verdict.manifestDigest}`] : []),
    ...(runUrl ? [`* run: ${runUrl}`] : []),
    ...decision.findings.map((f) => `* ${f}`),
  ];
  for (const f of Array.isArray(verdict?.features) ? verdict.features : []) {
    const cases = Array.isArray(f?.cases) ? f.cases : [];
    lines.push(`* ${f?.slug}: ${cases.filter((c) => c?.result === "PASS").length}/${cases.length} PASS (exit ${f?.exitCode})`);
  }
  const reasons = Array.isArray(verdict?.reasons) ? verdict.reasons.map(String) : [];
  const notes = Array.isArray(verdict?.notes) ? verdict.notes.map(String) : [];
  if (reasons.length) lines.push("", "Reasons:", ...reasons.slice(0, 50).map((r) => `- ${r.slice(0, 500)}`));
  if (notes.length) lines.push("", "Notes:", ...notes.slice(0, 20).map((n) => `- ${n.slice(0, 500)}`));
  lines.push("", "Published by the ai-native-trust App from main. This check never merges.");
  return {
    name: CHECK_NAME,
    head_sha: event.headSha,
    status: "completed",
    conclusion: decision.conclusion,
    external_id: event.baseSha,
    ...(runUrl ? { details_url: runUrl } : {}),
    output: { title: decision.title.slice(0, 250), summary: lines.join("\n").slice(0, 60000) },
  };
}

function ghCli(args, { input, token } = {}) {
  const env = token ? { ...process.env, GH_TOKEN: token } : process.env;
  const r = spawnSync("gh", args, { input, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${(r.stderr || r.stdout).slice(0, 300)}`);
  return r.stdout ? JSON.parse(r.stdout) : null;
}

/** Live state of the pull request and its BASE branch (read with the read-only token). */
export function readLive(repo, number, baseSha, headSha, gh = ghCli) {
  const pr = gh(["api", `repos/${repo}/pulls/${number}`]);
  const tip = gh(["api", `repos/${repo}/git/ref/heads/${TARGET_BRANCH}`]);
  const cmp = gh(["api", `repos/${repo}/compare/${baseSha}...${headSha}`]);
  return {
    state: pr.state,
    headSha: pr.head?.sha,
    baseRef: pr.base?.ref,
    baseTipSha: tip.object?.sha,
    // "ahead" or "identical": every commit of the BASE is in the head
    baseInHead: cmp.status === "ahead" || cmp.status === "identical",
  };
}

/** The publish job. Returns the decision; posts the check only when the decision says so. */
export function publish({ env = process.env, gh = ghCli, log = console.log } = {}) {
  const { GITHUB_REPOSITORY: repo, PR_NUMBER: number, EXPECTED_HEAD_SHA: headSha, BASE_SHA: baseSha, BASE_REF: baseRef } = env;
  if (!repo || !/^[0-9]+$/.test(String(number)) || !SHA.test(String(headSha)) || !SHA.test(String(baseSha))) throw new Error("publish: GITHUB_REPOSITORY, PR_NUMBER, EXPECTED_HEAD_SHA and BASE_SHA are required");
  const event = { headSha, baseSha, baseRef };
  const run = { id: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT, evaluateResult: env.EVALUATE_RESULT };
  if (!run.id || !run.attempt) throw new Error("publish: GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT are required");
  const verdict = readVerdict(env.VERDICT ?? "verdict.json");
  const live = readLive(repo, number, baseSha, headSha, gh);
  const decision = decidePublication({ event, verdict, live, run });
  log(decision.title.replace(/[\r\n]/g, " "));
  if (!decision.publish || env.DRY_RUN === "true") return decision;
  if (!env.POST_TOKEN) throw new Error("publish: POST_TOKEN (the ai-native-trust App token) is required to publish");
  const body = checkRunBody({ event, verdict, decision, live, runUrl: env.RUN_URL });
  const post = (b) => gh(["api", `repos/${repo}/check-runs`, "--method", "POST", "--input", "-"], { input: JSON.stringify(b), token: env.POST_TOKEN });
  const author = (res) => { if (res?.app?.slug !== APP_SLUG) throw new Error(`publish: the check run was authored by '${res?.app?.slug}', expected '${APP_SLUG}'`); return res; };
  if (decision.conclusion !== "success") {
    const res = author(post(body));
    log(`check run ${res.id} '${CHECK_NAME}' ${decision.conclusion} on ${headSha.slice(0, 12)} by app '${res.app.slug}' (${res.app.id})`);
    return decision;
  }
  // A success is never posted directly. The check is created in_progress (not passing), the live state is read again,
  // and only then is the check completed: success if nothing changed, failure otherwise. If the re-read, the completion
  // or the job itself fails or is cancelled, the check stays in_progress, which a required check never accepts. A
  // change after the final read is a post-publication change (TRUSTED-ACCEPTANCE-DEPLOY.md, "Freshness").
  const { conclusion: _c, ...pendingBody } = body;
  const res = author(post({ ...pendingBody, status: "in_progress", output: { title: "TRUSTED_ACCEPTANCE_VERIFYING", summary: "Re-reading the live head and BASE before completing." } }));
  const after = decidePublication({ event, verdict, live: readLive(repo, number, baseSha, headSha, gh), run });
  const final = after.code === "PASS"
    ? { status: "completed", conclusion: "success", output: body.output }
    : { status: "completed", conclusion: "failure", output: { title: `TRUSTED_ACCEPTANCE_CHANGED_DURING_PUBLICATION_${after.code}`, summary: `TRUSTED_ACCEPTANCE_CHANGED_DURING_PUBLICATION_${after.code}: ${after.title}` } };
  author(gh(["api", `repos/${repo}/check-runs/${res.id}`, "--method", "PATCH", "--input", "-"], { input: JSON.stringify(final), token: env.POST_TOKEN }));
  log(`check run ${res.id} '${CHECK_NAME}' ${final.conclusion} on ${headSha.slice(0, 12)} by app '${res.app.slug}' (${res.app.id}): ${final.output.title}`);
  return after.code === "PASS" ? decision : { ...after, publish: true, conclusion: "failure", title: final.output.title };
}

function main() {
  const [cmd, ...a] = process.argv.slice(2);
  const opt = (n) => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : undefined; };
  if (cmd === "run") {
    const run = { id: process.env.GITHUB_RUN_ID ?? null, attempt: process.env.GITHUB_RUN_ATTEMPT ?? null };
    const v = runFromBase({ repo: resolve(opt("--repo") ?? "."), base: opt("--base"), head: opt("--head"), out: opt("--out") ?? "verdict.json", run });
    // only codes and SHAs reach the log: reasons may quote candidate output (they are in the verdict artifact)
    console.log(`trusted acceptance (caller): ${v.status}${v.code ? ` ${v.code}` : ""} base ${String(v.baseSha).slice(0, 12)} head ${String(v.headSha).slice(0, 12)}`);
    if (v.evaluator === CALLER_ID) console.log(v.reasons[0]);
    process.exitCode = v.status === "PASS" ? 0 : 1;
  } else if (cmd === "publish") {
    publish();
  } else {
    console.error("usage: trusted-acceptance.mjs run --repo <base checkout> --base <sha> --head <sha> --out <file> | publish");
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
