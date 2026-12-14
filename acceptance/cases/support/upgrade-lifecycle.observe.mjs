// Observations of the spec 003 upgrade lifecycle (AC-5: preservation, rollback, idempotence), for acceptance case I-16.
// R-1 judge/SUT split: this replaces the pinned node:test suite (upgrade-lifecycle.suite.mjs), whose assertions ran in
// the product's process and whose TAP that process could rewrite. Same fake GitHub, same steps as its per-source tests,
// through the real CLI and upgrade engine, but no assertion: each result is copied (plain) where the test asserted on
// it; a file-tree, index or cache snapshot the test compared with deepEqual is recorded as a digest (digestOf) taken at
// the same point. The judge (003-acceptance-integration.judge.mjs) asserts on that data.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { main, CLI_VERSION } from "../../../runtime/cli/ai-native.mjs";
import { upgrade } from "../../../runtime/bootstrap/upgrade.mjs";
import { sha256 } from "../../../runtime/bootstrap/cache.mjs";
import { record, workingTreeRelease } from "./working-tree-release.mjs";
import { childMain, digestOf, hashOf, plain as p } from "./observation.mjs";

export const SOURCES = Object.freeze(["v4.0.1", "v4.0.2", "v3.4.2", "v3.4.3"]);

const SLUG = "o/ai-native";
const SIGNER = `${SLUG}/.github/workflows/release.yml`;
const API = `https://api.github.com/repos/${SLUG}/releases?per_page=100`;
const URL_OF = (v, name) => `https://github.com/${SLUG}/releases/download/${v}/${name}`;
const reply = (body, status = 200) => ({ ok: status < 300, status, json: async () => body, arrayBuffer: async () => { const b = Buffer.from(body); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); } });
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
const files = (root) => readdirSync(root, { recursive: true }).map(String).filter((q) => !/^\.git([\\/]|$)/.test(q)).sort();
// each file measured with node:crypto: the product's sha256 is an input of the fake GitHub only, never of a snapshot
// and, as the suite did, with the product's sha256 too (a file it cannot hash is left out of that map, as it was):
// both maps must match where the suite compared snapshots
const snap = (root) => {
  const trusted = {};
  const product = {};
  for (const q of files(root)) {
    let bytes;
    try { bytes = readFileSync(join(root, q)); } catch { continue; }
    trusted[q] = hashOf(bytes);
    try { product[q] = sha256(bytes); } catch { /* left out, as the suite's try did */ }
  }
  return { trusted, product };
};
const state = (root) => ({ files: snap(root), status: git(root, "status", "--porcelain", "-uall"), index: git(root, "ls-files", "-s") });
const lockOf = (project) => JSON.parse(readFileSync(join(project, "ai-native.lock.json"), "utf8"));

/** Temporary directories of one observation (a space in every path on purpose), removed when it ends. */
function scratch() {
  const made = [];
  const tmp = (q) => { const d = mkdtempSync(join(tmpdir(), `cli lc-${q}-`)); made.push(d); return d; };
  return { tmp, done: () => made.forEach((d) => rmSync(d, { recursive: true, force: true })) };
}

const CLI_SOURCE = readFileSync(new URL("../../../runtime/cli/ai-native.mjs", import.meta.url), "utf8");
const MARKER = `export const CLI_VERSION = "${CLI_VERSION}";`;
/** The CLI as another release would publish it: this program declaring `v`. */
const cliAsset = (v) => Buffer.from(CLI_SOURCE.replace(MARKER, `export const CLI_VERSION = "${v}";`));

/** A release of the fake GitHub: the bundle (launcher differs per version, so an upgrade has something to project) and the CLI asset. */
function release(version) {
  const commit = createHash("sha1").update(version).digest("hex");
  const rel = workingTreeRelease({
    version, commit,
    mutate: (f) => ({ ...f, "runtime/adapters/launcher.mjs": Buffer.concat([f["runtime/adapters/launcher.mjs"], Buffer.from(`\n// release ${version}\n`)]) }),
  });
  return { version, rel, commit, cli: cliAsset(version), assets: {} };
}

/** What GitHub serves and whether gh verifies, as in the suite; only what `init` needs. */
function world(s, { releases, revocations }) {
  const log = { engineOut: "" };
  // the suite's CLI diagnostics, collected as it did (push returns the new length)
  const out = [];
  const err = [];
  const list = releases.map((r) => ({
    tag_name: r.version, draft: false, prerelease: false, immutable: true,
    assets: [{ name: `ai-native-${r.version}.tar.gz`, digest: r.rel.digest }, { name: "ai-native-cli.mjs", digest: `sha256:${sha256(r.cli)}` }],
  }));
  const fetchImpl = async (url) => {
    if (url === API) return reply(list);
    for (const r of releases) {
      if (url === URL_OF(r.version, `ai-native-${r.version}.tar.gz`)) return reply(r.rel.bytes);
      if (url === URL_OF(r.version, "ai-native-cli.mjs")) return reply(r.cli);
    }
    return reply("not found", 404);
  };
  const spawn = (cmd, args, opts) => {
    if (cmd === "gh") {
      basename(args[2]); // the suite's mock read the asset argument first: a call without it throws, as it did
      const signer = args[args.indexOf("--signer-workflow") + 1];
      if (signer !== SIGNER) return { status: 1, stderr: "verification failed: no matching attestations" };
      return { status: 0 };
    }
    if (cmd === process.execPath && /cli\.mjs$/.test(args[0]) && args[0].includes("bootstrap")) {
      const r = spawnSync(cmd, [...args, "--revocations", revocations], { ...opts, stdio: "pipe", encoding: "utf8" });
      log.engineOut = r.stdout + r.stderr;
      return r;
    }
    return spawnSync(cmd, args, opts);
  };
  const run = (argv, { cwd, cache }) => main(argv, { fetchImpl, spawn, cwd, env: { ...process.env, AI_NATIVE_CACHE: cache, AI_NATIVE_HOME: s.tmp("home"), GIT_TERMINAL_PROMPT: "0" }, out: (m) => out.push(m), err: (m) => err.push(m), repo: SLUG });
  return { log, run, err };
}

