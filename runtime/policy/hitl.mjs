// Human gate per work unit: required | final-only | none, chosen by risk.
// The decision is DERIVED, not declared: risk comes from the changed paths (ASSESS), control plane
// from the trusted base gate config, environment from the caller (CI / release), and `none` needs the
// repo policy (profile.governance.allowNone) on top of the work unit's own explicit declaration
// (human_gate: none + autonomy: full). It never lifts branch protection or the release policy.
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assess } from "../circuit/assess.mjs";
import { classifyPaths, loadGateConfig } from "../gates/control-plane.mjs";
import { detectDowngrades } from "../acceptance/downgrade.mjs";
import { caseSurface, caseSurfaceDirs, caseImplementationFindings } from "../acceptance/case-surface.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const PLATFORM_ROOT = join(here, "..", "..");
const KNOWN = new Set(["risk", "humanGate", "autonomy", "controlPlane", "release", "production", "security", "acceptanceGovernance"]);
export const ENVIRONMENTS = ["development", "release", "production"];

export const loadHitlPolicy = (root = PLATFORM_ROOT) => JSON.parse(readFileSync(join(root, "contracts", "hitl-policy.json"), "utf8"));

/**
 * Pure rule: effective gate for a unit whose facts are already known.
 * @returns {{ok:boolean, gate:string, reasons:string[]}} gate is the effective gate; reasons explain a refusal or a forced upgrade.
 */
export function resolveHumanGate(unit, policy = loadHitlPolicy()) {
  const rule = Object.hasOwn(policy.risks, unit.risk) ? policy.risks[unit.risk] : null;
  if (!rule) return { ok: false, gate: "required", reasons: [`unknown risk: ${unit.risk}`] };
  const unknown = Object.keys(unit).filter((k) => !KNOWN.has(k));
  if (unknown.length) return { ok: false, gate: "required", reasons: [`unknown work unit key: ${unknown.join(", ")}`] };
  const forced = policy.forceRequired.filter((flag) => unit[flag]);
  const wanted = unit.humanGate ?? rule.default;
  if (!policy.gates.includes(wanted)) return { ok: false, gate: "required", reasons: [`unknown human_gate: ${wanted}`] };
  if (!rule.allowed.includes(wanted)) {
    return { ok: false, gate: "required", reasons: [`human_gate ${wanted} is not allowed for ${unit.risk} risk (allowed: ${rule.allowed.join(", ")})`] };
  }
  if (wanted === "none" && unit.autonomy !== policy.noneRequires.autonomy) {
    return { ok: false, gate: "required", reasons: [`human_gate none requires autonomy: ${policy.noneRequires.autonomy}`] };
  }
  if (forced.length && wanted !== "required") {
    // not a refusal: protection wins, the unit simply keeps its human gate
    return { ok: true, gate: "required", reasons: [`${forced.join(", ")} keeps the human gate required (external protection wins)`] };
  }
  return { ok: true, gate: wanted, reasons: [] };
}

export function assertHumanGate(unit, policy) {
  const result = resolveHumanGate(unit, policy);
  if (!result.ok) throw new Error(result.reasons.join("; "));
  return result;
}

/**
 * Derives the facts from evidence and applies the rule.
 * @param {{changedPaths:string[], declared?:{humanGate?:string, autonomy?:string}, controlPlanePatterns?:string[],
 *          environment?:string, allowNone?:boolean}} input
 * No changed paths means the change cannot be assessed: risk is `medium` (never `none`, never silently low).
 */
