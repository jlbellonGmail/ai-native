// Observer of the acceptance cases of spec 002 (native acceptance). Plan: specs/002-native-acceptance/acceptance/plan.json.
// R-1 judge/SUT split: inputs and raw product outputs only, no assertion (a some() projection holds the value the
// case compared, only to stop where some() stopped; see support/observation.mjs each). Each observation
// performs the same steps as the in-process case did, in the same order, and copies each value (`plain`) at the moment
// the case asserted on it. A projection such as "the kind of each finding" keeps exactly what the case's some() read
// (a string, or null for anything that could not equal one), and an assertion message the case computed eagerly is
// computed here too. The judge is 002-native-acceptance.judge.mjs; cases.mjs chains the two in-process.
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateContract, nonSutPathErrors, inNonSutClass } from "../../runtime/acceptance/contract.mjs";
import { validatePlan, sha256File, CATEGORIES } from "../../runtime/acceptance/plan.mjs";
import { parseStructured, evaluateObserved } from "../../runtime/acceptance/results-parser.mjs";
import { consolidate, toResultStatus, isBlocking } from "../../runtime/acceptance/result.mjs";
import { runRunner, tierSatisfies, describeIsolation } from "../../runtime/acceptance/runner.mjs";
import { appendEvidence, readLedger, ledgerDir, uncoveredPaths, inputFingerprint } from "../../runtime/acceptance/evidence.mjs";
import { detectDowngrades, governanceVerdict } from "../../runtime/acceptance/downgrade.mjs";
import { buildGraph } from "../../runtime/acceptance/graph.mjs";
import { renderManual, checkParity } from "../../runtime/acceptance/manual.mjs";
import { parseSpecAcceptance } from "../../runtime/acceptance/spec-acceptance.mjs";
import { runFeatureAcceptance, featureAcceptanceStatus, crossObligations } from "../../runtime/acceptance/feature.mjs";
import { analyze, CLOSURE_WORKFLOW } from "../../runtime/acceptance/verdict.mjs";
import { closureRun } from "../../runtime/acceptance/ci-closure.mjs";
import { makeConsumer, buildPlan, CONTRACT, SPEC, SLUG, git } from "./support/consumer-fixture.mjs";
import { each, field, plain as p, observeAll, printObservation } from "./support/observation.mjs";

const RUNNER = { id: "r", executable: "node", argv: ["t/ok.mjs"], cwd: ".", format: "tap13", timeoutMs: 20000, isolation: "restricted", env: ["SystemRoot"] };
const runners = validateContract(CONTRACT).runners;
const spec = parseSpecAcceptance(SPEC);
const DATA = Buffer.from('{"rows":[{"email":"a@example.com"}]}');
const dataset = { id: "d1", kind: "file", path: "specs/feat/acceptance/d1.json", sha256: sha256File(DATA) };

async function withRootAsync(fn) {
  const root = mkdtempSync(join(tmpdir(), "acc002-"));
  const out = mkdtempSync(join(tmpdir(), "acc002-out-"));
  try {
    mkdirSync(join(root, ".git"));
    mkdirSync(join(root, "t"));
    writeFileSync(join(root, "t/ok.mjs"), 'console.log("TAP version 13\\nok 1 - c1\\n1..1");');
    return await fn(root, out);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); }
}
function withGitDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "acc002-git-"));
  try { execFileSync("git", ["init", "-q"], { cwd: dir }); return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}
const rec = (over = {}) => ({ scenarioId: "s1", sourceRevision: "sha256:rev1", inputFingerprint: "sha256:fp1", result: "PASS", executionKind: "agent", reasons: [], ...over });
const commitAll = (dir, msg) => { git(dir, "add", "-A"); git(dir, "commit", "-qm", msg); return git(dir, "rev-parse", "HEAD"); };

