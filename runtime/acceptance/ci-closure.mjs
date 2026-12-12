// CI closure run (spec 002 RF-31): in a fresh checkout of the evaluated commit, re-run the mandatory acceptance
// cases of every changed feature and keep each runner's RAW structured output as an artifact. This job runs
// candidate code, so it never decides: the trusted `analyze` step (runtime/acceptance/verdict.mjs deriveClosure,
// from main) re-parses the raw bytes against the candidate plan read as Git objects.
//
// node runtime/acceptance/ci-closure.mjs --base <ref> --out <dir>
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_MANIFEST_PATH, runFeatureAcceptance } from "./feature.mjs";
import { buildGraph } from "./graph.mjs";
import { analyzeImpact, gitRefResolver } from "./impact.mjs";
import { featuresCoveringChanges } from "./evidence.mjs";
import { materializePinned, pinnedClosureAt, pinnedSelection, runPinnedFeature } from "./case-pinning.mjs";
import { runRunner } from "./runner.mjs";

export function changedFeatureSlugs(project, base) {
  const changed = execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", `${base}...HEAD`], { cwd: project, encoding: "utf8" }).split("\0").filter(Boolean);
  const direct = changed.map((p) => /^specs\/([^/]+)\//.exec(p)?.[1]).filter(Boolean);
  // a code-only change re-runs every feature whose plan (BASE or head) declares a changed path as a case input
  const mb = execFileSync("git", ["merge-base", base, "HEAD"], { cwd: project, encoding: "utf8" }).trim();
  const plans = [];
  for (const rev of [mb, "HEAD"]) {
    let files = [];
    try { files = execFileSync("git", ["ls-tree", "-r", "--name-only", rev, "--", "specs"], { cwd: project, encoding: "utf8" }).split("\n").filter((p) => /^specs\/[^/]+\/acceptance\/plan\.json$/.test(p)); } catch { files = []; }
    let contract = null;
    try { contract = JSON.parse(execFileSync("git", ["show", `${rev}:acceptance/validation-contract.json`], { cwd: project, encoding: "utf8", maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] })); } catch { contract = null; }
    for (const f of files) {
      try { plans.push({ slug: f.split("/")[1], contract, plan: JSON.parse(execFileSync("git", ["show", `${rev}:${f}`], { cwd: project, encoding: "utf8", maxBuffer: 1024 * 1024 })) }); } catch { /* an invalid plan is judged by the run itself */ }
    }
  }
  return [...new Set([...direct, ...featuresCoveringChanges(plans, changed)])].sort();
}

const readJsonIf = (file) => {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch (error) { return error.code === "ENOENT" ? null : { __invalid: true }; }
};

/**
 * 003 RF-2: when a provider's public contract changes, the features of its known consumers (plans whose `moduleId`
 * consumes it) are selected too, each once. Impact comes from spec 001's analyzer (declarations in
 * `acceptance/contract-changes.json`); an unverifiable public change is an `impact` BLOCKED entry, never skipped.
 */
