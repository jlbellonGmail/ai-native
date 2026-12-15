// Judge of the acceptance cases of spec 001 (dependency graph). Plan: specs/001-dependency-graph/acceptance/plan.json.
// R-1 judge/SUT split: this file holds the expected values and the assertions, and prints the TAP. It imports no product
// module: it decides each case from the observation (001-dependency-graph.observe.mjs), which is data. The trusted
// evaluator validates the observation, writes it as observation.json at the root of a staging directory that holds no
// candidate file, and runs this file there in its own container. The in-process runner (cases.mjs) passes it directly.
//   node acceptance/cases/001-dependency-graph.judge.mjs [observation.json]
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The TAP printer of harness.mjs, copied: every file of a judge is left out of the system under test's staging, and
// harness.mjs is shared with the in-process runners, so the judge does not import it.
async function runCases(cases) {
  const lines = ["TAP version 13"];
  let failed = 0;
  let n = 0;
  for (const [id, fn] of cases) {
    n += 1;
    try {
      await fn();
      lines.push(`ok ${n} - ${id}`);
    } catch (error) {
      failed += 1;
      lines.push(`not ok ${n} - ${id}`);
      lines.push(`# ${id}: ${String(error?.message ?? error).split("\n")[0].slice(0, 200)}`);
    }
  }
  lines.push(`1..${n}`);
  process.stdout.write(`${lines.join("\n")}\n`);
  process.exitCode = failed ? 1 : 0;
}

const JUDGMENTS = [
  // AC-1: valid Locales -> Regions -> Countries resolves; identical input, identical output
  ["G-01", (o) => {
    assert.equal(o.ok, true);
    assert.deepEqual(o.topologicalOrder, ["locales", "regions", "countries"]);
    assert.deepEqual(o.transitiveConsumers, ["countries", "regions"]);
    assert.deepEqual(o.transitiveProviders, ["locales", "regions"]);
  }],
  ["G-02", (o) => {
    for (const k of ["first", "reversed", "again"]) assert.equal(typeof o[k], "string", `serialize() returns text (${k})`);
    assert.equal(o.reversed, o.first);
    assert.equal(o.again, o.first);
  }],
  ["G-03", (o) => {
    assert.ok(Array.isArray(o) && o.length === 3, "three malformed manifests are observed");
    for (const ok of o) assert.equal(ok, false);
  }],
  // AC-2: duplicates, unknown references, cycles and contract mismatches fail closed
  ["G-04", (o) => assert.match(o.errors, /duplicate module id: locales/)],
  ["G-05", (o) => {
    assert.equal(o.ok, false);
    assert.match(o.errors, /dependency cycle/);
  }],
  ["G-06", (o) => assert.match(o.errors, /unknown contract: locales\/nope/)],
  // AC-3: public change declarations resolve impact; undeclared or deceptive ones fail closed
  ["G-07", (o) => {
    assert.equal(o.status, "OK");
    assert.deepEqual(o.consumers, ["regions"]);
    assert.deepEqual(o.requiredChecks, ["cross-compatibility", "cross-regression"]);
  }],
  ["G-08", (o) => {
    assert.equal(o.status, "BLOCKED");
    assert.match(o.errors, /without a valid declaration/);
  }],
  ["G-09", (o) => {
    assert.match(o.tampered, /digest mismatch/);
    assert.match(o.mutableRef, /immutable 40-hex/);
    assert.match(o.forgedOwner, /unknown provider owner/);
  }],
  // AC-4: internal-only changes are proven against the declared inventory
  ["G-10", (o) => {
    assert.equal(o.classification, "internal");
    assert.deepEqual(o.consumers, []);
  }],
  ["G-11", (o) => {
    assert.equal(o.status, "BLOCKED");
    assert.equal(o.classification, "blocked");
  }],
];

const own = (o, k) => o !== null && typeof o === "object" && Object.prototype.hasOwnProperty.call(o, k);
/** The observed value of one case; a case the observer saw throw, or did not record, fails. */
function observed(observation, id) {
  const c = own(observation, "cases") && own(observation.cases, id) ? observation.cases[id] : null;
  if (own(c, "threw")) throw new Error(`the product threw: ${String(c.threw?.name)}: ${String(c.threw?.message)}`);
  if (!own(c, "value")) throw new Error("no observation for this case");
  return c.value;
}

/** Judges an observation and prints one TAP point per case (the process exit code is 1 when any case fails). */
export async function judge(observation) {
  if (!own(observation, "v") || observation.v !== 1) throw new Error("the observation is not version 1");
  await runCases(JUDGMENTS.map(([id, check]) => [id, () => check(observed(observation, id))]));
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  await judge(JSON.parse(readFileSync(process.argv[2] ?? "observation.json", "utf8")));
}