export const OBSERVATIONS = [
  // AC-0: governed validation contract and runner (shell-free, minimal env, labelled tiers)
  ["A-01", () => withRootAsync(async (root, out) => {
    const contractOk = p(validateContract(CONTRACT).ok);
    const r = await runRunner({ root, runner: RUNNER, outDir: out });
    const status = p(r.status);
    const shell = p(r.controls.shell);
    return { contractOk, status, shell, label: p(describeIsolation(r).label) };
  })],
  ["A-02", () => {
    const bad = (over) => validateContract({ ...CONTRACT, runners: [{ ...CONTRACT.runners[0], ...over }] }).errors.join();
    return { shell: p(bad({ executable: "bash", argv: ["-c", "x"] })), inlineE: p(bad({ argv: ["-e", "0"] })), inlineEval: p(bad({ argv: ["--eval=1"] })), substitution: p(bad({ argv: ["$(whoami)"] })) };
  }],
  // AC-1: a spec with criteria yields a valid plan; gaps are BLOCKED
  ["A-03", () => ({ errors: p(validatePlan(buildPlan(), { spec, runners }).errors) })],
  ["A-04", () => {
    const pl = buildPlan();
    const noCase = { ...pl, cases: pl.cases.filter((k) => !k.ac.includes("AC-2")) };
    const noCaseErrors = p(validatePlan(noCase, { spec, runners }).errors.join());
    const emptyCat = { ...pl, cases: pl.cases.filter((k) => k.category !== "boundary") };
    const emptyCatErrors = p(validatePlan(emptyCat, { spec, runners }).errors.join());
    const unjust = { ...pl, cases: pl.cases.filter((k) => k.category !== "boundary"), matrix: { ...pl.matrix, boundary: { status: "NOT_APPLICABLE", justification: "", cites: [] } } };
    return { noCaseErrors, emptyCatErrors, unjustErrors: p(validatePlan(unjust, { spec, runners }).errors.join()) };
  }],
  // AC-2: datasets are digested; a mismatch is BLOCKED
  ["A-05", () => ({ errors: p(validatePlan(buildPlan({ dataset }), { spec, runners, readFile: () => DATA }).errors) })],
  ["A-06", () => {
    const r = validatePlan(buildPlan({ dataset }), { spec, runners, readFile: () => Buffer.from("tampered") });
    const ok = p(r.ok);
    return { ok, errors: p(r.errors.join()) };
  }],
  // AC-3: only observed case IDs count; zero, missing or skipped is BLOCKED whatever the exit code
  ["A-07", () => {
    const parsed = parseStructured("tap13", "TAP version 13\nok 1 - c1\nok 2 - c2\n1..2\n");
    return { status: p(evaluateObserved({ expectedIds: ["c1", "c2"], observed: parsed.cases, parseErrors: parsed.errors, minObserved: 1, exitCode: 0 }).status) };
  }],
  ["A-08", () => {
    const zero = parseStructured("tap13", "TAP version 13\n1..0\n");
    const zeroStatus = p(evaluateObserved({ expectedIds: ["c1"], observed: zero.cases, parseErrors: zero.errors, minObserved: 1, exitCode: 0 }).status);
    const skipped = parseStructured("tap13", "TAP version 13\nok 1 - c1 # SKIP\n1..1\n");
    return { zeroStatus, skippedStatus: p(evaluateObserved({ expectedIds: ["c1"], observed: skipped.cases, parseErrors: skipped.errors, minObserved: 1, exitCode: 0 }).status) };
  }],
  // AC-4: BASE vs candidate governance data; a DOWNGRADE forces the human gate
  ["A-09", () => {
    const d = detectDowngrades({ contract: CONTRACT, plan: buildPlan(), specText: SPEC, cutoff: null }, { contract: CONTRACT, plan: buildPlan(), specText: SPEC, cutoff: null });
    const findings = p(d.findings);
    return { findings, forcesHumanGate: p(d.forcesHumanGate) };
  }],
  ["A-10", () => {
    const cand = buildPlan();
    cand.cases[0].mandatory = false;
    const d = detectDowngrades({ contract: CONTRACT, plan: buildPlan(), specText: SPEC, cutoff: null }, { contract: CONTRACT, plan: cand, specText: SPEC, cutoff: null });
    const kinds = p(each(d.findings, field("kind"), (kind) => kind === "MANDATORY_LOWERED"));
    return { kinds, forcesHumanGate: p(d.forcesHumanGate) };
  }],
  // AC-5: the manual is rendered from plan + contract and checked for parity
  ["A-11", () => {
    const plan = buildPlan();
    return { status: p(checkParity({ manualText: renderManual({ slug: SLUG, plan, contract: CONTRACT }), plan, contract: CONTRACT }).status) };
  }],
  ["A-12", () => {
    const plan = buildPlan();
    const m = renderManual({ slug: SLUG, plan, contract: CONTRACT });
    const edited = m.replace(plan.cases[0].id, "renamed-case");
    return { status: p(checkParity({ manualText: edited, plan, contract: CONTRACT }).status) };
  }],
  // AC-6: six statuses mapped fail closed; only PASS and NOT_APPLICABLE are non-blocking
  ["A-13", () => {
    const pass = p(toResultStatus("PASS"));
    const consolidated = p(consolidate([{ id: "a", status: "PASS" }, { id: "b", status: "NOT_APPLICABLE" }]).status);
    return { pass, consolidated, naBlocking: p(isBlocking("NOT_APPLICABLE")) };
  }],
  ["A-14", () => {
    const statuses = {};
    for (const s of ["BLOCKED", "STALE", "NOT_RUN"]) { const result = p(toResultStatus(s)); statuses[s] = { result, blocking: p(isBlocking(s)) }; }
    const fail = p(toResultStatus("FAIL"));
    return { statuses, fail, consolidated: p(consolidate([{ id: "a", status: "PASS" }, { id: "b", status: "STALE" }]).status) };
  }],
  // AC-7: append-only ledger in the git dir; tampering is BLOCKED; vacuous criteria are BLOCKED
  ["A-15", () => withGitDir((dir) => {
    appendEvidence(dir, "f", rec());
    appendEvidence(dir, "f", rec({ scenarioId: "s2" }));
    const l = readLedger(dir, "f");
    const ok = p(l.ok);
    return { ok, entries: p(l.entries.length) };
  })],
  ["A-16", () => withGitDir((dir) => {
    appendEvidence(dir, "f", rec());
    appendEvidence(dir, "f", rec({ scenarioId: "s2" }));
    const file = join(ledgerDir(dir, "f"), "ledger.jsonl");
    writeFileSync(file, readFileSync(file, "utf8").replace('"result":"PASS"', '"result":"FAIL"'));
    return { ok: p(readLedger(dir, "f").ok) };
  })],
  ["A-17", () => {
    const pl = buildPlan();
    for (const k of pl.cases) if (k.ac.includes("AC-2")) k.expected = "pass";
    return { errors: p(validatePlan(pl, { spec, runners }).errors.join()) };
  }],
  // AC-8: tiers are enforced; an unavailable tier is BLOCKED without fallback
  ["A-18", () => {
    const containerOverRestricted = p(tierSatisfies("container", "restricted"));
    return { containerOverRestricted, restrictedOverContainer: p(tierSatisfies("restricted", "container")) };
  }],
  ["A-19", () => withRootAsync(async (root, out) => {
    const c = await runRunner({ root, runner: { ...RUNNER, isolation: "container", image: `x@sha256:${"a".repeat(64)}` }, outDir: out, probe: () => ({ available: false, reason: "no container runtime is available" }) });
    const containerStatus = p(c.status);
    const containerReason = p(c.reasons[0]);
    const low = await runRunner({ root, runner: RUNNER, outDir: out, minTier: "container" });
    return { containerStatus, containerReason, lowStatus: p(low.status) };
  })],
  // AC-9: the merge closure is derived by trusted code from the CI raw output of the evaluated commit
  ["A-20", async () => {
    const dir = makeConsumer();
    const out = mkdtempSync(join(tmpdir(), "acc002-closure-"));
    try {
      const base = git(dir, "rev-parse", "main");
      const head = commitAll(dir, "feature");
      const r = await closureRun({ project: dir, base: "main", outDir: out, log: () => {} });
      const v = analyze({ repo: dir, base, head, closureDir: out, closureLog: r.anchors.join("\n"), run: { path: CLOSURE_WORKFLOW, event: "pull_request", headSha: head, id: 1, attempt: 1 } });
      const status = p(v.closure.features[0].status);
      JSON.stringify(v.closure); // the in-process assertion message, evaluated as it was
      return { status };
    } finally { rmSync(dir, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); }
  }],
  ["A-21", async () => {
    const dir = makeConsumer();
    const out = mkdtempSync(join(tmpdir(), "acc002-closure-"));
    try {
      const base = git(dir, "rev-parse", "main");
      const head = commitAll(dir, "feature");
      const r = await closureRun({ project: dir, base: "main", outDir: out, log: () => {} });
      const at = (run, closureLog = r.anchors.join("\n")) => analyze({ repo: dir, base, head, closureDir: out, closureLog, run }).closure.status;
      const push = p(at({ path: CLOSURE_WORKFLOW, event: "push", headSha: head, id: 1 }));
      const otherWorkflow = p(at({ path: ".github/workflows/other.yml", event: "pull_request", headSha: head, id: 1 }));
      return { push, otherWorkflow, noLog: p(at({ path: CLOSURE_WORKFLOW, event: "pull_request", headSha: head, id: 1 }, "")) };
    } finally { rmSync(dir, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); }
  }],
  // AC-10: the non-SUT class is explicit, rooted and never covers control-plane paths
  ["A-22", () => {
    const docs = p(inNonSutClass(CONTRACT, "docs/guide.md"));
    return { docs, uncovered: p(uncoveredPaths({ changedPaths: ["docs/guide.md", "src/slugify.mjs"], cases: [{ sutPaths: ["src/slugify.mjs"] }], contract: CONTRACT })) };
  }],
  ["A-23", () => {
    const gates = p(nonSutPathErrors(["governance/gates/**"]).length);
    const github = p(nonSutPathErrors([".github/**"]).length);
    const runtime = p(nonSutPathErrors(["runtime/**"]).length);
    return { gates, github, runtime, uncovered: p(uncoveredPaths({ changedPaths: ["runtime/x.mjs"], cases: [{ sutPaths: ["src/slugify.mjs"] }], contract: CONTRACT })) };
  }],
  // AC-11: N/A and DOWNGRADE stay PENDING_APPROVAL; only the human approval lookup clears them
  ["A-24", async () => {
    const dir = makeConsumer({ naCategories: ["persistence"] });
    try {
      const r = await runFeatureAcceptance(dir, SLUG, { base: "main" });
      const status = p(r.status);
      return { status, pending: p(r.pending) };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }],
  // third review R6: wider coverage of AC-0, AC-3, AC-4 and AC-11
  ["A-26", () => {
    // RF-17/RF-18: a secret-like environment dependency or an unreadable configuration input is BLOCKED
    const base = { scenarioId: "s", runnerDigest: "r", caseDigest: "c", executableDigest: "e", argv: [], executionKind: "agent", environment: {} };
    const secret = inputFingerprint({ ...base, envDeclared: ["DB_PASSWORD"], envValues: { DB_PASSWORD: "hunter2" } });
    const secretStatus = p(secret.status);
    const secretText = p(JSON.stringify(secret));
    const unreadableStatus = p(inputFingerprint({ ...base, configDigests: { "app.toml": null } }).status);
    const a = inputFingerprint({ ...base, configDigests: { "app.toml": "a".repeat(64) } });
    const b = inputFingerprint({ ...base, configDigests: { "app.toml": "b".repeat(64) } });
    return { secretStatus, secretText, unreadableStatus, fingerprintA: p(a.fingerprint), fingerprintB: p(b.fingerprint) };
  }],
  ["A-27", () => {
    // RF-12/RF-13: every dependency edge needs a consumer-owned mandatory case; a provider-owned one never counts
    const { graph } = buildGraph({ schemaVersion: 1, modules: [{ id: "locales", contracts: [{ id: "locales.db", path: "locales/schema.sql" }] }, { id: "regions", contracts: [] }], dependencies: [{ consumer: "regions", provider: "locales", contract: "locales.db" }] });
    const kase = (consumer) => ({ id: `x-${consumer}`, mandatory: true, cross: { consumer, provider: "locales", contract: "locales.db" } });
    const consumerOwned = p(crossObligations(graph, { moduleId: "regions", cases: [kase("regions")] }).status);
    const none = p(crossObligations(graph, { moduleId: "regions", cases: [] }).status);
    return { consumerOwned, none, providerOwned: p(crossObligations(graph, { moduleId: "regions", cases: [kase("locales")] }).status) };
  }],
  ["A-28", () => withRootAsync(async (root, out) => {
    // AC-0: a runner past its timeout is killed and BLOCKED, never a pass
    writeFileSync(join(root, "t/hang.mjs"), "setInterval(() => {}, 1000);");
    const r = await runRunner({ root, runner: { ...RUNNER, argv: ["t/hang.mjs"], timeoutMs: 800 }, outDir: out });
    const status = p(r.status);
    return { status, reason: p(r.reasons[0]) };
  })],
  ["A-29", () => {
    // AC-3: an observed failing case is FAIL; an unknown observed id is BLOCKED
    const failing = parseStructured("tap13", "TAP version 13\nok 1 - c1\nnot ok 2 - c2\n1..2\n");
    const failingStatus = p(evaluateObserved({ expectedIds: ["c1", "c2"], observed: failing.cases, parseErrors: failing.errors, minObserved: 1, exitCode: 1 }).status);
    const unknown = parseStructured("tap13", "TAP version 13\nok 1 - c1\nok 2 - surprise\n1..2\n");
    return { failingStatus, unknownStatus: p(evaluateObserved({ expectedIds: ["c1"], observed: unknown.cases, parseErrors: unknown.errors, minObserved: 1, exitCode: 0 }).status) };
  }],
  ["A-30", () => {
    // AC-4: a candidate that rewrites the detector still gets the trusted verdict; a missing or other-SHA verdict is BLOCKED
    const dir = makeConsumer();
    try {
      const base = commitAll(dir, "feature");
      const plan = JSON.parse(readFileSync(join(dir, `specs/${SLUG}/acceptance/plan.json`), "utf8"));
      plan.cases[0].mandatory = false;
      writeFileSync(join(dir, `specs/${SLUG}/acceptance/plan.json`), JSON.stringify(plan));
      mkdirSync(join(dir, "runtime/acceptance"), { recursive: true });
      writeFileSync(join(dir, "runtime/acceptance/downgrade.mjs"), "export const detectDowngrades = () => ({ findings: [] });\n");
      const head = commitAll(dir, "silent downgrade plus a rewritten detector");
      const v = analyze({ repo: dir, base, head });
      const kinds = p(each(v.findings, field("kind"), (kind) => kind === "MANDATORY_LOWERED"));
      const verdict = p(governanceVerdict({ findings: v.findings }).status);
      return { kinds, verdict, otherSha: p(governanceVerdict({ findings: [], trusted: { authenticated: true, headSha: "a".repeat(40), expectedHeadSha: "b".repeat(40), verdictJson: { status: "PASS" } } }).status) };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }],
  ["A-31", async () => {
    // AC-11: an approval binds the justification digest; changing the justification returns the item to pending
    const dir = makeConsumer({ naCategories: ["persistence"] });
    try {
      const r = await runFeatureAcceptance(dir, SLUG, { base: "main" });
      const digest = r.items[0].justificationDigest;
      const approvals = (it) => it.justificationDigest === digest;
      const approved = p(featureAcceptanceStatus(dir, SLUG, { base: "main", approvals }).status);
      const planFile = join(dir, `specs/${SLUG}/acceptance/plan.json`);
      const plan = JSON.parse(readFileSync(planFile, "utf8"));
      plan.matrix.persistence.justification = "a different justification for the same category";
      writeFileSync(planFile, JSON.stringify(plan, null, 2));
      const after = featureAcceptanceStatus(dir, SLUG, { base: "main", approvals });
      const afterStatus = p(after.status);
      const afterBlocking = p(after.blocking);
      return { approved, afterStatus, afterBlocking, afterPending: p(after.pending) };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }],
  ["A-25", async () => {
    const dir = makeConsumer({ naCategories: ["persistence"] });
    try {
      await runFeatureAcceptance(dir, SLUG, { base: "main" });
      const status = p(featureAcceptanceStatus(dir, SLUG, { base: "main", approvals: () => true }).status);
      return { status, categories: p(CATEGORIES.length) };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }],
];

export const observe = () => observeAll(OBSERVATIONS);

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) await printObservation(OBSERVATIONS);
