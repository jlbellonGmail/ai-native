// `acceptance-analyze` job of merge-gate.yml: the trusted acceptance verdict path (spec 002 RF-25, RF-31; plan "Trusted verdict path").
// Runs from the TRUSTED platform checkout (main) and reads the candidate ONLY as Git objects of the exact head SHA:
// size-bounded, parsed as JSON/Markdown, never executed, imported, installed or checked out. It holds no secret and
// writes one schema-checked verdict JSON; a separate `publish` job (not here) posts it under the trust App identity.
//
// node runtime/acceptance/verdict.mjs --repo <dir> --base <sha> --head <sha> [--closure <artifact dir>] [--run <json>] --out <file>
import { execFileSync } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { detectDowngrades } from "./downgrade.mjs";
import { canonical, featuresCoveringChanges, sha256 } from "./evidence.mjs";
import { TIER_RANK, validateContract } from "./contract.mjs";
import { validatePlan } from "./plan.mjs";
import { classifyFeature } from "./spec-acceptance.mjs";
import { parseStructured, evaluateObserved, caseStatus } from "./results-parser.mjs";
import { consolidate } from "./result.mjs";
import { buildGraph } from "./graph.mjs";
import { analyzeImpact, gitRefResolver } from "./impact.mjs";
import { PINNABLE_TIERS, caseDefinitionFindings, loaderDigest, pinnedClosureAt, pinnedMetaProblem, pinnedSelection } from "./case-pinning.mjs";
import { CODEOWNERS_PATHS, targetProtection } from "./target-protection.mjs";

const MAX_BYTES = 1024 * 1024;
const MAX_RAW = 8 * 1024 * 1024;
const SHA = /^[0-9a-f]{40}$/;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const RUNNER_ID = /^[a-z][a-z0-9-]{0,62}$/;
const CONTRACT = "acceptance/validation-contract.json";
const CUTOFF = "acceptance/legacy-cutoff.json";
const MANIFEST = "acceptance/dependency-manifest.json";
// the only producing workflow whose artifact the closure accepts (002 RF-31)
export const CLOSURE_WORKFLOW = ".github/workflows/ci.yml";

