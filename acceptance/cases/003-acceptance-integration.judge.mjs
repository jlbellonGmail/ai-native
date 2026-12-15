// Judge of the acceptance cases of spec 003 (acceptance integration). R-1 judge/SUT split: the expected values and the
// assertions of the in-process cases (and, for I-16 to I-18, of the pinned node:test suites they ran), applied to the
// observation 003-acceptance-integration.observe.mjs printed. It imports no product module and no candidate file.
// Each check states exactly what the in-process case or suite test asserted, in the same order.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { judgeAll, need, readObservation } from "./support/judging.mjs";

const SOURCES = ["v4.0.1", "v4.0.2", "v3.4.2", "v3.4.3"];
const COMMIT_A = "a".repeat(40);

/** One per-source test of the upgrade lifecycle suite. */
function upgradedFrom(source, u) {
  assert.equal(u.initExit, 0, `${source}: init`);
  assert.equal(u.failedStatus, "FAIL", source);
  assert.match(u.failedText, /ROLLED_BACK/, source);
  assert.equal(need(u, "afterFailure", "digest"), need(u, "before", "digest"), `${source}: files, index and status rolled back exactly`);
  assert.equal(u.cutoffAfterFailure, false, `${source}: the cutoff is rolled back too`);
  assert.equal(u.acceptanceDirAfterFailure, false, `${source}: and the directory created for it`);
  assert.equal(u.okState, "READY", source);
  assert.equal(u.lockVersion, "v4.1.0", source);
  assert.equal(u.owned, "project-owned, never touched\n", source);
  assert.equal(u.app, "print('owned')\n", source);
  // 003 RF-18: the upgrade records the legacy cutoff of the features that exist now
  assert.deepEqual(u.cutoffSlugs, ["001-existing"], source);
  assert.equal(u.cutoffFrom, source);
  if (source.startsWith("v3.")) assert.match(u.warnings, /MAJOR_CROSSING/, source);
  else assert.doesNotMatch(u.warnings, /MAJOR_CROSSING/, source);
  assert.equal(u.againState, "UP_TO_DATE", source);
  assert.equal(need(u, "afterAgain", "digest"), need(u, "after1", "digest"), `${source}: same managed state, nothing deleted or duplicated`);
}