export function deriveHumanGate({ changedPaths = [], declared = {}, controlPlanePatterns = [], environment = "development", allowNone = false, acceptanceFindings = [] }, policy = loadHitlPolicy()) {
  if (!ENVIRONMENTS.includes(environment)) return { ok: false, gate: "required", risk: "high", reasons: [`unknown environment: ${environment}`] };
  const assessed = changedPaths.length ? assess(changedPaths) : null;
  const risk = assessed ? assessed.risk.toLowerCase() : "medium";
  const facts = {
    risk,
    controlPlane: classifyPaths(changedPaths, controlPlanePatterns).controlPlane.length > 0,
    release: environment === "release",
    production: environment === "production",
    security: Boolean(assessed?.signals.some((s) => s.code === "sensitive-or-data")),
    ...(acceptanceFindings.length ? { acceptanceGovernance: true } : {}),
  };
  if (declared.humanGate !== undefined) facts.humanGate = declared.humanGate;
  if (declared.autonomy !== undefined) facts.autonomy = declared.autonomy;
  if (facts.humanGate === "none" && !allowNone) {
    return { ok: false, gate: "required", risk, reasons: ["human_gate none is not allowed by this repository's policy (opt in with governance.allowNone in ai-native.lock.json on the base branch)"] };
  }
  const resolved = resolveHumanGate(facts, policy);
  // every acceptance governance finding is listed (review packet / evidence), 002 RF-25
  if (acceptanceFindings.length) resolved.reasons = [...resolved.reasons, ...acceptanceFindings.map((f) => `acceptance governance: ${f.kind} ${f.detail}`)];
  return { ...resolved, risk, ...(acceptanceFindings.length ? { acceptanceFindings } : {}) };
}

const DECLARATION = (key) => new RegExp(`^[ \\t>*-]*${key}:[ \\t]*([A-Za-z-]+)`, "im");

