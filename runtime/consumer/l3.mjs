#!/usr/bin/env node
// L3 consumer gate (M5; plan SS13.2 "L3 consumidor": deterministic, PASS required for the
// merge of a bump/migration PR). Runs the checks a CONSUMER repo needs, from the platform
// code that is pinned by its lock:
//   lock         ai-native.lock.json valid                         (else NOT_ADOPTED -> FAIL)
//   bootstrap    status READY for the pinned release (sync done by the caller, offline here)
//   integrity    STATUS/git integrity of the consumer (NOT_APPLICABLE if it keeps no STATUS.md)
//   circuit      deterministic dry-run: ASSESS over the PR's changed paths -> depth
//   p45          touched runs/**/events.jsonl: chain, append-only vs base, runtime-made review ids,
//                review-gate for the strictest depth
//   adoption     if an adoption/migration journal exists, every journaled file still matches its hash (an edit warns: it is the project's)
//   tracking     every file ai-native manages is part of the committed state a clean clone gets (not ignored, not untracked,
//                not absent); FAIL otherwise. NOT_APPLICABLE when nothing is journaled
//   product      the profile's productTestCommand if set, else NOT_APPLICABLE (never a silent pass); each step limited to the
//                BASE lock's productTimeoutMinutes (default 10), a step killed by the limit FAILs and says so
// Read-only except for running the product test command the consumer itself declares.
//   node runtime/consumer/l3.mjs --project <dir> --cache <dir> [--base <ref>] [--require-base] [--json] [--out <file>]
// --require-base is what the PR workflow passes: with no resolvable base the circuit and p45 checks FAIL
// instead of degrading to NOT_APPLICABLE (a gate must not fail open when its context is missing).
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readLock, status as bootstrapStatus } from "../bootstrap/install.mjs";
import { checkIntegrity } from "../status/integrity.mjs";
import { assess } from "../circuit/assess.mjs";
import { changedFiles, readFromCommit } from "../gates/control-plane.mjs";
import { checkReviewIndependence } from "../gates/reviewer-independence.mjs";
import { readOwnership, JournalError } from "../migrate/journals.mjs";
import { normalizedSha } from "../migrate/adopt.mjs";
import { checkTracking, checkPersistedState, describe as describeTracking, remedy } from "../migrate/tracking.mjs";
import { validateProject as validateConstitution } from "../policy/constitution-extension.mjs";
import { checkProject as checkArchitecture } from "../policy/architecture.mjs";
import { checkHumanGate, allowNoneFromLock } from "../policy/hitl.mjs";
import { statusFromCounts, exitCodeFor, formatLine } from "../lib/result.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const PLATFORM_ROOT = join(here, "..", "..");

/** the journaled hash judged on the text with CRLF read as LF (a checkout's core.autocrlf is not an edit); one read, no check-then-use */
function matchesJournal(project, rel, hash) {
  try {
    return normalizedSha(readFileSync(join(project, rel))) === hash;
  } catch {
    return false;
  }
}

function check(id, status, detail = "", extra = {}) {
  return { id, status, detail, ...extra };
}

