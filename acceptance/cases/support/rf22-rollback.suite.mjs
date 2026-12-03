// Pinned copy (R-1) of the spec 003 RF-22 tests of runtime/bootstrap/bootstrap.test.mjs, run by acceptance cases
// I-17 and I-18 so their assertions are BASE bytes. Same helpers, same tests, imports pointed at the platform modules.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeTar } from "../../../runtime/bootstrap/tar.mjs";
import { sha256 } from "../../../runtime/bootstrap/cache.mjs";
import { sync, rollback, validateLock, canonical, LOCK_FILE } from "../../../runtime/bootstrap/install.mjs";

const COMMIT_A = "a".repeat(40);
const COMMIT_B = "b".repeat(40);

function tmp(prefix) {
  return mkdtempSync(join(tmpdir(), `ai-native-boot-${prefix}-`));
}
function cleanup(...dirs) {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}

function platformJson(version, commit, unitEvent = "1") {
  return JSON.stringify({
    schemaVersion: 1,
    version,
    commit,
    digest: `sha256:${"0".repeat(64)}`,
    generatedAt: "2026-10-02T00:00:00Z",
    components: { "unit-event": { version: unitEvent } },
    capabilities: [],
  });
}

function makeBundle(dir, name, version, commit, extra = {}, unitEvent = "1") {
  const files = {
    "platform.json": platformJson(version, commit, unitEvent),
    "runtime/main.mjs": `console.log("ran ${version}");`,
    "runtime/bootstrap/install.mjs": `// ${version}`,
    ...extra,
  };
  const bytes = writeTar(files);
  const file = join(dir, name);
  writeFileSync(file, bytes);
  return { file, bytes, digest: `sha256:${sha256(bytes)}` };
}

function env() {
  const project = tmp("proj");
  const cache = tmp("cache");
  const assets = tmp("assets");
  return { project, cache, assets, done: () => cleanup(project, cache, assets) };
}

// spec 003 RF-22 / AC-7 (audit F-006): rollback writes the lock through canonical(), which used to drop the schema
// fields productDir and governance.
function writeFullLock(project, version, commit, digest, extra = {}) {
  const lock = {
    schemaVersion: 1,
    platform: { repo: "github:o/ai-native", version, commit, digest, channel: "stable" },
    profiles: ["factory"],
    productDir: "services/api",
    governance: { allowNone: true },
    mcpProfiles: ["github"],
    packs: [],
    overrides: {},
    ...extra,
  };
  const text = `${JSON.stringify(lock, null, 2)}\n`;
  writeFileSync(join(project, LOCK_FILE), text);
  return { lock, text };
}
const cacheState = (cache) => {
  const dir = join(cache, "state");
  return existsSync(dir) ? Object.fromEntries(readdirSync(dir).sort().map((f) => [f, readFileSync(join(dir, f), "utf8")])) : {};
};

test("RF-22: rollback after an upgrade keeps productDir, governance and every non-platform lock field", () => {
  const e = env();
  try {
    const v1 = makeBundle(e.assets, "1.tar", "v4.0.2", COMMIT_A);
    const v2 = makeBundle(e.assets, "2.tar", "v4.1.0", COMMIT_B);
    writeFullLock(e.project, "v4.0.2", COMMIT_A, v1.digest);
    assert.equal(sync({ projectRoot: e.project, cacheRoot: e.cache, fromFile: v1.file }).status, "PASS");
    const { lock: before } = writeFullLock(e.project, "v4.1.0", COMMIT_B, v2.digest);
    assert.equal(sync({ projectRoot: e.project, cacheRoot: e.cache, fromFile: v2.file }).changed, true);
    const r = rollback({ projectRoot: e.project, cacheRoot: e.cache });
    assert.equal(r.status, "PASS", JSON.stringify(r.errors));
    const after = JSON.parse(readFileSync(join(e.project, LOCK_FILE), "utf8"));
    assert.deepEqual(validateLock(after), [], "the restored lock is schema-valid");
    assert.deepEqual(after, { ...before, platform: { ...before.platform, version: "v4.0.2", commit: COMMIT_A, digest: v1.digest } },
      "only platform.version, platform.commit and platform.digest change");
    assert.equal(after.productDir, "services/api");
    assert.deepEqual(after.governance, { allowNone: true });
  } finally { e.done(); }
});

