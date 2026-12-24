// Observer of the acceptance cases of spec 003 (acceptance integration). Plan:
// specs/003-acceptance-integration/acceptance/plan.json. R-1 judge/SUT split: inputs and raw product outputs only, no
// assertion (a some() projection holds the value the case compared, only to stop where some() stopped). Each observation performs the same steps as the in-process case did, in the same
// order, and copies each value (plain) where the case asserted on it. A projection such as "the kind of each finding"
// keeps exactly what the case's some() or sort() read, so the judge applies the same test to the same data. I-16 to
// I-18 observe the upgrade and RF-22 behavior directly (support/*.observe.mjs) instead of reading the TAP of a node:test
// suite that ran in the product's process. The judge is 003-acceptance-integration.judge.mjs.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyFeature } from "../../runtime/acceptance/spec-acceptance.mjs";
import { runFeatureAcceptance, featureAcceptanceStatus, acceptancePacketLines } from "../../runtime/acceptance/feature.mjs";
import { impactSelection } from "../../runtime/acceptance/ci-closure.mjs";
import { acceptanceFindingsAgainstBase } from "../../runtime/policy/hitl.mjs";
import { deriveReviewOutcome } from "../../runtime/circuit/independent-review.mjs";
import { admitSource, loadUpgradeMatrix } from "../../runtime/bootstrap/upgrade-matrix.mjs";
import { sha256Hex } from "../../runtime/acceptance/impact.mjs";
import { makeConsumer, put, git, buildPlan, SLUG, GOOD_SRC } from "./support/consumer-fixture.mjs";
import { each, field, inChild, plain as p, observeAll, printObservation } from "./support/observation.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const read = (q) => readFileSync(join(ROOT, q), "utf8");
// pinned copies (R-1): test inputs live under the case root, never in candidate-controlled files
const fixtureLock = (tag) => JSON.parse(readFileSync(new URL(`./support/upgrade-matrix/${tag}.json`, import.meta.url), "utf8")).lock;
const outcome = (acceptance, over = {}) => deriveReviewOutcome({ implementation: "PASS", validation: "PASS", independentReview: null, capability: { independentReview: "available" }, acceptance, ...over });
async function withConsumer(opts, fn) {
  const dir = makeConsumer(opts);
  try { return await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}
const MANIFEST = { schemaVersion: 1, modules: [{ id: "locales", contracts: [{ id: "locales.api", path: "locales/contract.json" }] }, { id: "regions", contracts: [] }], dependencies: [{ consumer: "regions", provider: "locales", contract: "locales.api" }] };
function impactRepo(dir) {
  put(dir, "acceptance/dependency-manifest.json", JSON.stringify(MANIFEST));
  put(dir, "locales/contract.json", '{"v":1}');
  for (const [slug, moduleId] of [["010-regions-a", "regions"], ["011-regions-b", "regions"]]) put(dir, `specs/${slug}/acceptance/plan.json`, JSON.stringify({ ...buildPlan(), slug, moduleId }));
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  git(dir, "branch", "-f", "main", "HEAD");
  return git(dir, "rev-parse", "HEAD");
}

export const OBSERVATIONS = [
  // AC-1: acceptance is wired into the existing SDD commands; no new slash command; classification per level
  ["I-01", () => {
    const docs = {};
    for (const q of ["core/commands/sdd-spec.md", "core/commands/sdd-tasks.md", "core/commands/sdd-implement-all.md", "core/commands/sdd-validate.md"]) docs[q] = read(q);
    const forbidden = {};
    for (const f of ["acceptance.md", "goal.md", "loops.md"]) forbidden[f] = existsSync(join(ROOT, "core/commands", f));
    return { docs, forbidden };
  }],
  ["I-02", () => {
    const missing = classifyFeature({ slug: "x", specText: "# x\n\n## Requirements\n\nRF-1. THE SYSTEM SHALL x.\n" });
    const missingKind = p(missing.kind);
    const missingBlocking = p(missing.blocking);
    const na = classifyFeature({ slug: "x", specText: "# x\n\nacceptance: not-applicable\nacceptance-justification: documentation only (RF-1)\n\nRF-1. THE SYSTEM SHALL x.\n" });
    const naKind = p(na.kind);
    const naPending = p(na.pendingApproval);
    return { missingKind, missingBlocking, naKind, naPending, legacyKind: p(classifyFeature({ slug: "x", specText: "- AC-1 (RF-1): y\n", legacySlugs: ["x"] }).kind) };
  }],
  // AC-2: FAIL/BLOCKED/STALE/NOT_RUN never DONE or APPROVED; only the runner-written ledger counts; the fix restores PASS
  ["I-03", () => {
    const byAcceptance = {};
    for (const a of ["FAIL", "BLOCKED", "STALE", "NOT_RUN"]) byAcceptance[a] = p(outcome(a).finalReviewStatus);
    return { byAcceptance, pending: p(outcome("BLOCKED", { acceptancePending: true }).finalReviewStatus) };
  }],
  ["I-04", () => withConsumer({}, (dir) => {
    // nothing ran: whatever an agent claims, the status comes from the ledger only
    const s = featureAcceptanceStatus(dir, SLUG, { base: "main" });
    const status = p(s.status);
    return { status, blocking: p(s.blocking) };
  })],
  ["I-05", () => withConsumer({ buggy: true }, async (dir) => {
    const buggy = p((await runFeatureAcceptance(dir, SLUG, { base: "main" })).status);
    put(dir, "src/slugify.mjs", GOOD_SRC);
    return { buggy, fixed: p((await runFeatureAcceptance(dir, SLUG, { base: "main" })).status) };
  })],
  // AC-3: the review packet carries every acceptance element bound to the reviewed revision
  ["I-06", () => withConsumer({}, async (dir) => {
    const r = await runFeatureAcceptance(dir, SLUG, { base: "main" });
    return { text: p(acceptancePacketLines(dir, SLUG, { base: "main", revision: r.revision }).join("\n")) };
  })],
  ["I-07", () => withConsumer({ naCategories: ["persistence"] }, async (dir) => {
    const r = await runFeatureAcceptance(dir, SLUG, { base: "main" });
    const text = p(acceptancePacketLines(dir, SLUG, { base: "main", revision: r.revision }).join("\n"));
    return { text, pending: p(outcome("BLOCKED", { acceptancePending: true }).finalReviewStatus) };
  })],
  // AC-4: on a disposable consumer the circuit detects a seeded defect, refuses trivial validation and silent DOWNGRADE
  ["I-08", () => withConsumer({ buggy: true }, async (dir) => {
    const failed = await runFeatureAcceptance(dir, SLUG, { base: "main" });
    const status = p(failed.status);
    return { status, caseStatuses: p(each(failed.cases, field("status"), (status) => status === "FAIL")) };
  })],
  ["I-09", () => withConsumer({}, async (dir) => {
    // the feature exists at BASE; the candidate silently drops a mandatory case
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "feature");
    git(dir, "branch", "-f", "main", "HEAD");
    const plan = JSON.parse(readFileSync(join(dir, `specs/${SLUG}/acceptance/plan.json`), "utf8"));
    plan.cases = plan.cases.filter((k) => k.id !== "slug-trims-edges");
    put(dir, `specs/${SLUG}/acceptance/plan.json`, JSON.stringify(plan));
    const found = acceptanceFindingsAgainstBase(dir, "main", [`specs/${SLUG}/acceptance/plan.json`]);
    // [kind, detail] of each finding, each property read once and kept together (a product result is never an object)
    const findingPairs = p(each(found, (f) => { const kind = field("kind")(f); return [kind, kind === "CASE_REMOVED_OR_RENAMED" ? field("detail")(f) : null]; }, ([kind, detail]) => kind === "CASE_REMOVED_OR_RENAMED" && detail === "slug-trims-edges"));
    // and a trivial runner never reaches the ledger as acceptance: the contract refuses it
    const contract = JSON.parse(readFileSync(join(dir, "acceptance/validation-contract.json"), "utf8"));
    contract.runners[0].argv = ["-e", "0"];
    put(dir, "acceptance/validation-contract.json", JSON.stringify(contract));
    const s = await runFeatureAcceptance(dir, SLUG, { base: "main" });
    const status = p(s.status);
    return { findingPairs, status, reasons: p(JSON.stringify(s.reasons)) };
  })],
  // AC-5: the upgrade matrix admits exactly the four inspected releases and rejects everything else before writes
  ["I-10", () => {
    const admitted = {};
    for (const tag of ["v4.0.1", "v4.0.2", "v3.4.2", "v3.4.3"]) admitted[tag] = p(admitSource({ lock: fixtureLock(tag), target: "v4.1.0" }).ok);
    const crossingWarnings = p(admitSource({ lock: fixtureLock("v3.4.3"), target: "v4.1.0" }).warnings.join());
    return { admitted, crossingWarnings, matrixSources: p(each(loadUpgradeMatrix().admitted, (r) => r.source)) };
  }],
  ["I-11", () => {
    const rejected = {};
    for (const tag of ["v4.0.0", "v3.4.1", "v3.2.0"]) rejected[tag] = p(admitSource({ lock: fixtureLock(tag), target: "v4.1.0" }).ok);
    const noLock = p(admitSource({ lock: null, target: "v4.1.0" }).ok);
    return { rejected, noLock, schemaV2: p(admitSource({ lock: { ...fixtureLock("v4.0.2"), schemaVersion: 2 }, target: "v4.1.0" }).ok) };
  }],
  // AC-6: impact selection runs each affected consumer once; an undeclared public change is BLOCKED; no attested
  // reviewer means REVIEW_PENDING, never APPROVED
  ["I-12", () => withConsumer({}, (dir) => {
    const prev = impactRepo(dir);
    put(dir, "locales/contract.json", '{"v":2}');
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "provider change");
    const cand = git(dir, "rev-parse", "HEAD");
    put(dir, "acceptance/contract-changes.json", JSON.stringify({ changes: [{ providerId: "locales", contractId: "locales.api", previousRef: { commit: prev, path: "locales/contract.json", sha256: sha256Hex('{"v":1}') }, candidateRef: { commit: cand, path: "locales/contract.json", sha256: sha256Hex('{"v":2}') }, compatibility: "compatible" }] }));
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "declare");
    const r = impactSelection(dir, "main");
    const blocked = p(r.blocked);
    return { blocked, slugs: p(r.slugs) };
  })],
  ["I-13", () => withConsumer({}, (dir) => {
    impactRepo(dir);
    put(dir, "locales/contract.json", '{"v":3}');
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "undeclared provider change");
    const r = impactSelection(dir, "main");
    const slugs = p(r.slugs);
    return { slugs, blocked: p(r.blocked.join()) };
  })],
  // the GI pilot definition the CI executes (RF-6, RF-14 to RF-17): valid plan and contract for its own spec, honest
  // evidence classes and plan cases equal to the pytest names (its PostgreSQL run is CI-only: acceptance-pilot.yml)
  ["I-15", async () => {
    const pilot = await import("../../evaluation/pilot-gi/pilot.mjs");
    const { validateContract } = await import("../../runtime/acceptance/contract.mjs");
    const { validatePlan } = await import("../../runtime/acceptance/plan.mjs");
    const { parseSpecAcceptance } = await import("../../runtime/acceptance/spec-acceptance.mjs");
    const vc = validateContract(pilot.overlayContract());
    const contractOk = p(vc.ok);
    const contractErrors = p(vc.errors.join());
    const plan = pilot.overlayPlan();
    const planErrors = p(validatePlan(plan, { spec: parseSpecAcceptance(read("evaluation/pilot-gi/overlay/spec.md")), runners: vc.runners }).errors);
    const labelErrors = p(pilot.labelErrors(plan));
    const definedTests = p(pilot.definedTests(read(`evaluation/pilot-gi/overlay/${pilot.TEST_FILE}`)));
    const planIds = p(each(plan.cases, (k) => k.id));
    // the case's two some() traversals, one projection each
    const executionKinds = p(each(plan.cases, field("executionKind"), (kind) => kind === "simulated"));
    const executionKindsAgain = p(each(plan.cases, field("executionKind"), (kind) => kind === "real-integration"));
    // a mislabelled case is caught
    const mislabelledErrors = p(pilot.labelErrors({ cases: [{ ...plan.cases[0], executionKind: "simulated" }] }).length);
    return { contractOk, contractErrors, planErrors, labelErrors, definedTests, planIds, executionKinds, executionKindsAgain, mislabelledErrors, pgImage: p(pilot.PG_IMAGE) };
  }],
  // third review R6: AC-5 preservation, rollback and idempotence for every admitted source, through the real upgrade
  // engine (support/upgrade-lifecycle.observe.mjs, the per-source steps of the lifecycle suite)
  // each in a child process with the old suite's time limit (600 s, 300 s), as the in-process case ran the suite
  ["I-16", () => inChild(new URL("./support/upgrade-lifecycle.observe.mjs", import.meta.url), "upgradeLifecycle", 600000)],
  // RF-22 / AC-7 (audit F-006): `ai-native rollback` through the real bootstrap engine (support/rf22-rollback.observe.mjs)
  ["I-17", () => inChild(new URL("./support/rf22-rollback.observe.mjs", import.meta.url), "rollbackKeepsAll", 300000)],
  ["I-18", () => inChild(new URL("./support/rf22-rollback.observe.mjs", import.meta.url), "rollbackRefusesAll", 300000)],
  ["I-14", () => {
    const o = deriveReviewOutcome({ implementation: "PASS", validation: "PASS", independentReview: null, capability: { independentReview: "unavailable", reasons: ["no attested reviewer runtime"] }, acceptance: "PASS" });
    const finalReviewStatus = p(o.finalReviewStatus);
    return { finalReviewStatus, humanGate: p(o.humanGate) };
  }],
];

export const observe = () => observeAll(OBSERVATIONS);

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) await printObservation(OBSERVATIONS);
