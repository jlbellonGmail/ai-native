// Pinned copy (R-1) of the v4.1.0 UPGRADE tests of runtime/cli/ai-native-lifecycle.test.mjs, run by acceptance case
// I-16 so their assertions are BASE bytes. Same helpers, same tests, imports pointed at the platform modules.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { main, CLI_VERSION } from "../../../runtime/cli/ai-native.mjs";
import { upgrade } from "../../../runtime/bootstrap/upgrade.mjs";
import { sha256 } from "../../../runtime/bootstrap/cache.mjs";
import { record, workingTreeRelease } from "./working-tree-release.mjs";

const made = [];
after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = (p) => { const d = mkdtempSync(join(tmpdir(), `cli lc-${p}-`)); made.push(d); return d; }; // a space in every path on purpose
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
const gitInit = () => { const d = tmp("repo"); git(d, "init", "-q"); return d; };
const files = (root) => readdirSync(root, { recursive: true }).map(String).filter((p) => !/^\.git([\\/]|$)/.test(p)).sort();
const snap = (root) => Object.fromEntries(files(root).flatMap((p) => { try { return [[p, sha256(readFileSync(join(root, p)))]]; } catch { return []; } }));
const state = (root) => ({ files: snap(root), status: git(root, "status", "--porcelain", "-uall"), index: git(root, "ls-files", "-s") });

const SLUG = "o/ai-native";
const SIGNER = `${SLUG}/.github/workflows/release.yml`;
const API = `https://api.github.com/repos/${SLUG}/releases?per_page=100`;
const URL_OF = (v, name) => `https://github.com/${SLUG}/releases/download/${v}/${name}`;
const reply = (body, status = 200) => ({ ok: status < 300, status, json: async () => body, arrayBuffer: async () => { const b = Buffer.from(body); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); } });
const revocations = join(tmp("rev"), "revocations-1.json");
writeFileSync(revocations, JSON.stringify({ schemaVersion: 1, n: 1, publishedAt: "2026-10-02T00:00:00Z", entries: [] }));

const CLI_SOURCE = readFileSync(new URL("../../../runtime/cli/ai-native.mjs", import.meta.url), "utf8");
const MARKER = `export const CLI_VERSION = "${CLI_VERSION}";`;
/** This tree's CLI version as a regex fragment, so the assertions about it do not have to change with every release. */
const THIS_CLI = CLI_VERSION.replaceAll(".", "\\.");
/** The CLI as another release would publish it: this program declaring `v`. */
const cliAsset = (v) => Buffer.from(CLI_SOURCE.replace(MARKER, `export const CLI_VERSION = "${v}";`));

/** A release of the fake GitHub: the bundle (launcher differs per version, so an upgrade has something to project), the CLI asset, extra assets. */
function release(version, { bootstrap, cli = true, assets = {} } = {}) {
  const commit = createHash("sha1").update(version).digest("hex");
  const rel = workingTreeRelease({
    version, commit, bootstrap,
    mutate: (f) => ({ ...f, "runtime/adapters/launcher.mjs": Buffer.concat([f["runtime/adapters/launcher.mjs"], Buffer.from(`\n// release ${version}\n`)]) }),
  });
  return { version, rel, commit, cli: cli ? cliAsset(version) : null, assets };
}

/** What GitHub serves, whether gh verifies (and for which signer), and a log of everything the command did. */
function world({ releases, network = true, gh = {}, home, spawnHook = null } = {}) {
  const log = { fetched: [], gh: [], engine: [], engineOut: "", probes: 0 };
  const list = releases.map((r) => ({
    tag_name: r.version, draft: false, prerelease: false, immutable: true,
    assets: [
      { name: `ai-native-${r.version}.tar.gz`, digest: r.rel.digest },
      ...(r.cli ? [{ name: "ai-native-cli.mjs", digest: r.badDigest ?? `sha256:${sha256(r.cli)}` }] : []),
      ...Object.keys(r.assets).map((name) => ({ name })),
    ],
  }));
  const fetchImpl = async (url) => {
    log.fetched.push(url);
    if (!network) throw new Error("getaddrinfo ENOTFOUND github.com");
    if (url === API) return reply(list);
    for (const r of releases) {
      if (url === URL_OF(r.version, `ai-native-${r.version}.tar.gz`)) return reply(r.rel.bytes);
      if (r.cli && url === URL_OF(r.version, "ai-native-cli.mjs")) return reply(r.tampered ?? r.cli);
      for (const [name, body] of Object.entries(r.assets)) if (url === URL_OF(r.version, name)) return reply(body);
    }
    return reply("not found", 404);
  };
  const spawn = (cmd, args, opts) => {
    if (cmd === "gh") {
      log.gh.push(args);
      const file = basename(args[2]);
      const signer = args[args.indexOf("--signer-workflow") + 1];
      if (gh.missing) return { error: new Error("spawn gh ENOENT") };
      if (signer !== (gh.signer ?? SIGNER) || gh.failFor === file) return { status: 1, stderr: "verification failed: no matching attestations" };
      return { status: 0 };
    }
    if (cmd === process.execPath && /cli\.mjs$/.test(args[0]) && args[0].includes("bootstrap")) {
      log.engine.push(args);
      const r = spawnSync(cmd, [...args, "--revocations", revocations], { ...opts, stdio: "pipe", encoding: "utf8" });
      log.engineOut = r.stdout + r.stderr;
      return r;
    }
    if (cmd === process.execPath && args[1] === "version") { log.probes += 1; if (spawnHook) return spawnHook(log.probes, cmd, args, opts); }
    return spawnSync(cmd, args, opts);
  };
  const out = [];
  const err = [];
  const run = (argv, { cwd, cache = tmp("cache"), env = {}, rename, self } = {}) => main(argv, { fetchImpl, spawn, cwd, env: { ...process.env, AI_NATIVE_CACHE: cache, AI_NATIVE_HOME: home ?? tmp("home"), GIT_TERMINAL_PROMPT: "0", ...env }, out: (m) => out.push(m), err: (m) => err.push(m), repo: SLUG, ...(rename ? { rename } : {}), ...(self ? { self } : {}) });
  return { log, run, out, err, list };
}
const lockOf = (project) => JSON.parse(readFileSync(join(project, "ai-native.lock.json"), "utf8"));