export function runL3({ project, cache, base = null, requireBase = false, platformRoot = PLATFORM_ROOT, run = spawnSync }) {
  const checks = [];
  const { lock, errors: lockErrors } = readLock(project);
  if (lockErrors.length) {
    checks.push(check("lock", "FAIL", lockErrors.join("; ")));
    return finish(checks, {});
  }
  checks.push(check("lock", "PASS", `${lock.platform.version} ${lock.platform.commit.slice(0, 7)}`));

  const boot = bootstrapStatus({ projectRoot: project, cacheRoot: cache, offline: true });
  checks.push(boot.state === "READY" ? check("bootstrap", "PASS", `READY ${boot.detail}`) : check("bootstrap", "FAIL", `${boot.state}: ${boot.detail}`));

  const integrity = checkIntegrity(project);
  checks.push(
    integrity.status === "NOT_APPLICABLE"
      ? check("integrity", "NOT_APPLICABLE", "no STATUS.md in this consumer")
      : check("integrity", integrity.status === "FAIL" ? "FAIL" : "PASS", [...integrity.errors, ...integrity.warnings].join("; ")),
  );

  let changed = [];
  let depth = null;
  if (!base && requireBase) checks.push(check("circuit", "FAIL", "a base ref is required (PR gate) and none was resolved: the change cannot be assessed"));
  if (base) {
    try {
      changed = changedFiles(project, base, "HEAD");
    } catch (error) {
      checks.push(check("circuit", "FAIL", `cannot diff against base '${base}': ${error.message}`));
    }
  }
  if (!checks.some((c) => c.id === "circuit")) {
    if (changed.length) {
      const a = assess(changed);
      depth = a.depth;
      checks.push(check("circuit", "PASS", `ASSESS(${changed.length} changed path(s)) -> ${a.depth} (score ${a.score}, risk ${a.risk})`, { depth: a.depth }));
    } else {
      checks.push(check("circuit", "NOT_APPLICABLE", base ? "no changes against base" : "no --base given"));
    }
  }

  if (base) {
    const findings = checkReviewIndependence(changed, (p) => readFromCommit(project, base, p), (p) => readFromCommit(project, "HEAD", p));
    checks.push(findings.length ? check("p45", "FAIL", findings.map((f) => `[${f.code}] ${f.path}`).join("; ")) : check("p45", changed.some((p) => /^runs\/.+\/events\.jsonl$/.test(p)) ? "PASS" : "NOT_APPLICABLE", "events.jsonl review-gate"));
  } else {
    checks.push(requireBase ? check("p45", "FAIL", "a base ref is required (PR gate): events.jsonl cannot be checked against base") : check("p45", "NOT_APPLICABLE", "no --base given"));
  }

  checks.push(...policyChecks({ project, changed, base, lock, platformRoot }));

  // Persisted state: the journals are read as a unit (contract in runtime/migrate/journals.mjs). A journal that is not what its writer
  // produces fails closed; what the BASE branch's journals owned must still be owned (N-02b: deleting one of two journals went unseen).
  let owned = null;
  let corrupt = null;
  try {
    owned = readOwnership(project);
  } catch (error) {
    if (!(error instanceof JournalError)) throw error;
    corrupt = error.message;
  }
  let persisted;
  try {
    persisted = checkPersistedState(project, { base });
  } catch (error) {
    persisted = { status: "FAIL", detail: `the persisted state could not be judged (${error.message}); the gate fails closed` };
  }
  if (corrupt) {
    checks.push(check("adoption", "FAIL", `corrupt journal: ${corrupt}`));
    checks.push(check("tracking", "FAIL", `corrupt journal: ${corrupt}. Restore it from the base branch or revert the adoption (consumer.mjs --revert)`));
  } else if (owned.hasAdoption || owned.hasMigration) {
    const journaled = { ...owned.adopted, ...owned.created };
    const drift = Object.entries(journaled).filter(([rel, hash]) => !matchesJournal(project, rel, hash)).map(([rel]) => rel);
    checks.push(drift.length ? check("adoption", "WARN", `${drift.length} adopted file(s) changed or missing since adoption: ${drift.slice(0, 5).join(", ")}`) : check("adoption", "PASS", `${Object.keys(journaled).length} adopted file(s) intact`));
    // the check that matters for reproducibility: what ai-native manages must be in the commit under test, so the PR
    // checkout (a clean clone) is judged, not the disk of whoever ran the adoption. Fails closed: this is the gi-clinicadental escape.
    let tracking;
    try {
      tracking = checkTracking(project);
    } catch (error) {
      tracking = { status: "FAIL", ignored: [], untracked: [], absent: [], divergent: [], unsafe: [], detail: `git could not be queried (${error.message}); tracking cannot be judged and the gate fails closed` };
    }
    checks.push(tracking.status === "FAIL" && tracking.detail.startsWith("git could not") ? check("tracking", "FAIL", tracking.detail) : tracking.status === "FAIL" ? check("tracking", "FAIL", `MANAGED_FILE_NOT_REPRODUCIBLE: ${describeTracking(tracking)}. ${remedy(tracking)}`) : persisted.status === "FAIL" ? check("tracking", "FAIL", persisted.detail) : check("tracking", tracking.status, tracking.detail));
  } else {
    checks.push(check("adoption", "NOT_APPLICABLE", "no adoption journal"));
    // a PR must not switch the check off by deleting the journals while keeping what they listed: judge the base journals
    checks.push(persisted.status === "FAIL" ? check("tracking", "FAIL", persisted.detail) : check("tracking", "NOT_APPLICABLE", "nothing is journaled as managed"));
  }

  // the profile (hence the product test command) is the BASE lock's when the base has one: a PR must not
  // switch itself to a profile with no test command to turn `product` into NOT_APPLICABLE
  const baseLockText = base ? readFromCommit(project, base, "ai-native.lock.json") : null;
  let profileLock = lock;
  if (baseLockText !== null) {
    try {
      profileLock = JSON.parse(baseLockText);
    } catch {
      checks.push(check("product", "FAIL", "the lock on the base branch is not valid JSON"));
    }
  }
  if (!checks.some((c) => c.id === "product")) {
    const product = productTests({ project, lock: profileLock, platformRoot, run });
    // A limit changed in this PR does not apply to it (judged by the base, like the profile); say so instead of ignoring it silently.
    const shown = (l) => (l.productTimeoutMinutes === undefined ? `default ${DEFAULT_PRODUCT_TIMEOUT_MINUTES}` : JSON.stringify(l.productTimeoutMinutes));
    const effective = (l) => (l.productTimeoutMinutes === undefined ? DEFAULT_PRODUCT_TIMEOUT_MINUTES : l.productTimeoutMinutes);
    if (profileLock !== lock && profileLock && typeof profileLock === "object" && !Array.isArray(profileLock) && effective(lock) !== effective(profileLock)) {
      product.detail += `; productTimeoutMinutes ${shown(lock)} in this PR is not applied: the base lock's ${shown(profileLock)} judges it (it applies once merged)`;
    }
    checks.push(product);
  }
  return finish(checks, { depth, changed: changed.length });
}