function gitBlob(repo, sha, path) {
  try {
    const size = Number(execFileSync("git", ["cat-file", "-s", `${sha}:${path}`], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
    if (!Number.isFinite(size) || size > MAX_BYTES) return { tooLarge: true };
    return { text: execFileSync("git", ["cat-file", "blob", `${sha}:${path}`], { cwd: repo, encoding: "utf8", maxBuffer: MAX_BYTES + 1024, stdio: ["ignore", "pipe", "ignore"] }) };
  } catch {
    return { absent: true };
  }
}
// raw bytes of a Git object (dataset digests are computed on bytes, never on decoded text)
function gitBytes(repo, sha, path) {
  try {
    const size = Number(execFileSync("git", ["cat-file", "-s", `${sha}:${path}`], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
    if (!Number.isFinite(size) || size > MAX_BYTES) return null;
    return execFileSync("git", ["cat-file", "blob", `${sha}:${path}`], { cwd: repo, maxBuffer: MAX_BYTES + 1024, stdio: ["ignore", "pipe", "ignore"] });
  } catch { return null; }
}
const objectId = (repo, sha, path) => {
  try { return execFileSync("git", ["rev-parse", "--verify", "--quiet", `${sha}:${path}`], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return null; }
};
// null (not []) when the listing fails: the surface reports it as unresolved
const filesUnder = (repo, sha, dir) => {
  try { return execFileSync("git", ["ls-tree", "-r", "-z", "--name-only", sha, "--", dir], { cwd: repo, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }).split("\0").filter(Boolean); } catch { return null; }
};
// the code that PRODUCES the closure artifact: the CI workflow plus the transitive relative imports of the closure
// entry point, read from Git objects of one revision (never executed)
export const CLOSURE_ENTRY = "runtime/acceptance/ci-closure.mjs";
export function producerSurface(repo, rev, closureWorkflow = CLOSURE_WORKFLOW) {
  const seen = new Set([closureWorkflow]);
  const queue = [CLOSURE_ENTRY];
  while (queue.length && seen.size < 500) {
    const f = queue.shift();
    if (seen.has(f)) continue;
    seen.add(f);
    const b = gitBlob(repo, rev, f);
    if (b.text === undefined) continue;
    for (const m of b.text.matchAll(/(?:from|import)\s*\(?\s*"(\.{1,2}\/[^"]+)"/g)) {
      const parts = f.split("/").slice(0, -1);
      for (const seg of m[1].split("/")) { if (seg === "..") parts.pop(); else if (seg !== ".") parts.push(seg); }
      queue.push(parts.join("/"));
    }
  }
  return [...seen].sort();
}
/**
 * Independent re-review N5: the closure job runs the candidate's own producer code. When that code differs from
 * BASE (the protected branch the PR targets), the artifact's metadata is candidate-authored and cannot close the
 * feature: BLOCKED for a human, never PASS.
 */
export function producerChanges(repo, base, head, closureWorkflow = CLOSURE_WORKFLOW) {
  const paths = [...new Set([...producerSurface(repo, base, closureWorkflow), ...producerSurface(repo, head, closureWorkflow)])].sort();
  return paths.filter((p) => objectId(repo, base, p) !== objectId(repo, head, p));
}

const asJson = (b) => (b.text === undefined ? null : (() => { try { return JSON.parse(b.text); } catch { return { __invalid: true }; } })());
// one descriptor: the file that is size-checked is the file that is read (no check-then-read race)
const readBounded = (file, max) => {
  let fd;
  // never follow a symlink planted in a downloaded artifact (O_NOFOLLOW where the OS has it)
  try { fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); } catch { return null; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > max) return null;
    return readFileSync(fd, "utf8");
  } catch { return null; } finally { closeSync(fd); }
};

/**
 * 002 RF-31: the closure result of each changed REQUIRED feature, derived HERE (trusted code) from the raw
 * structured output the CI job produced, matched against the candidate plan and contract read as Git objects.
 * `run` = the producing run as read from the GitHub API by the workflow: { path, event, headSha, id, attempt }.
 */
/**
 * Anchors: `ACCEPTANCE_RAW_DIGEST {slug, runnerId, digest}` lines the producer wrote to the job log from memory.
 * Exactly one per (slug, runner): a missing, duplicated or conflicting anchor (another process of the job writing
 * to the log or to the artifact) is BLOCKED, never PASS.
 */
export function parseAnchors(logText) {
  const map = new Map();
  for (const m of String(logText ?? "").matchAll(/ACCEPTANCE_RAW_DIGEST (\{[^\r\n]{0,900}\})/g)) {
    let a;
    try { a = JSON.parse(m[1]); } catch { continue; }
    if (typeof a?.slug !== "string" || typeof a?.runnerId !== "string") continue;
    const k = `${a.slug}/${a.runnerId}`;
    map.set(k, [...(map.get(k) ?? []), a]);
  }
  return map;
}

export function deriveClosure({ repo, base = null, head, slugs, closureDir, run, closureLog = null, closureWorkflow = CLOSURE_WORKFLOW }) {
  const reasons = [];
  if (closureLog === null) return { status: "BLOCKED", reasons: ["no producing-job log to anchor the raw outputs"], features: [] };
  const anchors = parseAnchors(closureLog);
  if (!run || run.path !== closureWorkflow || run.event !== "pull_request" || run.headSha !== head) {
    return { status: "BLOCKED", reasons: ["the producing run is not the registered CI workflow for this pull_request head SHA"], features: [] };
  }
  const read = (p) => gitBlob(repo, head, p);
  const contract = asJson(read(CONTRACT));
  const cutoff = asJson(read(CUTOFF));
  // R-1: the cases of a feature whose plan exists at BASE are the BASE cases, run from BASE bytes (case-pinning.mjs)
  const pinnedBase = base ? pinnedClosureAt(repo, base) : { status: "ABSENT", reasons: [] };
  const baseCutoff = base ? asJson(gitBlob(repo, base, CUTOFF)) : null;
  const ownLoader = loaderDigest();
  const features = [];
  const headVc = contract && !contract.__invalid ? validateContract(contract) : { ok: false, errors: ["no valid validation contract at the head SHA"], runners: new Map() };
  // the head's spec judged as a spec (no cutoff: reclassification is a downgrade, decided elsewhere), its plan against
  // it, and every mandatory case's minimum tier against its head runner's tier
  const headPlanProblems = (slug) => {
    const headCls = classifyFeature({ slug, specText: read(`specs/${slug}/spec.md`).text ?? "", legacySlugs: [] });
    if (headCls.kind !== "REQUIRED") return [];
    if (!headVc.ok) return headVc.errors.slice(0, 5);
    const headPlan = asJson(read(`specs/${slug}/acceptance/plan.json`));
    if (!headPlan || headPlan.__invalid) return ["no valid acceptance plan at the head SHA"];
    const out = validatePlan(headPlan, { spec: headCls.parsed, runners: headVc.runners, readFile: (rel) => gitBytes(repo, head, rel) }).errors.slice(0, 10);
    // the tier check reads only a plan the validator accepted (a malformed case is already one of its errors)
    if (out.length) return out;
    for (const k of (Array.isArray(headPlan.cases) ? headPlan.cases : []).filter((x) => x?.mandatory)) {
      const tier = headVc.runners.get(k.runner)?.isolation;
      if (tier && !(TIER_RANK[tier] >= TIER_RANK[k.minTier ?? "restricted"])) out.push(`case ${String(k.id).slice(0, 80)} needs tier ${String(k.minTier).slice(0, 40)}, above its runner's ${tier}`);
    }
    return out.slice(0, 5);
  };
  for (const slug of slugs) {
    if (!SLUG.test(slug)) { reasons.push("invalid feature slug"); continue; }
    const established = base !== null && gitBlob(repo, base, `specs/${slug}/acceptance/plan.json`).text !== undefined;
    // an established feature is classified by the BASE spec and cutoff when BASE pins its cases: the candidate
    // cannot move it into its own cutoff to skip the BASE results (Codex review of 0115f5b)
    const byBase = established && pinnedBase.status !== "ABSENT" && pinnedBase.status !== "UNPINNED";
    const spec = byBase ? gitBlob(repo, base, `specs/${slug}/spec.md`) : read(`specs/${slug}/spec.md`);
    const clsCutoff = byBase ? baseCutoff : cutoff;
    const cls = classifyFeature({ slug, specText: spec.text ?? "", legacySlugs: Array.isArray(clsCutoff?.slugs) ? clsCutoff.slugs : [] });
    if (cls.kind !== "REQUIRED") { features.push({ slug, classification: cls.kind, status: cls.kind === "LEGACY" ? "NOT_APPLICABLE" : "BLOCKED", reasons: cls.reasons }); continue; }
    if (established && pinnedBase.status === "INVALID") { features.push({ slug, classification: "REQUIRED", status: "BLOCKED", pinned: true, reasons: pinnedBase.reasons.slice(0, 5).map((r) => `BASE case pinning: ${r}`) }); continue; }
    const pinned = established && pinnedBase.status === "PINNED";
    const src = pinned ? base : head;
    // deleting a REQUIRED feature (its spec or plan) stays BLOCKED with no human path, pinned or not (R5-1, R5-7)
    if (pinned && (read(`specs/${slug}/acceptance/plan.json`).text === undefined || read(`specs/${slug}/spec.md`).text === undefined)) { features.push({ slug, classification: "REQUIRED", status: "BLOCKED", pinned, reasons: ["the candidate deletes the spec or plan of a REQUIRED feature established at BASE"] }); continue; }
    // the candidate's own spec, plan and contract must still be coherent, as r3 required of every head (Codex pre-merge
    // review of 6b77785). Parsed and validated only; nothing of the head runs here. It never short-circuits the BASE
    // results: a FAIL stays FAIL, and an incoherent head turns only a PASS into BLOCKED (below). Reclassification
    // (a head cutoff, a spec that is no longer REQUIRED) is the downgrade detector's and the human's, not this check's.
    const headProblems = pinned ? headPlanProblems(slug) : [];
    const plan = asJson(gitBlob(repo, src, `specs/${slug}/acceptance/plan.json`));
    const ruleContract = pinned ? pinnedBase.contract : contract;
    const vc = ruleContract && !ruleContract.__invalid ? validateContract(ruleContract) : { ok: false, errors: [`no valid validation contract at the ${pinned ? "BASE" : "head"} SHA`], runners: new Map() };
    const where = pinned ? "BASE" : "head";
    if (!plan || plan.__invalid || !vc.ok) { features.push({ slug, classification: "REQUIRED", status: "BLOCKED", pinned, reasons: [...vc.errors.slice(0, 5), ...(!plan || plan.__invalid ? [`no valid acceptance plan at the ${where} SHA`] : [])] }); continue; }
    // a pinned feature is judged on the BASE spec it was established with (the candidate's spec is SUT data)
    const specCls = pinned ? classifyFeature({ slug, specText: gitBlob(repo, base, `specs/${slug}/spec.md`).text ?? "", legacySlugs: Array.isArray(baseCutoff?.slugs) ? baseCutoff.slugs : [] }) : cls;
    if (specCls.kind !== "REQUIRED") { features.push({ slug, classification: "REQUIRED", status: "BLOCKED", pinned, reasons: [`the BASE spec of ${slug} is not a REQUIRED feature: ${specCls.reasons?.[0] ?? specCls.kind}`] }); continue; }
    // the plan is judged HERE (AC coverage, matrix, datasets by bytes), not trusted from the candidate job (N5)
    const pv = validatePlan(plan, { spec: specCls.parsed, runners: vc.runners, readFile: (rel) => gitBytes(repo, src, rel) });
    if (!pv.ok) { features.push({ slug, classification: "REQUIRED", status: "BLOCKED", pinned, reasons: pv.errors.slice(0, 10).map((e) => `plan: ${e}`) }); continue; }
    const mandatory = (plan.cases ?? []).filter((c) => c.mandatory);
    const results = [];
    const tiersOf = [];
    // 002 RF-32 at merge: a seeded-failure run is history the CI closure of one commit cannot verify (the local
    // ledger is circuit evidence only), so every criterion needs a rejection-expecting mandatory case here
    for (const cr of plan.criteria ?? []) {
      if (!mandatory.some((k) => k.ac.includes(cr.id) && k.expected === "reject")) {
        results.push({ id: `seeded-failure:${cr.id}`, status: "BLOCKED", reason: `RF-32: ${cr.id} has no rejection-expecting mandatory case; a seeded-failure run is not verifiable at merge` });
      }
    }
    for (const runnerId of [...new Set(mandatory.map((c) => c.runner))].sort()) {
      const ids = mandatory.filter((c) => c.runner === runnerId).map((c) => c.id);
      const runner = vc.runners.get(runnerId);
      const meta = RUNNER_ID.test(runnerId) ? readBounded(join(closureDir, slug, `${runnerId}.json`), MAX_BYTES) : null;
      const raw = RUNNER_ID.test(runnerId) ? readBounded(join(closureDir, slug, `${runnerId}.out`), MAX_RAW) : null;
      let m = null;
      try { m = meta === null ? null : JSON.parse(meta); } catch { m = null; }
      if (!runner || m === null || raw === null) { for (const id of ids) results.push({ id, status: "BLOCKED", reason: "no raw structured output for this runner in the CI artifact" }); continue; }
      if (m.outputDigest !== (raw ? `sha256:${sha256(raw)}` : null)) { for (const id of ids) results.push({ id, status: "BLOCKED", reason: "raw output does not match its recorded digest" }); continue; }
      const an = anchors.get(`${slug}/${runnerId}`) ?? [];
      if (an.length !== 1 || (an[0].digest ?? null) !== m.outputDigest) { for (const id of ids) results.push({ id, status: "BLOCKED", reason: `raw output is not anchored exactly once in the producing job log (${an.length} anchor(s))` }); continue; }
      // R-1: a pinned feature's output counts only when it came from the BASE bytes of this BASE, through the platform
      // loader, with no loader violation (a run of the candidate's own cases is not this feature's evidence)
      if (pinned) {
        // the producer pins node runners at these tiers only; any other transcript is not a pinned run (Codex 35c0a09)
        if (runner.executable !== "node" || !PINNABLE_TIERS.has(runner.isolation)) { for (const id of ids) results.push({ id, status: "BLOCKED", reason: "BASE pinning supports node runners at the restricted or node-permission tier only" }); continue; }
        const problem = pinnedMetaProblem(m, an[0], { base, manifestDigest: pinnedBase.manifestDigest });
        if (problem) { for (const id of ids) results.push({ id, status: "BLOCKED", reason: problem }); continue; }
        // the loader of a pinned run must be BASE's (the analyzer's own): another loader is unverifiable evidence
        if (m.pinned.loader !== ownLoader) { for (const id of ids) results.push({ id, status: "BLOCKED", reason: "the pinned run used a case loader other than BASE's: its evidence cannot be verified" }); continue; }
      }
      if (m.status !== "RAN") { for (const id of ids) results.push({ id, status: "BLOCKED", reason: `runner did not run: ${(m.reasons ?? [])[0] ?? m.status}` }); continue; }
      // the recorded tier must be the contract's, and at or above every case's minimum (RF-33)
      if (m.tier !== runner.isolation) { for (const id of ids) results.push({ id, status: "BLOCKED", reason: "recorded isolation tier differs from the validation contract" }); continue; }
      const low = mandatory.filter((c) => c.runner === runnerId && !(TIER_RANK[m.tier] >= TIER_RANK[c.minTier ?? "restricted"]));
      for (const c of low) results.push({ id: c.id, status: "BLOCKED", reason: `runner tier ${m.tier} is below the case minimum ${c.minTier}` });
      if (low.length) { for (const id of ids.filter((x) => !low.some((c) => c.id === x))) results.push({ id, status: "BLOCKED", reason: "a sibling case of this runner is below its minimum tier" }); continue; }
      // status, exit code and tier above are artifact metadata: they must equal the record anchored in memory
      const a0 = an[0];
      if (!Object.hasOwn(a0, "status")) { for (const id of ids) results.push({ id, status: "BLOCKED", reason: "the anchor comes from a closure producer older than this analyzer (no status, exit code or tier): re-run the closure with the current platform" }); continue; }
      if (a0.status !== m.status || a0.exitCode !== (m.exitCode ?? null) || a0.tier !== m.tier) { for (const id of ids) results.push({ id, status: "BLOCKED", reason: "runner metadata in the artifact differs from the record anchored in the producing job log" }); continue; }
      tiersOf.push(`${runnerId}:${m.tier}`);
      const parsed = parseStructured(runner.format, raw);
      const ev = evaluateObserved({ expectedIds: ids, observed: parsed.cases, parseErrors: parsed.errors, minObserved: ruleContract.minObservedCases, exitCode: Number.isInteger(m.exitCode) ? m.exitCode : 1 });
      for (const id of ids) results.push({ id, status: caseStatus(ev, id), reason: ev.reasons[0] });
    }
    // the pinned run used the BASE configuration files of its runners: a candidate that changes them is told so
    const configDiffers = pinned ? [...new Set([...vc.runners.values()].filter((r) => mandatory.some((c) => c.runner === r.id)).flatMap((r) => r.configFiles ?? []))].filter((p) => objectId(repo, base, p) !== objectId(repo, head, p)).sort() : [];
    const c = consolidate(results);
    const headBlocks = headProblems.length && c.status === "PASS";
    features.push({ slug, classification: "REQUIRED", status: headBlocks ? "BLOCKED" : c.status, reasons: [...c.reasons.slice(0, 5), ...headProblems.map((e) => `head plan: ${e}`)].slice(0, 10), tiers: tiersOf, pinned, ...(configDiffers.length ? { configDiffers } : {}) });
  }
  const worst = features.some((f) => f.status === "FAIL") ? "FAIL" : features.some((f) => f.status !== "PASS" && f.status !== "NOT_APPLICABLE") ? "BLOCKED" : "PASS";
  return { status: reasons.length ? "BLOCKED" : worst, reasons, features, runId: run.id, runAttempt: run.attempt ?? null };
}

/** @returns verdict { schemaVersion, headSha, baseSha, status: PASS|NEEDS_HUMAN|BLOCKED|FAIL, findings, reasons, closure } */
/**
 * `protection` (the trusted CLI always passes it): { rules, requiredContext, mode, expectedBaseTip, codeownersErrors }
 * read from the API by the analyze job (null when unreadable), or { missing: true }. With it, `base` must be the live
 * target branch TIP and the head must contain it (R-2), and the target branch must hold the strict / code-owner
 * preconditions (R-2, R-3). Anything missing or unreadable is BLOCKED.
 */
export function analyze({ repo, base, head, closureDir = null, run = null, closureLog = null, closureWorkflow = CLOSURE_WORKFLOW, protection = null }) {
  const reasons = [];
  if (!SHA.test(String(base)) || !SHA.test(String(head))) return { schemaVersion: 1, headSha: head ?? null, baseSha: base ?? null, status: "BLOCKED", findings: [], reasons: ["base and head must be full commit SHAs"] };
  if (protection?.missing) reasons.push("no target branch rules were given to the analyzer: R-2/R-3 cannot be verified (pass --target-rules, --required-context and --protection-mode)");
  else if (protection) {
    // R-2: the policy is the live target tip's, and the candidate must already contain it: a verdict against an older
    // merge base, or a tip that moved since the event, would judge an older policy than the one the merge produces
    if (!("expectedBaseTip" in protection)) reasons.push("the live target branch tip was not given: the evaluated base cannot be checked against it (R-2)");
    else if (protection.expectedBaseTip !== base) reasons.push(`the target branch tip is ${String(protection.expectedBaseTip ?? "unreadable").slice(0, 40)}, not the evaluated base ${base}: re-run on the current tip (R-2)`);
    let contains = false;
    try { execFileSync("git", ["merge-base", "--is-ancestor", base, head], { cwd: repo, stdio: "ignore" }); contains = true; } catch { contains = false; }
    if (!contains) reasons.push("the candidate does not contain the current tip of the target branch: update the branch so the verdict judges the policy the merge will produce (R-2)");
    // the CODEOWNERS GitHub uses is the first that EXISTS in its lookup order; if that one cannot be read (over the
    // size bound), coverage cannot be checked: its text is null, which is BLOCKED (never a fall-through to another)
    // precedence from ONE successful tree listing (a lookup that fails is BLOCKED, never "absent")
    let present = null;
    // modes are kept (Codex reviews of c9c829a and e2d35d3): a DIRECTORY at a higher-priority path is not a CODEOWNERS
    // file and is skipped; a regular file (100644/100755) is the one in use; a symlink or submodule there is BLOCKED,
    // never parsed as text and never a fall-through to a lower-priority file
    let entries = null;
    try {
      entries = new Map(execFileSync("git", ["ls-tree", "-z", base, "--", ...CODEOWNERS_PATHS], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
        .split("\0").filter(Boolean).map((e) => /^(\d+) (\w+) [0-9a-f]+\t(.*)$/s.exec(e)).filter(Boolean).map((m) => [m[3], { mode: m[1], type: m[2] }]));
    } catch { entries = null; }
    const consumerMode = protection.mode === "consumer"; // CODEOWNERS is an R-3 (consumer) precondition only
    if (entries === null && consumerMode) reasons.push("the CODEOWNERS locations at the target tip could not be listed (R-3)");
    let usedPath;
    let unsupported = false;
    for (const p of entries ? CODEOWNERS_PATHS : []) {
      const e = entries.get(p);
      if (!e || e.type === "tree") continue;
      usedPath = p;
      unsupported = !(e.type === "blob" && (e.mode === "100644" || e.mode === "100755"));
      break;
    }
    if (unsupported && consumerMode) reasons.push(`the CODEOWNERS location ${usedPath} at the target tip is a symlink or submodule: the file GitHub uses cannot be verified (R-3)`);
    const owners = usedPath ? { path: usedPath, text: unsupported ? null : gitBlob(repo, base, usedPath).text ?? null } : null;
    const t = targetProtection({ rules: protection.rules ?? null, requiredContext: protection.requiredContext, mode: protection.mode, callerPath: closureWorkflow, codeowners: owners, codeownersErrors: protection.codeownersErrors ?? null, appId: protection.appId ?? null, workflowFiles: filesUnder(repo, base, ".github/workflows") });
    reasons.push(...t.reasons);
  }
  // NUL-delimited: line output quotes non-ASCII paths, and anchored patterns would miss them
  const changed = execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", base, head], { cwd: repo, encoding: "utf8" }).split("\0").filter(Boolean);
  const slugs = [...new Set(changed.map((p) => /^specs\/([^/]+)\/(spec\.md|acceptance\/plan\.json)$/.exec(p)?.[1]).filter(Boolean))].sort();
  const featureSlugs = [...new Set(changed.map((p) => /^specs\/([^/]+)\//.exec(p)?.[1]).filter(Boolean))].sort();
  const read = (sha, p) => gitBlob(repo, sha, p);
  const findings = [];
  const specSlugs = (sha) => { try { return execFileSync("git", ["ls-tree", "-d", "--name-only", `${sha}:specs`], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n").filter(Boolean).map((p) => p.replace(/^specs\//, "")); } catch { return []; } };
  // a feature whose acceptance was established at BASE (plan present) may not be moved into a new cutoff (N4)
  const established = (sha) => {
    try {
      return execFileSync("git", ["ls-tree", "-r", "--name-only", sha, "--", "specs"], { cwd: repo, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] })
        .split("\n").map((p) => /^specs\/([^/]+)\/acceptance\/plan\.json$/.exec(p)?.[1]).filter((s) => s && SLUG.test(s));
    } catch { return []; }
  };
  const shared = (sha) => ({ contract: asJson(read(sha, CONTRACT)), cutoff: asJson(read(sha, CUTOFF)), manifest: asJson(read(sha, MANIFEST)), specSlugs: specSlugs(sha) });
  for (const p of [CONTRACT, CUTOFF, MANIFEST]) if (read(head, p).tooLarge) reasons.push(`${p} exceeds the size bound`);
  const b0 = { ...shared(base), establishedSlugs: established(base) };
  const h0 = shared(head);
  // a code-only change still closes every feature whose plan (BASE or head) declares a changed path as a case input
  const plansAt = (sha, contract) => established(sha).map((s) => ({ slug: s, plan: asJson(read(sha, `specs/${s}/acceptance/plan.json`)), contract: contract && !contract.__invalid ? contract : null })).filter((x) => x.plan && !x.plan.__invalid);
  // R-1: a change to anything the BASE pinned cases depend on (their root, declared SUT modules or SUT artifacts)
  // selects every feature established at a pinning BASE (Codex review of 79b8f00)
  for (const s of pinnedSelection(repo, base, changed, b0.establishedSlugs)) if (!featureSlugs.includes(s)) featureSlugs.push(s);
  for (const s of featuresCoveringChanges([...plansAt(base, b0.contract), ...plansAt(head, h0.contract)], changed)) if (!featureSlugs.includes(s)) featureSlugs.push(s);
  featureSlugs.sort();
  if (h0.contract?.__invalid || h0.cutoff?.__invalid) reasons.push("candidate acceptance governance data is not valid JSON");
  // a malformed BASE or head document that the comparison cannot read is BLOCKED with a reason, never a crash without
  // a verdict (Codex review of ecd85d6)
  const downgrades = (what, b, h) => {
    try { return detectDowngrades(b, h).findings; } catch {
      // a fixed message: the exception text can carry candidate data (Codex review of 1d916a1)
      reasons.push(`${what}: the downgrade comparison cannot read it`);
      return [];
    }
  };
  findings.push(...downgrades("acceptance governance data", { ...b0, plan: null, specText: null }, { ...h0, plan: null, specText: null }));
  // R-1: the case definitions (pinned root, its manifest, the pinning, the plan of a BASE-pinned feature) of the BASE
  // and the candidate. The verdict runs the BASE bytes, so a candidate edit cannot change this verdict; it becomes the
  // BASE of the next one, so it is a governance finding (a path test over declared roots, not a discovery)
  findings.push(...caseDefinitionFindings({ changed, baseContract: b0.contract, headContract: h0.contract, establishedAtBase: b0.establishedSlugs }));
  // with established features at BASE, a BASE that pins no cases (or pins them invalidly) cannot keep the candidate
  // from editing the cases that judge it, whichever feature the change selects: never a silent PASS (Codex review of
  // 0115f5b; the removed static check used to cover helper edits here)
  if (b0.establishedSlugs.length) {
    const pb = pinnedClosureAt(repo, base);
    if (pb.status === "UNPINNED" || pb.status === "ABSENT") findings.push({ kind: "CASES_NOT_PINNED", detail: "the BASE validation contract pins no cases (no casePinning): the established features' cases are candidate-editable" });
    else if (pb.status === "INVALID") findings.push({ kind: "CASE_PINNING_INVALID", detail: `the BASE case pinning is invalid: ${pb.reasons[0] ?? "unknown"}` });
  }
  for (const slug of slugs) {
    const pb = read(base, `specs/${slug}/acceptance/plan.json`);
    const ph = read(head, `specs/${slug}/acceptance/plan.json`);
    const sb = read(base, `specs/${slug}/spec.md`);
    const sh = read(head, `specs/${slug}/spec.md`);
    if (ph.tooLarge || sh.tooLarge) { reasons.push(`specs/${slug} acceptance data exceeds the size bound`); continue; }
    if (asJson(ph)?.__invalid) reasons.push(`specs/${slug}/acceptance/plan.json is not valid JSON`);
    const own = downgrades(SLUG.test(slug) ? `specs/${slug}/acceptance/plan.json` : "an acceptance plan with an invalid feature slug", { contract: null, cutoff: null, plan: asJson(pb), specText: sb.text ?? null }, { contract: null, cutoff: null, plan: asJson(ph), specText: sh.text ?? null });
    findings.push(...own.map((f) => ({ ...f, slug })));
  }
  // 003 RF-2: consumers affected by a declared provider contract change need their own closure, each once.
  // The BASE graph is analysed too (union of consumers): deleting or editing the manifest in the candidate can
  // never drop an obligation the BASE graph imposes (independent re-review N1); the edit itself is a finding above.
  const decl = asJson(read(head, "acceptance/contract-changes.json"));
  if (decl?.__invalid) reasons.push("acceptance/contract-changes.json is not valid JSON");
  const consumers = new Set();
  for (const [label, manifest] of [["BASE", b0.manifest], ["head", h0.manifest]]) {
    if (manifest === null) continue;
    if (manifest.__invalid) { reasons.push(`${label} acceptance/dependency-manifest.json is not valid JSON`); continue; }
    const g = buildGraph(manifest);
    if (!g.ok) { reasons.push(...g.errors.map((e) => `${label} manifest: ${e}`)); continue; }
    // a declaration names a provider/contract of one graph; on the other graph it is not an error
    const own = (decl?.changes ?? []).filter((d) => g.graph.modules.includes(d?.providerId) && g.graph.contractPath(d.providerId, d.contractId) !== null);
    const impact = analyzeImpact({ graph: g.graph, changedPaths: changed, declarations: own, resolveRef: gitRefResolver(repo) });
    if (impact.status !== "OK") reasons.push(...impact.errors.map((e) => `impact (${label} graph): ${e}`));
    else for (const c of impact.consumers) consumers.add(c);
  }
  if (consumers.size) {
    const mapped = new Set();
    // BASE plans count too: moving a moduleId to another plan in the candidate cannot displace a BASE feature
    for (const sha of [base, head]) {
      for (const s of specSlugs(sha)) {
        const plan = SLUG.test(s) ? asJson(read(sha, `specs/${s}/acceptance/plan.json`)) : null;
        if (plan && !plan.__invalid && consumers.has(plan.moduleId)) { mapped.add(plan.moduleId); if (!featureSlugs.includes(s)) featureSlugs.push(s); }
      }
    }
    // an affected consumer module with no feature plan at the head cannot be closed: fail closed, never skipped
    for (const c of consumers) if (!mapped.has(c)) reasons.push(`impact: affected consumer module ${c} has no acceptance plan at the head SHA`);
    featureSlugs.sort();
  }
  // merge closure: without the CI artifact of this exact head, a changed feature's acceptance is BLOCKED (RF-31)
  // computed for every change, not only when a feature is selected: a caller-only edit (its Environment or reviewer
  // inputs) is a finding even when no feature closes (Codex review of 8248c5b)
  const producer = producerChanges(repo, base, head, closureWorkflow);
  // audit N-58: a candidate that changes the closure producer (ci.yml, ci-closure.mjs and its imports, or the
  // consumer's caller workflow) produced its own artifact. The closure is still derived (a FAIL stays FAIL, a missing
  // or unanchored output stays BLOCKED), but its PASS can never close silently: it is the governance finding
  // CLOSURE_PRODUCER_CHANGED, which only the human Environment approval clears. BLOCKED here had no human path.
  for (const p of producer) findings.push({ kind: "CLOSURE_PRODUCER_CHANGED", detail: `${p} differs from BASE: the closure artifact was produced by candidate code` });
  const closure = closureDir && existsSync(closureDir)
    ? deriveClosure({ repo, base, head, slugs: featureSlugs, closureDir, run, closureLog, closureWorkflow })
    : { status: featureSlugs.length ? "BLOCKED" : "PASS", reasons: featureSlugs.length ? ["no CI closure artifact for this head SHA"] : [], features: [] };
  // R-1: a feature whose cases are not BASE-pinned was judged by the candidate's own cases: never a silent PASS
  for (const f of closure.features ?? []) {
    if (f.classification === "REQUIRED" && f.pinned === false) findings.push({ kind: "CASES_NOT_PINNED", slug: f.slug, detail: `the cases of ${f.slug} are not pinned by the BASE contract: they are the candidate's own (land them first through a reviewed prerequisite change)` });
    for (const c of f.configDiffers ?? []) findings.push({ kind: "PINNED_CONFIG_DIFFERS", slug: f.slug, detail: `${c}: the pinned run used the BASE bytes; the candidate changes them` });
  }
  let status;
  if (reasons.length || closure.status === "BLOCKED") status = "BLOCKED";
  else if (closure.status === "FAIL") status = "FAIL";
  else {
    // review finding 5: a merge closure that did not run in the container tier shared the CI job with other
    // candidate code (restricted is labelled not isolated); it may close only through the human decision
    for (const f of closure.features ?? []) {
      for (const t of f.tiers ?? []) if (!t.endsWith(":container")) findings.push({ kind: "CLOSURE_NOT_ISOLATED", slug: f.slug, detail: `${t.split(":")[0]} ran at tier ${t.split(":")[1]} (not isolated) in the CI closure` });
    }
    status = findings.length ? "NEEDS_HUMAN" : "PASS";
  }
  return { schemaVersion: 1, headSha: head, baseSha: base, status, findings, reasons: [...reasons, ...closure.reasons], closure, digest: sha256(canonical({ findings, closure: closure.features })) };
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  const a = process.argv.slice(2);
  const v = (n) => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : undefined; };
  let run = null;
  try { run = v("--run") ? JSON.parse(v("--run")) : null; } catch { run = null; }
  const closureLog = v("--closure-log") ? readBounded(resolve(v("--closure-log")), 16 * 1024 * 1024) : null;
  const closureWorkflow = v("--closure-workflow") ?? CLOSURE_WORKFLOW;
  // --target-rules <file> --required-context <check> [--protection-mode platform|consumer]: an unreadable or invalid
  // rules file is null, which targetProtection reports as BLOCKED (fail closed)
  // the protection inputs are mandatory for the CLI (the trusted workflows): omitting them is BLOCKED, never a skip
  const json = (flag) => { try { const t = v(flag) ? readBounded(resolve(v(flag)), 4 * 1024 * 1024) : null; return t === null ? null : JSON.parse(t); } catch { return null; } };
  const protection = a.includes("--target-rules")
    ? {
      rules: json("--target-rules"),
      requiredContext: v("--required-context") ?? "",
      mode: v("--protection-mode") ?? "",
      codeownersErrors: json("--codeowners-errors"),
      // mandatory: the live tip read by the workflow (absent or malformed -> null -> BLOCKED)
      expectedBaseTip: /^[0-9a-f]{40}$/.test(v("--expected-base-tip") ?? "") ? v("--expected-base-tip") : null,
      appId: /^[1-9][0-9]{0,12}$/.test(v("--required-integration-id") ?? "") ? Number(v("--required-integration-id")) : null,
    }
    : { missing: true };
  const verdict = analyze({ repo: resolve(v("--repo") ?? "."), base: v("--base"), head: v("--head"), closureDir: v("--closure") ? resolve(v("--closure")) : null, run, closureLog, closureWorkflow, protection });
  // R-4: the run attempt of THIS analysis, which an approval token must name (from the job environment, never the PR)
  const runId = process.env.GITHUB_RUN_ID, runAttempt = process.env.GITHUB_RUN_ATTEMPT;
  if (/^[0-9]+$/.test(runId ?? "") && /^[0-9]+$/.test(runAttempt ?? "")) verdict.analysisRun = { id: runId, attempt: runAttempt };
  const text = `${JSON.stringify(verdict, null, 2)}\n`;
  if (v("--out")) writeFileSync(v("--out"), text); else process.stdout.write(text);
  process.exit(verdict.status === "BLOCKED" ? 1 : 0);
}
