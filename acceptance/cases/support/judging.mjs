// Judge side of the R-1 judge/SUT split (specs 002 and 003; 001 carries its own copy). It imports no product module
// and nothing the observers import: it is declared in `judgeFiles` (acceptance/cases/split.json), so the evaluator
// leaves it out of the system under test's staging and stages it only with the judge and observation.json.
import { readFileSync } from "node:fs";

// The TAP printer of harness.mjs, copied: harness.mjs is staged with the system under test.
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

const own = (o, k) => o !== null && typeof o === "object" && Object.prototype.hasOwnProperty.call(o, k);
/** The observed value of one case; a case the observer saw throw, or did not record, fails. */
function observed(observation, id) {
  const c = own(observation, "cases") && own(observation.cases, id) ? observation.cases[id] : null;
  if (own(c, "threw")) throw new Error(`the product threw: ${String(c.threw?.name)}: ${String(c.threw?.message)}`);
  if (!own(c, "value")) throw new Error("no observation for this case");
  return c.value;
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;
/**
 * An own field of an observed record, of the stated kind: "digest", "array", "object" or a typeof name. A comparison
 * between two observed values (equal, notEqual) reads its operands through need(): a missing or mistyped field fails the
 * case, so an omission is never equal to another omission, nor unequal to a status (Codex review of M2).
 */
export function need(observed, key, kind) {
  if (!own(observed, key)) throw new Error(`the observation has no ${key}`);
  const v = observed[key];
  const ok = kind === "digest" ? typeof v === "string" && DIGEST.test(v)
    : kind === "array" ? Array.isArray(v)
    : kind === "object" ? v !== null && typeof v === "object" && !Array.isArray(v)
    : typeof v === kind;
  if (!ok) throw new Error(`${key} is not a ${kind}`);
  return v;
}

/** Judges an observation with [id, check(value)] pairs and prints one TAP point per case. */
export async function judgeAll(judgments, observation) {
  if (!own(observation, "v") || observation.v !== 1) throw new Error("the observation is not version 1");
  await runCases(judgments.map(([id, check]) => [id, () => check(observed(observation, id))]));
}

/** Reads the observation a judge process receives: argv[2], else observation.json in the working directory. */
export const readObservation = () => JSON.parse(readFileSync(process.argv[2] ?? "observation.json", "utf8"));