/**
 * The three policies of runtime/policy/*, run from the pinned platform against the consumer (one implementation, no copy):
 * constitution inheritance, architecture contract (optional) and the human gate derived from the real diff.
 * The architecture contract is read from the BASE branch when it has one, so a PR cannot loosen the rules it is judged by.
 */
export function policyChecks({ project, changed, base, lock, platformRoot }) {
  const out = [];
  const ext = validateConstitution(project);
  out.push(ext.length ? check("constitution", "FAIL", ext.join("; ")) : check("constitution", "PASS", existsSync(join(project, ".specify", "memory", "constitution.md")) ? "local extension is additions-only" : "inherits the ai-native constitution"));

  const baseContract = base ? readFromCommit(project, base, "architecture.json") : null;
  const headPath = join(project, "architecture.json");
  const contractText = baseContract ?? (existsSync(headPath) ? readFileSync(headPath, "utf8") : null);
  if (contractText === null) out.push(check("architecture", "NOT_APPLICABLE", "no architecture.json (optional)"));
  else {
    try {
      const violations = checkArchitecture(project, JSON.parse(contractText));
      const edited = changed.includes("architecture.json") && baseContract !== null;
      out.push(violations.length ? check("architecture", "FAIL", violations.slice(0, 5).map((v) => `[${v.rule}] ${v.file}: ${v.message}`).join("; ")) : edited ? check("architecture", "WARN", "architecture.json changed in this PR: judged by the base contract, needs human review") : check("architecture", "PASS", "layer, module and dependency rules respected"));
    } catch (error) {
      out.push(check("architecture", "FAIL", `architecture.json is not valid JSON: ${error.message}`));
    }
  }

  if (base && changed.length) {
    // the profile is the BASE lock's: a PR cannot repoint itself to a profile that allows `none`
    let baseLock = lock;
    try {
      baseLock = JSON.parse(readFromCommit(project, base, "ai-native.lock.json") ?? "null") ?? lock;
    } catch {
      return [...out, check("human-gate", "FAIL", "the lock on the base branch is not valid JSON")];
    }
    const gate = checkHumanGate({ project, base, changedPaths: changed, allowNone: allowNoneFromLock(baseLock, platformRoot) });
    out.push(check("human-gate", gate.ok ? "PASS" : "FAIL", gate.units.map((u) => `${u.unit}: risk ${u.risk}, ${u.gate}${u.reasons.length ? ` (${u.reasons.join("; ")})` : ""}`).join("; ")));
  } else out.push(check("human-gate", "NOT_APPLICABLE", "no base diff to derive the gate from"));
  return out;
}

/** Minutes each product step may run when the base lock sets no productTimeoutMinutes. */
export const DEFAULT_PRODUCT_TIMEOUT_MINUTES = 10;