export function impactSelection(project, base) {
  // the BASE graph counts too: deleting or editing the manifest can never drop a BASE obligation (re-review N1)
  let baseText = null;
  try {
    const mb = execFileSync("git", ["merge-base", base, "HEAD"], { cwd: project, encoding: "utf8" }).trim();
    baseText = execFileSync("git", ["show", `${mb}:${DEFAULT_MANIFEST_PATH}`], { cwd: project, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch { baseText = null; }
  let baseManifest = null;
  if (baseText !== null) { try { baseManifest = JSON.parse(baseText); } catch { baseManifest = { __invalid: true }; } }
  const headManifest = readJsonIf(join(project, DEFAULT_MANIFEST_PATH));
  if (baseManifest === null && headManifest === null) return { slugs: [], blocked: [] };
  const changed = execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", `${base}...HEAD`], { cwd: project, encoding: "utf8" }).split("\0").filter(Boolean);
  const declarations = readJsonIf(join(project, "acceptance", "contract-changes.json"));
  if (declarations?.__invalid) return { slugs: [], blocked: ["acceptance/contract-changes.json is not valid JSON"] };
  const blocked = [];
  const consumers = new Set();
  for (const [label, manifest] of [["BASE", baseManifest], ["head", headManifest]]) {
    if (manifest === null) continue;
    if (manifest.__invalid) { blocked.push(`${label} manifest is not valid JSON`); continue; }
    const g = buildGraph(manifest);
    if (!g.ok) { blocked.push(...g.errors.map((e) => `${label} manifest: ${e}`)); continue; }
    const own = (declarations?.changes ?? []).filter((d) => g.graph.modules.includes(d?.providerId) && g.graph.contractPath(d.providerId, d.contractId) !== null);
    const impact = analyzeImpact({ graph: g.graph, changedPaths: changed, declarations: own, resolveRef: gitRefResolver(project) });
    if (impact.status !== "OK") blocked.push(...impact.errors.map((e) => `${label} graph: ${e}`));
    else for (const c of impact.consumers) consumers.add(c);
  }
  if (blocked.length) return { slugs: [], blocked: [...new Set(blocked)].sort() };
  const slugs = [];
  const mapped = new Set();
  const specs = join(project, "specs");
  for (const d of existsSync(specs) ? readdirSync(specs, { withFileTypes: true }) : []) {
    if (!d.isDirectory()) continue;
    const plan = readJsonIf(join(specs, d.name, "acceptance", "plan.json"));
    if (plan && !plan.__invalid && consumers.has(plan.moduleId)) { slugs.push(d.name); mapped.add(plan.moduleId); }
  }
  // BASE plans count too, as in the analyzer: moving a moduleId to another plan cannot displace a BASE feature
  try {
    const mb = execFileSync("git", ["merge-base", base, "HEAD"], { cwd: project, encoding: "utf8" }).trim();
    const files = execFileSync("git", ["ls-tree", "-r", "--name-only", mb, "--", "specs"], { cwd: project, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).split("\n").filter((p) => /^specs\/[^/]+\/acceptance\/plan\.json$/.test(p));
    for (const f of files) {
      let plan = null;
      try { plan = JSON.parse(execFileSync("git", ["show", `${mb}:${f}`], { cwd: project, encoding: "utf8", maxBuffer: 1024 * 1024 })); } catch { plan = null; }
      if (plan && consumers.has(plan.moduleId) && !slugs.includes(f.split("/")[1])) { slugs.push(f.split("/")[1]); mapped.add(plan.moduleId); }
    }
  } catch { /* no BASE plans */ }
  for (const c of consumers) if (!mapped.has(c)) blocked.push(`affected consumer module ${c} has no acceptance plan`);
  return { slugs: slugs.sort(), blocked, consumers: [...consumers].sort() };
}

export const ANCHOR = "ACCEPTANCE_RAW_DIGEST";
/** One job-log line per runner output, written synchronously when the run ends: digest, status, exit code and tier. */
export const anchorLine = ({ slug, runnerId, outputDigest, status = null, exitCode = null, tier = null, pinned = undefined }) => `${ANCHOR} ${JSON.stringify({ slug, runnerId, digest: outputDigest, status, exitCode, tier, ...(pinned ? { pinned } : {}) })}`;

export async function closureRun({ project, base, outDir, log = (line) => process.stdout.write(`${line}
`) }) {
  const anchors = [];
  const anchor = (x) => { const line = anchorLine(x); anchors.push(line); log(line); };
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: project, encoding: "utf8" }).trim();
  const features = [];
  const impact = impactSelection(project, base);
  // changed features plus affected consumers, each run once
  const baseShaSel = execFileSync("git", ["rev-parse", "--verify", `${base}^{commit}`], { cwd: project, encoding: "utf8" }).trim();
  const changedSel = execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", `${base}...HEAD`], { cwd: project, encoding: "utf8" }).split("\0").filter(Boolean);
  let establishedSel = [];
  try { establishedSel = execFileSync("git", ["ls-tree", "-r", "--name-only", baseShaSel, "--", "specs"], { cwd: project, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).split("\n").map((p) => /^specs\/([^/]+)\/acceptance\/plan\.json$/.exec(p)?.[1]).filter(Boolean); } catch { establishedSel = []; }
  const selected = [...new Set([...changedFeatureSlugs(project, base), ...impact.slugs, ...pinnedSelection(project, baseShaSel, changedSel, establishedSel)])].sort();
  // R-1: a feature whose plan exists at BASE runs the BASE cases from BASE bytes when the BASE contract pins them;
  // the others run the candidate's own cases (the trusted analyzer makes that a human finding, never a PASS)
  const baseSha = execFileSync("git", ["rev-parse", "--verify", `${base}^{commit}`], { cwd: project, encoding: "utf8" }).trim();
  const pinnedBase = pinnedClosureAt(project, baseSha);
  const atBase = (slug) => { try { execFileSync("git", ["cat-file", "-e", `${baseSha}:specs/${slug}/acceptance/plan.json`], { cwd: project, stdio: "ignore" }); return true; } catch { return false; } };
  const pinnedSlugs = pinnedBase.status === "PINNED" ? selected.filter(atBase) : [];
  // a BASE whose pinning is invalid never falls back to the candidate's own cases for an established feature
  const refused = pinnedBase.status === "INVALID" ? selected.filter(atBase) : [];
  for (const slug of refused) features.push({ slug, classification: "REQUIRED", localStatus: "BLOCKED", pinned: true, reasons: pinnedBase.reasons.slice(0, 5) });
  if (pinnedSlugs.length) {
    // the candidate's tree is disposable here: its case root and the pinned runners' configuration become BASE bytes
    const configFiles = (Array.isArray(pinnedBase.contract.runners) ? pinnedBase.contract.runners : []).flatMap((r) => (Array.isArray(r?.configFiles) ? r.configFiles : []));
    // the datasets the BASE plans declare: the run reads the bytes the analyzer validates (BASE, from Git)
    for (const slug of pinnedSlugs) {
      let plan = null;
      try { plan = JSON.parse(execFileSync("git", ["show", `${baseSha}:specs/${slug}/acceptance/plan.json`], { cwd: project, encoding: "utf8", maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] })); } catch { plan = null; }
      for (const d of Array.isArray(plan?.datasets) ? plan.datasets : []) if (typeof d?.path === "string") configFiles.push(d.path);
    }
    // pinned features run first, and each one from a fresh materialization: no earlier run (pinned or the candidate's
    // own cases) can alter the BASE inputs of a later one (Codex review of 35c0a09)
    for (const slug of pinnedSlugs) {
      const mat = materializePinned(project, pinnedBase, baseSha, configFiles);
      if (!mat.ok) { features.push({ slug, classification: "REQUIRED", localStatus: "BLOCKED", pinned: true, reasons: mat.reasons }); continue; }
      const r = await runPinnedFeature({ project, slug, sha: baseSha, closure: pinnedBase, configDiffers: mat.configDiffers, materialized: mat.materialized, rawDir: join(outDir, slug), onRaw: (x) => anchor({ slug, ...x }), run: runRunner });
      features.push({ slug, classification: "REQUIRED", localStatus: r.runners.every((m) => m.status === "RAN" && m.exitCode === 0) ? "RAN" : "NOT_CLEAN", pinned: true });
    }
  }
  for (const slug of selected.filter((x) => !pinnedSlugs.includes(x) && !refused.includes(x))) {
    const st = await runFeatureAcceptance(project, slug, { base, rawDir: join(outDir, slug), onRaw: (x) => anchor({ slug, ...x }) });
    features.push({ slug, classification: st.classification, localStatus: st.status, pinned: false });
  }
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "closure.json"), `${JSON.stringify({ schemaVersion: 1, headSha: head, base, baseSha, pinning: pinnedBase.status, features, impact }, null, 2)}\n`);
  return { headSha: head, features, impact, selected, anchors };
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  const a = process.argv.slice(2);
  const v = (n) => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : undefined; };
  const r = await closureRun({ project: resolve(v("--project") ?? "."), base: v("--base"), outDir: resolve(v("--out") ?? "acceptance-closure") });
  for (const f of r.features) console.log(`${f.slug}: ${f.classification} ${f.localStatus} (local view; the trusted analyzer decides)`);
}
