// Judge of the acceptance cases of spec 002 (native acceptance). R-1 judge/SUT split: the expected values and the
// assertions of the in-process cases, applied to the observation 002-native-acceptance.observe.mjs printed. It imports
// no product module and no candidate file: the trusted evaluator runs it in a container whose staging holds only the
// judge files and observation.json. Each check states exactly what the in-process case asserted, in the same order.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { judgeAll, need, readObservation } from "./support/judging.mjs";

export const JUDGMENTS = [
  ["A-01", (o) => {
    assert.equal(o.contractOk, true);
    assert.equal(o.status, "RAN");
    assert.equal(o.shell, false);
    assert.equal(o.label, "restricted (not isolated)");
  }],
  ["A-02", (o) => {
    assert.match(o.shell, /shell/);
    assert.match(o.inlineE, /inline script/);
    assert.match(o.inlineEval, /inline script/);
    assert.match(o.substitution, /substitution/);
  }],
  ["A-03", (o) => assert.deepEqual(o.errors, [])],
  ["A-04", (o) => {
    assert.match(o.noCaseErrors, /AC-2/);
    assert.match(o.emptyCatErrors, /boundary is APPLICABLE without a case/);
    assert.match(o.unjustErrors, /lacks a written justification/);
  }],
  ["A-05", (o) => assert.deepEqual(o.errors, [])],
  ["A-06", (o) => {
    assert.equal(o.ok, false);
    assert.match(o.errors, /d1/);
  }],
  ["A-07", (o) => assert.equal(o.status, "PASS")],
  ["A-08", (o) => {
    assert.equal(o.zeroStatus, "BLOCKED");
    assert.equal(o.skippedStatus, "BLOCKED");
  }],
  ["A-09", (o) => {
    assert.deepEqual(o.findings, []);
    assert.equal(o.forcesHumanGate, false);
  }],
  ["A-10", (o) => {
    assert.ok(Array.isArray(o.kinds) && o.kinds.includes("MANDATORY_LOWERED"));
    assert.equal(o.forcesHumanGate, true);
  }],
  ["A-11", (o) => assert.equal(o.status, "PASS")],
  ["A-12", (o) => assert.equal(o.status, "BLOCKED")],
  ["A-13", (o) => {
    assert.equal(o.pass, "PASS");
    assert.equal(o.consolidated, "PASS");
    assert.equal(o.naBlocking, false);
  }],
  ["A-14", (o) => {
    for (const s of ["BLOCKED", "STALE", "NOT_RUN"]) { assert.equal(o.statuses[s].result, "ERROR", s); assert.equal(o.statuses[s].blocking, true, s); }
    assert.equal(o.fail, "FAIL");
    assert.notEqual(need(o, "consolidated", "string"), "PASS");
  }],
  ["A-15", (o) => {
    assert.equal(o.ok, true);
    assert.equal(o.entries, 2);
  }],
  ["A-16", (o) => assert.equal(o.ok, false)],
  ["A-17", (o) => assert.match(o.errors, /AC-2 has only vacuously passing cases/)],
  ["A-18", (o) => {
    assert.equal(o.containerOverRestricted, true);
    assert.equal(o.restrictedOverContainer, false);
  }],
  ["A-19", (o) => {
    assert.equal(o.containerStatus, "BLOCKED");
    assert.match(o.containerReason, /no fallback/);
    assert.equal(o.lowStatus, "BLOCKED");
  }],
  ["A-20", (o) => assert.equal(o.status, "PASS")],
  ["A-21", (o) => {
    assert.equal(o.push, "BLOCKED");
    assert.equal(o.otherWorkflow, "BLOCKED");
    assert.equal(o.noLog, "BLOCKED");
  }],
  ["A-22", (o) => {
    assert.equal(o.docs, true);
    assert.deepEqual(o.uncovered, []);
  }],
  ["A-23", (o) => {
    assert.ok(o.gates > 0);
    assert.ok(o.github > 0);
    assert.ok(o.runtime > 0);
    assert.deepEqual(o.uncovered, ["runtime/x.mjs"]);
  }],
  ["A-24", (o) => {
    assert.equal(o.status, "BLOCKED");
    assert.deepEqual(o.pending, ["NOT_APPLICABLE_PENDING_APPROVAL"]);
  }],
  ["A-26", (o) => {
    assert.equal(o.secretStatus, "BLOCKED");
    assert.equal(typeof o.secretText, "string");
    assert.ok(!o.secretText.includes("hunter2"));
    assert.equal(o.unreadableStatus, "BLOCKED");
    // two fingerprints (sha256: strings): distinct values, never two omissions or two copies of one shared object
    assert.notEqual(need(o, "fingerprintA", "digest"), need(o, "fingerprintB", "digest"));
  }],
  ["A-27", (o) => {
    assert.equal(o.consumerOwned, "OK");
    assert.equal(o.none, "BLOCKED");
    assert.equal(o.providerOwned, "BLOCKED");
  }],
  ["A-28", (o) => {
    assert.equal(o.status, "BLOCKED");
    assert.match(o.reason, /timeout/);
  }],
  ["A-29", (o) => {
    assert.equal(o.failingStatus, "FAIL");
    assert.equal(o.unknownStatus, "BLOCKED");
  }],
  ["A-30", (o) => {
    assert.ok(Array.isArray(o.kinds) && o.kinds.includes("MANDATORY_LOWERED"));
    assert.equal(o.verdict, "BLOCKED");
    assert.equal(o.otherSha, "BLOCKED");
  }],
  ["A-31", (o) => {
    assert.equal(o.approved, "PASS");
    // the old approval no longer clears it (pending again) and the revision moved (STALE): never PASS
    assert.notEqual(need(o, "afterStatus", "string"), "PASS");
    assert.equal(o.afterBlocking, true);
    assert.deepEqual(o.afterPending, ["NOT_APPLICABLE_PENDING_APPROVAL"]);
  }],
  ["A-25", (o) => {
    assert.equal(o.status, "PASS");
    assert.equal(o.categories, 7);
  }],
];

export const judge = (observation) => judgeAll(JUDGMENTS, observation);

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) await judge(readObservation());