/** A repository adopted at `r`, with its own cache: `init` through the real CLI. */
async function adopted(s, r, revocations) {
  const cache = s.tmp("cache");
  const project = s.tmp("repo");
  git(project, "init", "-q");
  const w = world(s, { releases: [r], revocations });
  const initExit = p(await w.run(["init", "--profile", "python-service"], { cwd: project, cache }));
  void (w.log.engineOut + w.err.join("\n")); // the suite's assertion message, evaluated as it was
  return { project, cache, initExit };
}

function revocationsFile(s) {
  const file = join(s.tmp("rev"), "revocations-1.json");
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, n: 1, publishedAt: "2026-10-02T00:00:00Z", entries: [] }));
  return file;
}

/** "UPGRADE <source> -> v4.1.0: owned files preserved, drift kept and reported, failure rolls back, second run idempotent" */
export async function upgradeFrom(source, target = release("v4.1.0"), revocations = null) {
  const s = scratch();
  try {
    const { project, cache, initExit } = await adopted(s, release(source), revocations ?? revocationsFile(s));
    // project-owned sentinels and a managed-file edit (keep-local policy)
    writeFileSync(join(project, "OWNED.md"), "project-owned, never touched\n");
    mkdirSync(join(project, "src"), { recursive: true });
    writeFileSync(join(project, "src", "app.py"), "print('owned')\n");
    mkdirSync(join(project, "specs", "001-existing"), { recursive: true });
    writeFileSync(join(project, "specs", "001-existing", "spec.md"), "# existing feature\n");
    git(project, "add", "-A");
    git(project, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-qm", "owned files");
    const bundle = join(s.tmp("bundle"), "b.tar.gz");
    writeFileSync(bundle, target.rel.bytes);

    // forced failure after the first write: exact rollback of files, index and status
    const before = digestOf(state(project));
    const failed = await upgrade({ projectRoot: project, cacheRoot: cache, bundleFile: bundle, attestationRecord: record(target.rel, SLUG), offline: true, afterWrite: () => { throw new Error("injected failure"); } });
    const failedStatus = p(failed.status);
    const failedText = p(failed.text);
    const afterFailure = digestOf(state(project));
    const cutoffAfterFailure = existsSync(join(project, "acceptance", "legacy-cutoff.json"));
    const acceptanceDirAfterFailure = existsSync(join(project, "acceptance"));

    const ok = await upgrade({ projectRoot: project, cacheRoot: cache, bundleFile: bundle, attestationRecord: record(target.rel, SLUG), offline: true });
    const okState = p(ok.state);
    void ok.text; // the suite's assertion message, read as it was
    const lockVersion = p(lockOf(project).platform.version);
    const owned = readFileSync(join(project, "OWNED.md"), "utf8");
    const app = readFileSync(join(project, "src", "app.py"), "utf8");
    // 003 RF-18: the upgrade records the legacy cutoff of the features that exist now
    const cutoff = JSON.parse(readFileSync(join(project, "acceptance", "legacy-cutoff.json"), "utf8"));
    const cutoffSlugs = p(cutoff.slugs);
    const cutoffFrom = p(cutoff.from);
    const warnings = p(ok.warnings.join());

    // the same verified bundle again: same managed state, nothing deleted or duplicated
    const after1 = digestOf(snap(project));
    const again = await upgrade({ projectRoot: project, cacheRoot: cache, bundleFile: bundle, attestationRecord: record(target.rel, SLUG), offline: true });
    const againState = p(again.state);
    void again.text; // the suite's assertion message, read as it was
    return { initExit, before, failedStatus, failedText, afterFailure, cutoffAfterFailure, acceptanceDirAfterFailure, okState, lockVersion, owned, app, cutoffSlugs, cutoffFrom, warnings, after1, againState, afterAgain: digestOf(snap(project)) };
  } finally { s.done(); }
}

/** "UPGRADE v4.0.0 -> v4.1.0 is rejected before any file, index or cache write" */
export async function upgradeRejected(target = release("v4.1.0"), revocations = null) {
  const s = scratch();
  try {
    const { project, cache, initExit } = await adopted(s, release("v4.0.0"), revocations ?? revocationsFile(s));
    const before = digestOf(state(project));
    const cacheBefore = digestOf(snap(cache));
    const bundle = join(s.tmp("bundle"), "b.tar.gz");
    writeFileSync(bundle, target.rel.bytes);
    const r = await upgrade({ projectRoot: project, cacheRoot: cache, bundleFile: bundle, attestationRecord: record(target.rel, SLUG), offline: true });
    const status = p(r.status);
    const errors = p(r.errors.join());
    return { initExit, status, errors, before, after: digestOf(state(project)), cacheBefore, cacheAfter: digestOf(snap(cache)) };
  } finally { s.done(); }
}

/**
 * I-16: every admitted source, then the rejected one, in the suite's order, with one target release and one
 * revocations file for all, as the suite shared them (a run that damages the file affects the next ones, as it did).
 */
export async function upgradeLifecycle() {
  const target = release("v4.1.0");
  const shared = scratch();
  try {
    const revocations = revocationsFile(shared);
    const sources = {};
    for (const source of SOURCES) sources[source] = await upgradeFrom(source, target, revocations);
    return { sources, rejected: await upgradeRejected(target, revocations) };
  } finally { shared.done(); }
}

await childMain(import.meta, { upgradeLifecycle });