export const JUDGMENTS = [
  ["I-01", (o) => {
    assert.match(o.docs["core/commands/sdd-spec.md"], /AC-1 \(RF-1, RF-2\)/);
    assert.match(o.docs["core/commands/sdd-tasks.md"], /the last task is always the acceptance task/);
    assert.match(o.docs["core/commands/sdd-implement-all.md"], /sdd acceptance run <NNN-slug> --base <base-ref>/);
    assert.match(o.docs["core/commands/sdd-validate.md"], /sdd acceptance status <NNN-slug>/);
    for (const forbidden of ["acceptance.md", "goal.md", "loops.md"]) assert.equal(o.forbidden[forbidden], false, forbidden);
  }],
  ["I-02", (o) => {
    assert.equal(o.missingKind, "MISSING");
    assert.equal(o.missingBlocking, true);
    assert.equal(o.naKind, "NOT_APPLICABLE");
    assert.equal(o.naPending, true);
    assert.equal(o.legacyKind, "LEGACY");
  }],
  ["I-03", (o) => {
    const by = need(o, "byAcceptance", "object");
    for (const a of ["FAIL", "BLOCKED", "STALE", "NOT_RUN"]) assert.notEqual(need(by, a, "string"), "APPROVED", a);
    assert.notEqual(need(o, "pending", "string"), "APPROVED");
  }],
  ["I-04", (o) => {
    assert.equal(o.status, "NOT_RUN");
    assert.equal(o.blocking, true);
  }],
  ["I-05", (o) => {
    assert.equal(o.buggy, "FAIL");
    assert.equal(o.fixed, "PASS");
  }],
  ["I-06", (o) => {
    assert.match(o.text, /## Native Acceptance \(bound to this revision\)/);
    assert.match(o.text, /CLASSIFICATION: REQUIRED/);
    assert.match(o.text, /### Evidence summary \(runner-written ledger\)/);
    assert.match(o.text, /### Traceability: /);
  }],
  ["I-07", (o) => {
    assert.match(o.text, /PENDING_APPROVAL: NOT_APPLICABLE_PENDING_APPROVAL/);
    assert.match(o.text, /### DOWNGRADE \/ governance findings \(\d+\)/);
    assert.notEqual(need(o, "pending", "string"), "APPROVED");
  }],
  ["I-08", (o) => {
    assert.equal(o.status, "FAIL");
    assert.ok(Array.isArray(o.caseStatuses) && o.caseStatuses.includes("FAIL"));
  }],
  ["I-09", (o) => {
    assert.ok(need(o, "findingPairs", "array").some((pair) => Array.isArray(pair) && pair[0] === "CASE_REMOVED_OR_RENAMED" && pair[1] === "slug-trims-edges"));
    assert.equal(o.status, "BLOCKED");
    assert.match(o.reasons, /not an allowed node flag/);
  }],
  ["I-10", (o) => {
    for (const tag of SOURCES) assert.equal(o.admitted[tag], true, tag);
    assert.match(o.crossingWarnings, /MAJOR_CROSSING/);
    assert.ok(Array.isArray(o.matrixSources));
    assert.deepEqual([...o.matrixSources].sort(), ["v3.4.2", "v3.4.3", "v4.0.1", "v4.0.2"]);
  }],
  ["I-11", (o) => {
    for (const tag of ["v4.0.0", "v3.4.1", "v3.2.0"]) assert.equal(o.rejected[tag], false, tag);
    assert.equal(o.noLock, false);
    assert.equal(o.schemaV2, false);
  }],
  ["I-12", (o) => {
    assert.deepEqual(o.blocked, []);
    assert.deepEqual(o.slugs, ["010-regions-a", "011-regions-b"]);
  }],
  ["I-13", (o) => {
    assert.deepEqual(o.slugs, []);
    assert.match(o.blocked, /without a valid declaration/);
  }],
  ["I-15", (o) => {
    assert.equal(o.contractOk, true, String(o.contractErrors));
    assert.deepEqual(o.planErrors, []);
    assert.deepEqual(o.labelErrors, []);
    assert.ok(Array.isArray(o.planIds));
    assert.deepEqual(o.definedTests, [...o.planIds].sort());
    assert.ok(need(o, "executionKinds", "array").includes("simulated") && need(o, "executionKindsAgain", "array").includes("real-integration"));
    // a mislabelled case is caught
    assert.ok(o.mislabelledErrors > 0);
    assert.match(o.pgImage, /^postgres:16-alpine@sha256:[0-9a-f]{64}$/);
  }],
  // the lifecycle suite's per-source tests and its v4.0.0 rejection
  ["I-16", (o) => {
    assert.deepEqual(Object.keys(o.sources), SOURCES);
    for (const source of SOURCES) upgradedFrom(source, o.sources[source]);
    const r = o.rejected;
    assert.equal(r.initExit, 0, "v4.0.0: init");
    assert.equal(r.status, "FAIL");
    assert.match(r.errors, /UPGRADE_MATRIX: v4\.0\.0 -> v4\.1\.0 is not an admitted path/);
    assert.equal(need(r, "after", "digest"), need(r, "before", "digest"), "no file, index or status write");
    assert.equal(need(r, "cacheAfter", "digest"), need(r, "cacheBefore", "digest"), "no cache write");
  }],
  // RF-22: the bootstrap suite's rollback-keeps test and its two canonical() tests
  ["I-17", (o) => {
    const k = o.keeps;
    assert.equal(k.firstSync, "PASS");
    assert.equal(k.secondSyncChanged, true);
    assert.equal(k.rollbackStatus, "PASS");
    assert.deepEqual(k.lockErrors, [], "the restored lock is schema-valid");
    const before = need(k, "before", "object");
    const expected = { ...before, platform: { ...need(before, "platform", "object"), version: "v4.0.2", commit: COMMIT_A, digest: need(k, "v1Digest", "digest") } };
    assert.deepEqual(need(k, "after", "object"), expected, "only platform.version, platform.commit and platform.digest change");
    assert.deepEqual(need(k, "validated", "object"), expected, "and the validator leaves it so");
    assert.equal(k.after.productDir, "services/api");
    assert.deepEqual(k.after.governance, { allowNone: true });
    // the expected lock is the judge's own literal, not the observer's
    const lock = { schemaVersion: 1, platform: { repo: "github:o/ai-native", version: "v4.1.0", commit: COMMIT_A, digest: `sha256:${"1".repeat(64)}`, channel: "stable" }, profiles: ["factory"], mcpProfiles: [], packs: [], overrides: {} };
    assert.equal(o.bytes.shuffledText, `${JSON.stringify(lock, null, 2)}\n`);
    assert.deepEqual(o.bytes.fullKeys, ["schemaVersion", "platform", "profiles", "productDir", "governance", "mcpProfiles", "packs", "overrides"], "schema key order");
    const schema = need(o, "schema", "object");
    assert.deepEqual(need(schema, "outKeys", "array"), need(schema, "top", "array"), "every top-level schema property, in schema order");
    assert.deepEqual(need(schema, "outPlatformKeys", "array"), need(schema, "plat", "array"), "every platform schema property, in schema order");
  }],
  // RF-22: the bootstrap suite's rollback-refuses test, for both offending locks
  ["I-18", (o) => {
    assert.deepEqual(need(o, "refuses", "array").map((r) => r.extra), [{ notInSchema: 1 }, { productDir: "../escape" }]);
    for (const r of o.refuses) {
      const name = JSON.stringify(r.extra);
      assert.equal(r.firstSync, "PASS", `${name}: setup: first sync`);
      assert.equal(r.secondSyncChanged, true, `${name}: setup: second sync`);
      assert.ok(r.cacheEntries > 0, `${name}: setup: a rollback target exists in the cache state`);
      assert.equal(r.status, "FAIL", name);
      assert.match(r.firstError, /ai-native\.lock\.json/);
      assert.equal(need(r, "lockText", "string"), need(r, "lockWritten", "string"), `${name}: lock bytes unchanged: the offending field is not dropped`);
      assert.equal(need(r, "stateAfter", "digest"), need(r, "stateBefore", "digest"), `${name}: cache state unchanged`);
    }
  }],
  ["I-14", (o) => {
    assert.equal(o.finalReviewStatus, "REVIEW_PENDING");
    assert.equal(o.humanGate, "required");
  }],
];

export const judge = (observation) => judgeAll(JUDGMENTS, observation);

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) await judge(readObservation());