test("RF-22: rollback refuses a lock outside the schema without touching the lock or the cache state", () => {
  for (const extra of [{ notInSchema: 1 }, { productDir: "../escape" }]) {
    const e = env();
    try {
      const v1 = makeBundle(e.assets, "1.tar", "v4.0.2", COMMIT_A);
      const v2 = makeBundle(e.assets, "2.tar", "v4.1.0", COMMIT_B);
      writeFullLock(e.project, "v4.0.2", COMMIT_A, v1.digest);
      assert.equal(sync({ projectRoot: e.project, cacheRoot: e.cache, fromFile: v1.file }).status, "PASS", "setup: first sync");
      writeFullLock(e.project, "v4.1.0", COMMIT_B, v2.digest);
      assert.equal(sync({ projectRoot: e.project, cacheRoot: e.cache, fromFile: v2.file }).changed, true, "setup: second sync");
      assert.ok(Object.keys(cacheState(e.cache)).length > 0, "setup: a rollback target exists in the cache state");
      const { text } = writeFullLock(e.project, "v4.1.0", COMMIT_B, v2.digest, extra);
      const state = cacheState(e.cache);
      const r = rollback({ projectRoot: e.project, cacheRoot: e.cache });
      assert.equal(r.status, "FAIL", JSON.stringify(extra));
      assert.match(r.errors[0], /ai-native\.lock\.json/);
      assert.equal(readFileSync(join(e.project, LOCK_FILE), "utf8"), text, "lock bytes unchanged: the offending field is not dropped");
      assert.deepEqual(cacheState(e.cache), state, "cache state unchanged");
    } finally { e.done(); }
  }
});

test("RF-22: canonical() of a lock without productDir/governance is byte-identical to the previous serialization", () => {
  const lock = { schemaVersion: 1, platform: { repo: "github:o/ai-native", version: "v4.1.0", commit: COMMIT_A, digest: `sha256:${"1".repeat(64)}`, channel: "stable" }, profiles: ["factory"], mcpProfiles: [], packs: [], overrides: {} };
  const shuffled = { overrides: {}, packs: [], mcpProfiles: [], profiles: ["factory"], platform: { channel: "stable", digest: lock.platform.digest, commit: COMMIT_A, version: "v4.1.0", repo: "github:o/ai-native" }, schemaVersion: 1 };
  assert.equal(canonical(shuffled), `${JSON.stringify(lock, null, 2)}\n`);
  const full = { ...lock, productDir: "services/api", governance: { allowNone: false } };
  assert.deepEqual(Object.keys(JSON.parse(canonical(full))), ["schemaVersion", "platform", "profiles", "productDir", "governance", "mcpProfiles", "packs", "overrides"], "schema key order");
});

test("RF-22: canonical() keeps every property contracts/lock.schema.json admits, so a new schema field cannot be dropped silently", () => {
  const schemaDoc = JSON.parse(readFileSync(fileURLToPath(new URL("../../../contracts/lock.schema.json", import.meta.url)), "utf8"));
  const top = Object.keys(schemaDoc.properties);
  const plat = Object.keys(schemaDoc.properties.platform.properties);
  const lock = Object.fromEntries(top.map((k) => [k, k === "platform" ? Object.fromEntries(plat.map((p) => [p, `x-${p}`])) : `x-${k}`]));
  const out = JSON.parse(canonical(lock));
  assert.deepEqual(Object.keys(out), top, "every top-level schema property, in schema order");
  assert.deepEqual(Object.keys(out.platform), plat, "every platform schema property, in schema order");
});
