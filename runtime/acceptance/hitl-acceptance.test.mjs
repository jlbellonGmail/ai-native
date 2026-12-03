import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { checkHumanGate } from "../policy/hitl.mjs";
import { makeConsumer, git, put, SLUG, CONTRACT } from "./acceptance.fixture.mjs";

const changed = (dir) => [...new Set([...git(dir, "diff", "--name-only", "main").split("\n"), ...git(dir, "ls-files", "--others", "--exclude-standard").split("\n")].filter(Boolean))];

test("a silent DOWNGRADE forces human_gate required even when the spec declares none (002 RF-25, AC-4)", () => {
  const dir = makeConsumer();
  try {
    // BASE carries the feature, its plan and contract
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "feature");
    git(dir, "branch", "-f", "main", "HEAD");
    // candidate: drop a case and lower a mandatory flag, and ask for no human gate
    const planFile = join(dir, `specs/${SLUG}/acceptance/plan.json`);
    const plan = JSON.parse(readFileSync(planFile, "utf8"));
    plan.cases = plan.cases.filter((c) => c.id !== "slug-trims-edges");
    put(dir, `specs/${SLUG}/acceptance/plan.json`, JSON.stringify(plan, null, 2));
    put(dir, `specs/${SLUG}/spec.md`, readFileSync(join(dir, `specs/${SLUG}/spec.md`), "utf8").replace("human_gate: required", "human_gate: none\nautonomy: full"));
    const r = checkHumanGate({ project: dir, changedPaths: changed(dir), base: "main", allowNone: true, controlPlanePatterns: [] });
    const unit = r.units.find((u) => u.unit === `specs/${SLUG}/spec.md`);
    assert.equal(unit.gate, "required");
    assert.ok(unit.reasons.some((x) => /acceptanceGovernance/.test(x)));
    assert.ok(unit.reasons.some((x) => /CASE_REMOVED_OR_RENAMED slug-trims-edges/.test(x)), JSON.stringify(unit.reasons));
    assert.ok(unit.acceptanceFindings.length >= 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("no acceptance governance change: the gate is not forced by acceptance", () => {
  const dir = makeConsumer();
  try {
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "feature");
    git(dir, "branch", "-f", "main", "HEAD");
    put(dir, "src/slugify.mjs", readFileSync(join(dir, "src/slugify.mjs"), "utf8") + "// refactor\n");
    const r = checkHumanGate({ project: dir, changedPaths: changed(dir), base: "main", controlPlanePatterns: [] });
    assert.ok(r.units.every((u) => !(u.reasons ?? []).some((x) => /acceptance governance/.test(x))));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("creating the validation contract is a finding (requires the human gate)", () => {
  const dir = makeConsumer();
  try {
    const r = checkHumanGate({ project: dir, changedPaths: changed(dir), base: "main", controlPlanePatterns: [] });
    assert.ok(r.units.some((u) => (u.acceptanceFindings ?? []).some((f) => f.kind === "CONTRACT_CREATED")));
    assert.ok(r.units.every((u) => u.gate === "required"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Codex review 2026-12-02: a finding of a feature with no unit of its own (plan-only change) still reaches a unit", () => {
  const changedPaths = ["specs/feature-a/spec.md", "specs/feature-b/acceptance/plan.json"];
  const findings = [{ kind: "MANDATORY_LOWERED", slug: "feature-b", detail: "case B-01 is no longer mandatory" }];
  const r = checkHumanGate({ project: ".", changedPaths, controlPlanePatterns: [], acceptanceFindings: findings });
  assert.equal(r.units.length, 1);
  // before the fix the finding was dropped: feature-a's unit filtered it out and feature-b had no unit
  assert.ok((r.units[0].acceptanceFindings ?? []).some((f) => f.slug === "feature-b"), JSON.stringify(r.units));
  assert.equal(r.units[0].gate, "required");
  // a finding of a feature that has its own unit stays on that unit only
  const own = checkHumanGate({ project: ".", changedPaths: [...changedPaths, "specs/feature-b/spec.md"], controlPlanePatterns: [], acceptanceFindings: findings });
  assert.deepEqual(own.units.map((u) => [u.unit, (u.acceptanceFindings ?? []).length]), [["specs/feature-a/spec.md", 0], ["specs/feature-b/spec.md", 1]]);
});

test("R-1 parity: editing a BASE-pinned case file forces the human gate in the early HITL derivation too", () => {
  const dir = makeConsumer({ contract: { ...CONTRACT, casePinning: { root: "tests", manifest: "tests/manifest.json", loader: "ai-native-case-loader/1" } } });
  try {
    put(dir, "tests/manifest.json", "{}\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "feature");
    git(dir, "branch", "-f", "main", "HEAD");
    // no spec, plan or contract change: only the assertion of an existing (pinned) case is weakened
    const file = join(dir, "tests/slugify.acceptance.mjs");
    put(dir, "tests/slugify.acceptance.mjs", readFileSync(file, "utf8").replace('slugify("  --Hello--  ") === "hello"', "true"));
    const r = checkHumanGate({ project: dir, changedPaths: changed(dir), base: "main", allowNone: true, controlPlanePatterns: [] });
    assert.ok(r.units.some((u) => u.gate === "required" && (u.acceptanceFindings ?? []).some((f) => f.kind === "CASE_DEFINITION_CHANGED" && f.detail.startsWith("tests/slugify.acceptance.mjs"))), JSON.stringify(r.units));
    // a product-only change is not such a finding
    git(dir, "checkout", "-q", "--", "tests/slugify.acceptance.mjs");
    put(dir, "src/slugify.mjs", readFileSync(join(dir, "src/slugify.mjs"), "utf8") + "// refactor\n");
    const p = checkHumanGate({ project: dir, changedPaths: changed(dir), base: "main", allowNone: true, controlPlanePatterns: [] });
    assert.ok(p.units.every((u) => !(u.acceptanceFindings ?? []).some((f) => f.kind === "CASE_DEFINITION_CHANGED")), JSON.stringify(p.units));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
