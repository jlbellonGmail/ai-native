// Observations of the spec 003 RF-22 behavior (audit F-006), for acceptance cases I-17 and I-18. R-1 judge/SUT split:
// this replaces the pinned node:test suite (rf22-rollback.suite.mjs), whose assertions ran in the product's process and
// whose TAP that process could rewrite. Same helpers and the same steps as its tests, through the real bootstrap
// engine, but no assertion: each step's result is copied (plain) where the test asserted on it, and the judge
// (003-acceptance-integration.judge.mjs) asserts on that data.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeTar } from "../../../runtime/bootstrap/tar.mjs";
import { sha256 } from "../../../runtime/bootstrap/cache.mjs";
import { sync, rollback, validateLock, canonical, LOCK_FILE } from "../../../runtime/bootstrap/install.mjs";
import { childMain, digestOf, inSteps, plain as p, record } from "./observation.mjs";

export const COMMIT_A = "a".repeat(40);
export const COMMIT_B = "b".repeat(40);

const tmp = (prefix) => mkdtempSync(join(tmpdir(), `ai-native-boot-${prefix}-`));
const cleanup = (...dirs) => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); };

function platformJson(version, commit, unitEvent = "1") {
  return JSON.stringify({ schemaVersion: 1, version, commit, digest: `sha256:${"0".repeat(64)}`, generatedAt: "2026-10-02T00:00:00Z", components: { "unit-event": { version: unitEvent } }, capabilities: [] });
}
function makeBundle(dir, name, version, commit) {
  const files = { "platform.json": platformJson(version, commit), "runtime/main.mjs": `console.log("ran ${version}");`, "runtime/bootstrap/install.mjs": `// ${version}` };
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
// rollback writes the lock through canonical(), which used to drop the schema fields productDir and governance
function writeFullLock(project, version, commit, digest, extra = {}) {
  const lock = { schemaVersion: 1, platform: { repo: "github:o/ai-native", version, commit, digest, channel: "stable" }, profiles: ["factory"], productDir: "services/api", governance: { allowNone: true }, mcpProfiles: ["github"], packs: [], overrides: {}, ...extra };
  const text = `${JSON.stringify(lock, null, 2)}\n`;
  writeFileSync(join(project, LOCK_FILE), text);
  return { lock, text };
}
const cacheState = (cache) => {
  const dir = join(cache, "state");
  return existsSync(dir) ? Object.fromEntries(readdirSync(dir).sort().map((f) => [f, readFileSync(join(dir, f), "utf8")])) : {};
};

/** "RF-22: rollback after an upgrade keeps productDir, governance and every non-platform lock field" */
export function rollbackKeeps() {
  const e = env();
  try {
    const v1 = makeBundle(e.assets, "1.tar", "v4.0.2", COMMIT_A);
    const v2 = makeBundle(e.assets, "2.tar", "v4.1.0", COMMIT_B);
    writeFullLock(e.project, "v4.0.2", COMMIT_A, v1.digest);
    const firstSync = p(sync({ projectRoot: e.project, cacheRoot: e.cache, fromFile: v1.file }).status);
    const { lock: before } = writeFullLock(e.project, "v4.1.0", COMMIT_B, v2.digest);
    const secondSyncChanged = p(sync({ projectRoot: e.project, cacheRoot: e.cache, fromFile: v2.file }).changed);
    const r = rollback({ projectRoot: e.project, cacheRoot: e.cache });
    const rollbackStatus = p(r.status);
    JSON.stringify(r.errors); // the suite's assertion message, evaluated as it was
    const restored = JSON.parse(readFileSync(join(e.project, LOCK_FILE), "utf8"));
    // the restored lock as it was read, copied before the product's validator gets it (it can keep or change it)
    const after = record(restored);
    const lockErrors = p(validateLock(restored));
    // and as it is after validation, which the suite compared: both must be the expected lock
    const validated = record(restored);
    // the expected lock is the test's own `before` with the v1 platform: the judge builds it from this data
    return { firstSync, secondSyncChanged, rollbackStatus, lockErrors, after, validated, before, v1Digest: p(v1.digest) };
  } finally { e.done(); }
}

/** "RF-22: rollback refuses a lock outside the schema without touching the lock or the cache state" */
export function rollbackRefuses() {
  const runs = [];
  for (const extra of [{ notInSchema: 1 }, { productDir: "../escape" }]) {
    const e = env();
    try {
      const v1 = makeBundle(e.assets, "1.tar", "v4.0.2", COMMIT_A);
      const v2 = makeBundle(e.assets, "2.tar", "v4.1.0", COMMIT_B);
      writeFullLock(e.project, "v4.0.2", COMMIT_A, v1.digest);
      const firstSync = p(sync({ projectRoot: e.project, cacheRoot: e.cache, fromFile: v1.file }).status);
      writeFullLock(e.project, "v4.1.0", COMMIT_B, v2.digest);
      const secondSyncChanged = p(sync({ projectRoot: e.project, cacheRoot: e.cache, fromFile: v2.file }).changed);
      const cacheEntries = Object.keys(cacheState(e.cache)).length;
      const { text } = writeFullLock(e.project, "v4.1.0", COMMIT_B, v2.digest, extra);
      const stateBefore = digestOf(cacheState(e.cache));
      const r = rollback({ projectRoot: e.project, cacheRoot: e.cache });
      const status = p(r.status);
      const firstError = p(r.errors[0]);
      const lockText = readFileSync(join(e.project, LOCK_FILE), "utf8");
      runs.push({ extra, firstSync, secondSyncChanged, cacheEntries, status, firstError, lockWritten: text, lockText, stateBefore, stateAfter: digestOf(cacheState(e.cache)) });
    } finally { e.done(); }
  }
  return runs;
}

/** "RF-22: canonical() of a lock without productDir/governance is byte-identical to the previous serialization" */
export function canonicalBytes() {
  const lock = { schemaVersion: 1, platform: { repo: "github:o/ai-native", version: "v4.1.0", commit: COMMIT_A, digest: `sha256:${"1".repeat(64)}`, channel: "stable" }, profiles: ["factory"], mcpProfiles: [], packs: [], overrides: {} };
  const shuffled = { overrides: {}, packs: [], mcpProfiles: [], profiles: ["factory"], platform: { channel: "stable", digest: lock.platform.digest, commit: COMMIT_A, version: "v4.1.0", repo: "github:o/ai-native" }, schemaVersion: 1 };
  const shuffledText = p(canonical(shuffled));
  const full = { ...lock, productDir: "services/api", governance: { allowNone: false } };
  return { shuffledText, fullKeys: p(Object.keys(JSON.parse(canonical(full)))) };
}

/** "RF-22: canonical() keeps every property contracts/lock.schema.json admits, so a new schema field cannot be dropped silently" */
export function canonicalSchema() {
  const schemaDoc = JSON.parse(readFileSync(fileURLToPath(new URL("../../../contracts/lock.schema.json", import.meta.url)), "utf8"));
  const top = Object.keys(schemaDoc.properties);
  const plat = Object.keys(schemaDoc.properties.platform.properties);
  const lock = Object.fromEntries(top.map((k) => [k, k === "platform" ? Object.fromEntries(plat.map((q) => [q, `x-${q}`])) : `x-${k}`]));
  const out = JSON.parse(canonical(lock));
  const outKeys = p(Object.keys(out));
  return { top, plat, outKeys, outPlatformKeys: p(Object.keys(out.platform)) };
}

/**
 * I-17: the suite's rollback-keeps test and its two canonical() tests, in its order, with an event loop turn between
 * them (inSteps): work the product's validator or rollback leaves pending and that is ready runs before the next step
 * is recorded, as it ran before the suite's next subtest; I-18: its rollback-refuses test.
 */
export const rollbackKeepsAll = async () => {
  const [keeps, bytes, schema] = await inSteps([rollbackKeeps, canonicalBytes, canonicalSchema]);
  return { keeps, bytes, schema };
};
export const rollbackRefusesAll = () => ({ refuses: rollbackRefuses() });

await childMain(import.meta, { rollbackKeepsAll, rollbackRefusesAll });
