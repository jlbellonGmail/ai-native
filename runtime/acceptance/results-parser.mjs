// Structured result parsers (spec 002 RF-23, RF-24): TAP 13, JUnit XML and the
// Node test runner (spec reporter). Observed case IDs come from the output,
// never from the exit code alone.
const MAX_BYTES = 8 * 1024 * 1024;

const addCase = (cases, errors, id, status) => {
  if (cases.has(id)) {
    errors.push(`duplicate observed case ${id}`);
    if (status === "fail") cases.set(id, { status });
    return;
  }
  cases.set(id, { status });
};

/**
 * @returns {{ cases: Map<id,{status}>, errors: string[] }} status: pass | fail | skip
 * A complete transcript has exactly one top-level plan (1..N) whose N equals the number of top-level test points, and
 * no bail-out: a missing, repeated or inconsistent plan, or a `Bail out!` at any depth, is a parse error, so the
 * runner is BLOCKED whatever its points say (review 01a26c56; the trusted evaluator's parser applies the same rules).
 */
export function parseTap13(text) {
  const cases = new Map();
  const errors = [];
  if (!/^TAP version 1[34]\b/m.test(text)) errors.push("not TAP output (no version line)");
  const re = /^(\s*)(not ok|ok)\s+\d+\s*-?\s*(.*?)\s*$/;
  const plans = [];
  let points = 0;
  let bailed = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*Bail out!/i.test(line)) { bailed = true; continue; }
    const plan = /^1\.\.(\d+)\s*(#.*)?$/.exec(line); // a top-level plan; nested subtest plans are indented
    if (plan) { plans.push(Number(plan[1])); continue; }
    const m = re.exec(line);
    if (!m || m[1].length > 0) continue; // nested subtest points belong to their parent
    points += 1;
    const raw = m[3];
    const directive = /\s#\s*(SKIP|TODO)\b/i.test(raw);
    const id = raw.replace(/\s#\s*(SKIP|TODO)\b.*$/i, "").trim();
    if (!id) { errors.push("a TAP test point has no name"); continue; }
    addCase(cases, errors, id, directive ? "skip" : m[2] === "ok" ? "pass" : "fail");
  }
  if (bailed) errors.push("the runner bailed out (Bail out!)");
  if (plans.length !== 1) errors.push(plans.length ? `more than one TAP plan (${plans.length})` : "no TAP plan (1..N): the transcript may be incomplete");
  else if (plans[0] !== points) errors.push(`the TAP plan announces ${plans[0]} test point(s), the output has ${points}`);
  return { cases, errors };
}

const decode = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
export function parseJUnit(text) {
  const cases = new Map();
  const errors = [];
  if (!/<testsuites?\b/.test(text)) errors.push("not JUnit XML (no <testsuite>)");
  const re = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  let m;
  while ((m = re.exec(text))) {
    const name = /\bname="([^"]*)"/.exec(m[1]);
    if (!name) { errors.push("a testcase has no name"); continue; }
    const body = m[3] ?? "";
    const status = /<skipped\b/.test(body) ? "skip" : /<(failure|error)\b/.test(body) ? "fail" : "pass";
    addCase(cases, errors, decode(name[1]), status);
  }
  return { cases, errors };
}

/** Node `--test-reporter=spec` lines: ✔ pass, ✖ fail, ﹣ skip/todo. Suites are not cases. */
export function parseNodeTest(text) {
  const cases = new Map();
  const errors = [];
  const re = /^\s*(✔|✖|﹣)\s+(.+?)(?:\s+\([0-9.]+ms\))?(?:\s+#\s*(?:SKIP|TODO).*)?\s*$/;
  let sawSummary = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^ℹ (tests|pass|fail) /.test(line)) sawSummary = true;
    // the spec reporter repeats every failure under "✖ failing tests:" after the summary: a recap, not new cases
    if (/^✖ failing tests:\s*$/.test(line)) break;
    const m = re.exec(line);
    if (!m) continue;
    addCase(cases, errors, m[2].trim(), m[1] === "✔" ? "pass" : m[1] === "✖" ? "fail" : "skip");
  }
  if (!sawSummary) errors.push("not a node test report (no summary)");
  return { cases, errors };
}

export function parseStructured(format, output) {
  if (typeof output !== "string" || !output.length) return { cases: new Map(), errors: ["runner produced no structured output"] };
  if (Buffer.byteLength(output) > MAX_BYTES) return { cases: new Map(), errors: ["structured output exceeds the size bound"] };
  switch (format) {
    case "tap13": return parseTap13(output);
    case "junit": return parseJUnit(output);
    case "node-test": return parseNodeTest(output);
    default: return { cases: new Map(), errors: [`unknown format ${format}`] };
  }
}

/**
 * Evaluates observed cases against the registered mandatory case IDs.
 * Zero observed, missing, skipped/todo or unknown IDs are BLOCKED whatever the
 * exit code; a failing mandatory case is FAIL; all passing is PASS (RF-24).
 */
export function evaluateObserved({ expectedIds, observed, parseErrors = [], minObserved = 1, exitCode = 0 }) {
  const reasons = [...parseErrors];
  if (observed.size === 0) return { status: "BLOCKED", reasons: [...reasons, "zero observed cases"], perCase: {} };
  if (observed.size < minObserved) reasons.push(`observed ${observed.size} case(s), below the contract minimum ${minObserved}`);
  const perCase = {};
  let failed = false;
  for (const id of expectedIds) {
    const o = observed.get(id);
    if (!o) { reasons.push(`mandatory case ${id} was not observed`); perCase[id] = "BLOCKED"; continue; }
    if (o.status === "skip") { reasons.push(`mandatory case ${id} was skipped`); perCase[id] = "BLOCKED"; continue; }
    if (o.status === "fail") { failed = true; perCase[id] = "FAIL"; } else perCase[id] = "PASS";
  }
  for (const id of observed.keys()) if (!expectedIds.includes(id)) reasons.push(`observed case ${id} does not match the plan`);
  if (reasons.length) return { status: "BLOCKED", reasons, perCase };
  if (failed) return { status: "FAIL", reasons: ["a mandatory case failed"], perCase };
  if (exitCode !== 0) return { status: "FAIL", reasons: [`runner exited ${exitCode} although all observed cases passed`], perCase };
  return { status: "PASS", reasons: [], perCase };
}

/**
 * A case's result inside its runner's evaluation. A runner-level FAIL or BLOCKED (nonzero exit, parse errors,
 * unexpected or too few observed cases) is never hidden behind a per-case PASS (Codex review, 2026-12-02).
 */
export function caseStatus(evaluated, id) {
  const own = evaluated?.perCase?.[id];
  if (evaluated?.status === "PASS") return own ?? "BLOCKED";
  // FAIL only when the case itself failed: a runner-level failure of a passing case is BLOCKED, so it can never
  // stand in the ledger as a case FAIL (which 002 RF-32 credits as a seeded-failure run)
  return own === "FAIL" ? "FAIL" : "BLOCKED";
}