/** `human_gate:` / `autonomy:` lines of a spec.md (the work unit's explicit declaration, reviewed in the PR). */
export function readDeclaration(specText) {
  // fenced code blocks are examples, not declarations
  specText = specText.replace(/^[ \t]*(```|~~~)[\s\S]*?^[ \t]*\1[^\n]*$/gm, "");
  const gate = DECLARATION("human_gate").exec(specText);
  const autonomy = DECLARATION("autonomy").exec(specText);
  return { ...(gate && { humanGate: gate[1].toLowerCase() }), ...(autonomy && { autonomy: autonomy[1].toLowerCase() }) };
}

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
}

/**
 * Gate check of a change in a project: every changed `specs/<slug>/spec.md` is a work unit; its declaration
 * (or the default) is evaluated against facts derived from the whole change. No spec = one anonymous unit, defaults only.
 * @returns {{ok:boolean, units:{unit:string, ok:boolean, gate:string, risk:string, reasons:string[]}[]}}
 */
export function checkHumanGate({ project, changedPaths, base = null, allowNone = false, environment = "development", controlPlanePatterns = null, requireGateConfig = false, policy = loadHitlPolicy(), acceptanceFindings = null }) {
  let patterns = controlPlanePatterns;
  if (patterns === null) {
    try {
      patterns = base ? loadGateConfig(project, base).controlPlane : [];
    } catch (error) {
      // only a consumer that never had a gate config ("not found") has no control-plane globs of its own;
      // an invalid config, or a missing one where it is required, fails closed
      const absent = /not found at base/.test(error.message);
      if (!absent || requireGateConfig) return { ok: false, units: [{ unit: "(gate config)", ok: false, gate: "required", risk: "high", reasons: [`control-plane config unusable: ${error.message}`] }] };
      patterns = [];
    }
  }
  const specs = changedPaths.filter((p) => /^specs\/[^/]+\/spec\.md$/.test(p));
  const declared = specs.map((p) => ({ unit: p, declaration: existsSync(join(project, p)) ? readDeclaration(readFileSync(join(project, p), "utf8")) : {} }));
  if (!declared.length) declared.push({ unit: "(change)", declaration: {} });
  const findings = acceptanceFindings ?? (base ? acceptanceFindingsAgainstBase(project, base, changedPaths) : []);
  const unitNames = new Set(declared.map((d) => d.unit));
  const units = declared.map(({ unit, declaration }) => ({ unit, ...deriveHumanGate({ changedPaths, declared: declaration, controlPlanePatterns: patterns, environment, allowNone, acceptanceFindings: findingsFor(unit, findings, unitNames) }, policy) }));
  return { ok: units.every((u) => u.ok), units };
}

/**
 * Findings that concern a unit: its own feature's, project-wide (contract, cutoff) findings, and those of a feature
 * with no unit of its own (e.g. a plan-only change next to another feature's spec): every finding reaches a unit.
 */
const findingsFor = (unit, findings, unitNames = new Set()) => findings.filter((f) => !f.slug || unit === "(change)" || unit === `specs/${f.slug}/spec.md` || !unitNames.has(`specs/${f.slug}/spec.md`));

const readJsonText = (t) => {
  if (t === null || t === undefined) return null;
  try { return JSON.parse(t); } catch { return { __invalid: true }; }
};

/**
 * 002 RF-25 early feedback: BASE vs candidate acceptance governance data, read as data (git show / file read),
 * never executed. This runs candidate-branch platform code in ci.yml and is NOT the trusted verdict.
 */
export function acceptanceFindingsAgainstBase(project, base, changedPaths) {
  const CONTRACT = "acceptance/validation-contract.json";
  const CUTOFF = "acceptance/legacy-cutoff.json";
  const atBase = (p) => git(project, ["show", `${base}:${p}`]);
  const atHead = (p) => (existsSync(join(project, p)) ? readFileSync(join(project, p), "utf8") : null);
  const MANIFEST = "acceptance/dependency-manifest.json";
  // R-1 (v4.1.0): a changed file of the case implementation surface (BASE or working-tree contract) is a finding,
  // as in the trusted verdict: a weakened or deleted assertion forces the human gate here too
  const changedSet = new Set(changedPaths);
  const baseKind = (p) => { const t = git(project, ["cat-file", "-t", `${base}:${p}`]); return t?.trim() === "blob" ? "file" : t?.trim() === "tree" ? "dir" : null; };
  const baseList = (d) => (git(project, ["ls-tree", "-r", "-z", "--name-only", base, "--", d]) ?? "").split("\0").filter(Boolean);
  const headKind = (p) => { try { const st = statSync(join(project, p)); return st.isFile() ? "file" : st.isDirectory() ? "dir" : null; } catch { return null; } };
  const headList = (d) => { try { return readdirSync(join(project, d), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => relative(project, join(e.parentPath ?? e.path, e.name)).replaceAll("\\", "/")); } catch { return []; } };
  const baseContract = readJsonText(atBase(CONTRACT));
  const headContract = readJsonText(atHead(CONTRACT));
  const caseFindings = caseImplementationFindings({
    baseSurface: caseSurface({ contract: baseContract, kind: baseKind, read: atBase, list: baseList }),
    headSurface: caseSurface({ contract: headContract, kind: headKind, read: atHead, list: headList }),
    same: (p) => !changedSet.has(p),
    atBase: (p) => baseKind(p) === "file",
    dirs: [...caseSurfaceDirs({ contract: baseContract, kind: baseKind }), ...caseSurfaceDirs({ contract: headContract, kind: headKind })],
  });
  const relevant = changedPaths.filter((p) => p === CONTRACT || p === CUTOFF || p === MANIFEST || /^specs\/[^/]+\/(spec\.md|acceptance\/plan\.json)$/.test(p));
  if (!relevant.length) return caseFindings;
  const out = [...caseFindings];
  const baseSpecs = git(project, ["ls-tree", "-d", "--name-only", `${base}:specs`]);
  const specSlugs = baseSpecs === null ? [] : baseSpecs.split(/\r?\n/).filter(Boolean).map((p) => p.replace(/^specs\//, ""));
  // features whose acceptance was established at BASE (plan present) may not be moved into a new cutoff
  const basePlans = git(project, ["ls-tree", "-r", "--name-only", base, "--", "specs"]);
  const establishedSlugs = (basePlans ?? "").split(/\r?\n/).map((p) => /^specs\/([^/]+)\/acceptance\/plan\.json$/.exec(p)?.[1]).filter(Boolean);
  const shared = { contract: readJsonText(atBase(CONTRACT)), cutoff: readJsonText(atBase(CUTOFF)), manifest: readJsonText(atBase(MANIFEST)), specSlugs, establishedSlugs };
  const sharedHead = { contract: readJsonText(atHead(CONTRACT)), cutoff: readJsonText(atHead(CUTOFF)), manifest: readJsonText(atHead(MANIFEST)) };
  const slugs = [...new Set(relevant.map((p) => /^specs\/([^/]+)\//.exec(p)?.[1]).filter(Boolean))].sort();
  const project_wide = detectDowngrades({ ...shared, plan: null, specText: null }, { ...sharedHead, plan: null, specText: null }).findings;
  out.push(...project_wide);
  for (const slug of slugs) {
    const b = { ...shared, plan: readJsonText(atBase(`specs/${slug}/acceptance/plan.json`)), specText: atBase(`specs/${slug}/spec.md`) };
    const c = { ...sharedHead, plan: readJsonText(atHead(`specs/${slug}/acceptance/plan.json`)), specText: atHead(`specs/${slug}/spec.md`) };
    const own = detectDowngrades({ ...b, contract: b.contract, cutoff: null }, { ...c, cutoff: null }).findings.filter((f) => !project_wide.some((g) => g.kind === f.kind && g.detail === f.detail));
    out.push(...own.map((f) => ({ ...f, slug })));
  }
  return out;
}

/** Repo policy comes from the pinned profile, never from the project's own files. */
export function allowNoneFor(profileId, platformRoot = PLATFORM_ROOT) {
  const file = join(platformRoot, "profiles", `${profileId}.json`);
  if (!profileId || !existsSync(file)) return false;
  return JSON.parse(readFileSync(file, "utf8")).governance?.allowNone === true;
}

/**
 * Published opt-in: `none` is allowed when the lock of the BASE branch says `"governance": { "allowNone": true }`
 * (a reviewed, merged change; the PR under evaluation cannot grant it to itself) or the pinned profile does.
 * Absent means off: the safe default never changes.
 */
export function allowNoneFromLock(lock, platformRoot = PLATFORM_ROOT) {
  return lock?.governance?.allowNone === true || allowNoneFor(lock?.profiles?.[0], platformRoot);
}

/**
 * The gate check of the real change of `project` against `base`, read from git (the `hitl` command; also
 * used by `sdd review status`). Throws when git cannot evaluate the change.
 */
export function checkChangeAgainstBase({ project, base, environment = "development", profile = "factory" }) {
  if (!base) throw new Error("--base <ref> is required: the change must be assessed from git");
  // the real change = base..working tree (committed, staged and unstaged) plus untracked files: work in progress counts, so
  // an agent that has not committed yet cannot get a lighter gate than the commit would
  // NUL-delimited: line output quotes non-ASCII paths, which no control-plane glob would match
  const out = git(project, ["diff", "--name-only", "--no-renames", "-z", base]);
  const untracked = git(project, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (out === null || untracked === null) throw new Error(`cannot diff ${base} against the working tree`);
  // policy comes from the lock on the BASE ref (never from the working tree or a flag); --profile only applies without a base lock (factory)
  let baseLock = null;
  const lockText = git(project, ["show", `${base}:ai-native.lock.json`]);
  if (lockText !== null) {
    try {
      baseLock = JSON.parse(lockText);
    } catch {
      throw new Error("the lock on the base ref is not valid JSON");
    }
  }
  return checkHumanGate({
    project,
    base,
    changedPaths: [...new Set(`${out}\0${untracked}`.split("\0").filter(Boolean))],
    environment,
    allowNone: allowNoneFromLock(baseLock, undefined) || (baseLock === null && allowNoneFor(profile)),
    requireGateConfig: existsSync(join(project, "governance", "gates", "gates.json")),
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  // node hitl.mjs --base <ref> [--project .] [--environment development|release|production] [--profile <id>]
  // (in a consumer: `ai-native run -- hitl --base <ref>`; the policy is read from the lock on <ref>)
  // The diff and the base gate config are read from git; risk and protected areas are never taken from flags.
  const a = process.argv.slice(2);
  const val = (n) => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : undefined; };
  let result;
  try {
    result = checkChangeAgainstBase({ project: resolve(val("--project") ?? "."), base: val("--base"), environment: val("--environment") ?? "development", profile: val("--profile") ?? "factory" });
  } catch (error) {
    console.error(`FAIL: ${error.message}`);
    process.exit(1);
  }
  for (const u of result.units) console.log(`${u.ok ? "PASS" : "FAIL"} ${u.unit}: risk ${u.risk}, human_gate ${u.gate}${u.reasons.length ? ` (${u.reasons.join("; ")})` : ""}`);
  process.exit(result.ok ? 0 : 1);
}
