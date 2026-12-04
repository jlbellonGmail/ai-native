// Pinned copy (R-1) of evaluation/fixtures/working-tree-release.mjs for the acceptance cases.
// Test helper: a release bundle built from the WORKING TREE (what `build.mjs` builds from a commit), so tests exercise code that is not
// committed yet. Same shipped-path rules as the real build (runtime/release/bundle.mjs), a fabricated platform.json.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { INCLUDE_PREFIXES, isShipped } from "../../../runtime/release/bundle.mjs";
import { writeTar } from "../../../runtime/bootstrap/tar.mjs";
import { sha256 } from "../../../runtime/bootstrap/cache.mjs";

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** `bootstrap`: undefined = this tree's contract, null = a release that predates it (no field), an object = that contract. */
const bootstrapOf = (b) => {
  if (b !== undefined) return b;
  const { protocol, minCliVersion, requiredCapabilities } = JSON.parse(readFileSync(join(REPO_ROOT, "contracts", "bootstrap-protocol.json"), "utf8"));
  return { protocol, minCliVersion, requiredCapabilities };
};

export function workingTreeRelease({ version = "v9.9.9", commit = "c".repeat(40), bootstrap = undefined, mutate = (files) => files } = {}) {
  // R-1: the shipped prefixes are walked in JS (attributed reads of declared SUT artifacts), not listed by an external
  // git process in the candidate's checkout; ignored tooling directories are skipped as git would
  const IGNORED = new Set(["node_modules", ".pnpm-store", ".next", "dist", "build", "coverage", ".cache", "logs"]);
  const entries = {};
  const walk = (rel) => {
    for (const d of readdirSync(join(REPO_ROOT, rel), { withFileTypes: true })) {
      const r = `${rel}${d.name}`;
      if (d.isDirectory()) { if (!IGNORED.has(d.name)) walk(`${r}/`); } else if (d.isFile() && isShipped(r) && !/\.log$|(^|\/)(\.DS_Store|Thumbs\.db)$/.test(r)) entries[r] = readFileSync(join(REPO_ROOT, r));
    }
  };
  for (const prefix of INCLUDE_PREFIXES) { try { walk(prefix); } catch (error) { if (error?.code !== "ENOENT") throw error; } }
  entries["platform.json"] = `${JSON.stringify({ schemaVersion: 1, version, commit, digest: `sha256:${"0".repeat(64)}`, generatedAt: "2026-10-13T00:00:00Z", components: { "unit-event": { version: "1" } }, capabilities: [], ...(bootstrapOf(bootstrap) ? { bootstrap: bootstrapOf(bootstrap) } : {}) }, null, 2)}\n`;
  const bytes = gzipSync(writeTar(mutate(entries)));
  return { bytes, digest: `sha256:${sha256(bytes)}`, version, commit };
}

export const record = (rel, repo = "o/ai-native") => ({ digest: rel.digest, repo, version: rel.version, verifiedBy: "gh attestation verify", verifiedAt: "2026-10-13T00:00:00.000Z" });