/** A repository adopted at `r`, with its own cache. */
async function adopted(r, { profile = "python-service", cache = tmp("cache"), project = gitInit() } = {}) {
  const w = world({ releases: [r] });
  assert.equal(await w.run(["init", "--profile", profile], { cwd: project, cache }), 0, w.log.engineOut + w.err.join("\n"));
  return { project, cache };
}

const T410 = release("v4.1.0");

for (const source of ["v4.0.1", "v4.0.2", "v3.4.2", "v3.4.3"]) {
  test(`UPGRADE ${source} -> v4.1.0: owned files preserved, drift kept and reported, failure rolls back, second run idempotent`, async () => {
    const SRC = release(source);
    const { project, cache } = await adopted(SRC);
    // project-owned sentinels and a managed-file edit (keep-local policy)
    writeFileSync(join(project, "OWNED.md"), "project-owned, never touched\n");
    mkdirSync(join(project, "src"), { recursive: true });
    writeFileSync(join(project, "src", "app.py"), "print('owned')\n");
    mkdirSync(join(project, "specs", "001-existing"), { recursive: true });
    writeFileSync(join(project, "specs", "001-existing", "spec.md"), "# existing feature\n");
    git(project, "add", "-A");
    git(project, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-qm", "owned files");
    const bundle = join(tmp("bundle"), "b.tar.gz");
    writeFileSync(bundle, T410.rel.bytes);

    // forced failure after the first write: exact rollback of files, index and status
    const before = state(project);
    const failed = await upgrade({ projectRoot: project, cacheRoot: cache, bundleFile: bundle, attestationRecord: record(T410.rel, SLUG), offline: true, afterWrite: () => { throw new Error("injected failure"); } });
    assert.equal(failed.status, "FAIL");
    assert.match(failed.text, /ROLLED_BACK/);
    assert.deepEqual(state(project), before);
    assert.equal(existsSync(join(project, "acceptance", "legacy-cutoff.json")), false, "the cutoff is rolled back too");
    assert.equal(existsSync(join(project, "acceptance")), false, "and the directory created for it");

    const ok = await upgrade({ projectRoot: project, cacheRoot: cache, bundleFile: bundle, attestationRecord: record(T410.rel, SLUG), offline: true });
    assert.equal(ok.state, "READY", ok.text);
    assert.equal(lockOf(project).platform.version, "v4.1.0");
    assert.equal(readFileSync(join(project, "OWNED.md"), "utf8"), "project-owned, never touched\n");
    assert.equal(readFileSync(join(project, "src", "app.py"), "utf8"), "print('owned')\n");
    // 003 RF-18: the upgrade records the legacy cutoff of the features that exist now
    const cutoff = JSON.parse(readFileSync(join(project, "acceptance", "legacy-cutoff.json"), "utf8"));
    assert.deepEqual(cutoff.slugs, ["001-existing"]);
    assert.equal(cutoff.from, source);
    if (source.startsWith("v3.")) assert.match(ok.warnings.join(), /MAJOR_CROSSING/);
    else assert.doesNotMatch(ok.warnings.join(), /MAJOR_CROSSING/);

    // the same verified bundle again: same managed state, nothing deleted or duplicated
    const after1 = snap(project);
    const again = await upgrade({ projectRoot: project, cacheRoot: cache, bundleFile: bundle, attestationRecord: record(T410.rel, SLUG), offline: true });
    assert.equal(again.state, "UP_TO_DATE", again.text);
    assert.deepEqual(snap(project), after1);
  });
}

test("UPGRADE v4.0.0 -> v4.1.0 is rejected before any file, index or cache write", async () => {
  const SRC = release("v4.0.0");
  const { project, cache } = await adopted(SRC);
  const before = state(project);
  const cacheBefore = snap(cache);
  const bundle = join(tmp("bundle"), "b.tar.gz");
  writeFileSync(bundle, T410.rel.bytes);
  const r = await upgrade({ projectRoot: project, cacheRoot: cache, bundleFile: bundle, attestationRecord: record(T410.rel, SLUG), offline: true });
  assert.equal(r.status, "FAIL");
  assert.match(r.errors.join(), /UPGRADE_MATRIX: v4\.0\.0 -> v4\.1\.0 is not an admitted path/);
  assert.deepEqual(state(project), before);
  assert.deepEqual(snap(cache), cacheBefore);
});