export function productTests({ project, lock, platformRoot, run }) {
  if (!lock || typeof lock !== "object" || Array.isArray(lock)) return check("product", "FAIL", "the lock judging the product tests is not a JSON object");
  const profileId = lock.profiles?.[0];
  if (!profileId) return check("product", "FAIL", "lock declares no profile");
  const profilePath = join(platformRoot, "profiles", `${profileId}.json`);
  if (!existsSync(profilePath)) return check("product", "FAIL", `profile '${profileId}' not found in the pinned platform`);
  const profile = JSON.parse(readFileSync(profilePath, "utf8"));
  const command = profile.productTestCommand;
  if (!command) return check("product", "NOT_APPLICABLE", "profile declares no productTestCommand");
  // monorepo/subdir: the directory comes from the lock (base branch, schema-validated), never from the consumer PR
  let cwd = project;
  if (lock.productDir !== undefined) {
    if (typeof lock.productDir !== "string") return check("product", "FAIL", "productDir must be a string");
    cwd = resolve(project, lock.productDir);
    const rel = relative(project, cwd);
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.\/-]*$/.test(lock.productDir) || rel.startsWith("..") || isAbsolute(rel) || !existsSync(cwd)) return check("product", "FAIL", `productDir '${lock.productDir}' is invalid or missing`);
    // the lexical check above does not follow symlinks/junctions: a link inside the consumer that points outside it must not
    // become the working directory (the platform runs the profile's commands there), so compare the REAL paths too
    const realRel = relative(realpathSync(project), realpathSync(cwd));
    if (realRel.startsWith("..") || isAbsolute(realRel)) return check("product", "FAIL", `productDir '${lock.productDir}' resolves outside the project (symlink or junction)`);
  }
  // Time limit of each step: from the lock on the base branch (like productDir), never from the consumer PR.
  const minutes = lock.productTimeoutMinutes === undefined ? DEFAULT_PRODUCT_TIMEOUT_MINUTES : lock.productTimeoutMinutes;
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 120) return check("product", "FAIL", `productTimeoutMinutes must be an integer from 1 to 120, got ${JSON.stringify(lock.productTimeoutMinutes)}`);
  const limits = { cwd, shell: true, encoding: "utf8", timeout: minutes * 60 * 1000, maxBuffer: 32 * 1024 * 1024 };
  // A step killed by the limit is reported as such: a timeout is not a test failure, and the log must not hide which one it was.
  const outcome = (s) => (s.error?.code === "ETIMEDOUT" ? `killed by the ${minutes}-minute limit (productTimeoutMinutes)` : `exit ${s.status ?? s.signal}`);
  // The setup command comes from the pinned platform profile (like the test command), never from the consumer PR.
  if (profile.productSetupCommand) {
    const s = run(profile.productSetupCommand, limits);
    if (s.status !== 0) return check("product", "FAIL", `setup \`${profile.productSetupCommand}\` ${outcome(s)}: dependencies could not be installed, tests not run`);
  }
  const r = run(command, limits);
  return r.status === 0 ? check("product", "PASS", `\`${command}\` exit 0`) : check("product", "FAIL", `\`${command}\` ${outcome(r)}`);
}

function finish(checks, data) {
  const errors = checks.filter((c) => c.status === "FAIL").length;
  const warnings = checks.filter((c) => c.status === "WARN").length;
  return { status: statusFromCounts({ errors, warnings }), checks, ...data };
}

function main() {
  const argv = process.argv.slice(2);
  const value = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : null);
  const project = resolve(value("--project") ?? process.cwd());
  const cacheArg = value("--cache") ?? process.env.AI_NATIVE_CACHE;
  if (!cacheArg) {
    console.error("l3: --cache <dir> (or AI_NATIVE_CACHE) is required");
    process.exit(2);
  }
  const cache = resolve(cacheArg);
  const report = runL3({ project, cache, base: value("--base"), requireBase: argv.includes("--require-base") });
  const out = value("--out");
  if (out) writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  if (argv.includes("--json")) console.log(JSON.stringify(report, null, 2));
  else {
    for (const c of report.checks) console.log(`${c.status.padEnd(14)} ${c.id.padEnd(10)} ${c.detail}`);
    console.log(formatLine(report.status, { errors: report.checks.filter((c) => c.status === "FAIL").length, warnings: report.checks.filter((c) => c.status === "WARN").length }));
  }
  process.exitCode = exitCodeFor(report.status);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
