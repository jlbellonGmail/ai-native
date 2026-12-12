// Governed runner (spec 002 RF-8, RF-9, RF-10, RF-14, RF-15, RF-16, RF-33).
// Executes ONLY a validation-contract runner entry: fixed executable identity,
// argv vector, cwd root; spawn WITHOUT shell. `restricted` is an injection
// defense and is reported as NOT isolated. Higher tiers are verified before
// the command starts; an unavailable tier is BLOCKED, never downgraded.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";
import { TIER_RANK, checkArgv, checkExecutable, namesGitDir } from "./contract.mjs";
import { normalizeRepoPath } from "./manifest.mjs";

export const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const blocked = (reason, extra = {}) => ({ status: "BLOCKED", reasons: [reason], executed: false, ...extra });
const inside = (root, p) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

/**
 * The declared `readPaths` of a runner, resolved on the host. Each entry must exist, and both its lexical path and
 * its real path (every symlink followed) must stay inside the repository, differ from its root and stay outside the
 * git directory. A lexical check alone let a symlinked entry mount host data into the container (`docker -v` follows
 * the link) while the run reported `isolated: true` (review 01a26c56, HIGH). Returns { reads: [{ lexical, real }] } or
 * { error }. Scope: the declared entries. A symlink nested inside a declared directory resolves inside the container's
 * own filesystem, not the host's; for the node-permission tier, where Node follows nested links (a documented limit of
 * its permission model), see nestedLinkProblem.
 */
export function declaredReads(realRoot, readPaths = []) {
  const reads = [];
  for (const p of readPaths) {
    const lexical = resolve(realRoot, p);
    if (!inside(realRoot, lexical) || lexical === realRoot || lexical.split(sep).includes(".git")) return { error: "readPaths must be declared inputs, never the repository root or the git directory" };
    let real;
    try { real = realpathSync(lexical); } catch { return { error: `readPaths entry ${JSON.stringify(String(p)).slice(0, 80)} does not exist` }; }
    if (!inside(realRoot, real) || real === realRoot || namesGitDir(relative(realRoot, real))) {
      return { error: `readPaths entry ${JSON.stringify(String(p)).slice(0, 80)} resolves (symlink) outside the repository, to its root or into the git directory` };
    }
    if (!reads.some((r) => r.lexical === lexical)) reads.push({ lexical, real });
  }
  return { reads };
}
/**
 * Node's permission model follows a symlink or junction nested inside a granted directory, even to a target outside
 * the grant (documented Node limit; review 01a26c56 follow-up 01a26c7e, HIGH). Before a directory is granted, every
 * link under it is resolved: one whose real path leaves the repository, reaches its root or enters the git directory
 * is a problem. Bounded walk: a tree larger than the bound is refused rather than granted unchecked.
 */
export function nestedLinkProblem(realRoot, dir, bound = 20000) {
  const stack = [dir];
  let seen = 0;
  while (stack.length) {
    const d = stack.pop();
    let names;
    try { names = readdirSync(d); } catch { return `${relative(realRoot, d) || "."} cannot be listed`; }
    for (const n of names) {
      if (++seen > bound) return `more than ${bound} entries under ${relative(realRoot, dir) || "."}: too large to grant`;
      const abs = join(d, n);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) {
        let real;
        try { real = realpathSync(abs); } catch { return `link ${relative(realRoot, abs)} does not resolve`; }
        if (!inside(realRoot, real) || real === realRoot || namesGitDir(relative(realRoot, real))) return `link ${relative(realRoot, abs)} resolves outside the repository, to its root or into the git directory`;
      } else if (st.isDirectory()) stack.push(abs);
    }
  }
  return null;
}
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

/** Fixed executable identity -> absolute path. Bare names are never taken from the caller's environment variables. */
export function resolveExecutable(executable, root) {
  if (executable === "node") return process.execPath;
  if (executable.includes("/")) {
    const abs = resolve(root, executable);
    const real = existsSync(abs) ? realpathSync(abs) : null;
    return real && inside(realpathSync(root), real) ? real : null;
  }
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of (process.env.PATH ?? process.env.Path ?? "").split(delimiter)) {
    for (const ext of exts) {
      const cand = join(dir, executable + ext);
      try { if (statSync(cand).isFile()) return cand; } catch { /* next */ }
    }
  }
  return null;
}

/** Host capability probe for a tier. Detected, never assumed. */
export function probeTier(tier, { spawnSyncImpl = spawnSync } = {}) {
  if (tier === "restricted") return { available: true };
  if (tier === "node-permission") {
    const r = spawnSyncImpl(process.execPath, ["--permission", "-p", "typeof process.permission"], { encoding: "utf8", timeout: 15000, windowsHide: true });
    return r.status === 0 && String(r.stdout).trim() === "object" ? { available: true } : { available: false, reason: "Node permission model is not supported by this runtime" };
  }
  if (tier === "container") {
    const r = spawnSyncImpl("docker", ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8", timeout: 20000, windowsHide: true });
    return r.status === 0 && String(r.stdout).trim() ? { available: true } : { available: false, reason: "no container runtime is available" };
  }
  return { available: false, reason: `unknown isolation tier ${tier}` };
}

/** A case may run only at or above its declared minimum tier (RF-33). */
export const tierSatisfies = (actual, minimum) => TIER_RANK[actual] >= TIER_RANK[minimum];

/**
 * POSIX process-group target for a spawned child, or null. kill(2) with pid -1 signals every process the caller may
 * signal and pid 0 its own group: only a real child pid (> 1) may ever be turned into a negative group target.
 */
export function groupKillTarget(pid) {
  return Number.isInteger(pid) && pid > 1 ? -pid : null;
}

/** Kill the whole process tree (shell-free children may still spawn their own). */
function killTree(child) {
  try {
    if (process.platform === "win32") {
      if (Number.isInteger(child.pid) && child.pid > 0) spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 15000 });
    } else {
      const target = groupKillTarget(child.pid);
      try { if (target === null) throw new Error("no process group"); process.kill(target, "SIGKILL"); } catch { child.kill("SIGKILL"); }
    }
  } catch { /* already gone */ }
}

/**
 * @param {object} o
 * @param {string} o.root       repository root (never contains the runner's output)
 * @param {object} o.runner     validated contract runner entry
 * @param {string} o.outDir     runner-owned output directory
 * @param {object} [o.request]  caller-supplied deviations; any is BLOCKED (RF-10)
 * @param {string} [o.minTier]  case minimum isolation tier
 * @param {object} [o.hostEnv]  env source (default process.env); only allowlisted names are copied
 */
export async function runRunner({ root, runner, outDir, request = {}, minTier = "restricted", hostEnv = process.env, probe = probeTier, spawnImpl = spawn, pin = null }) {
  // RF-10: nothing the contract does not declare may be requested; no fallback command exists
  for (const k of Object.keys(request)) {
    if (JSON.stringify(request[k]) !== JSON.stringify(runner[k])) return blocked(`request for undeclared ${k} refused`);
  }
  const ee = checkExecutable(runner.executable, { isolation: runner.isolation });
  if (ee) return blocked(ee);
  const ae = checkArgv(runner.executable, runner.argv);
  if (ae.length) return blocked(ae[0]);
  if (!tierSatisfies(runner.isolation, minTier)) return blocked(`runner tier ${runner.isolation} is below the case minimum ${minTier}`);
  const tier = probe(runner.isolation);
  if (!tier.available) return blocked(`${tier.reason}: tier ${runner.isolation} is BLOCKED, no fallback to a weaker tier`);

  const realRoot = realpathSync(root);
  const cwdRel = runner.cwd === "." ? "." : normalizeRepoPath(runner.cwd);
  if (cwdRel === null) return blocked("cwd escapes the repository");
  if (namesGitDir(cwdRel)) return blocked("cwd names the git directory");
  const cwd = resolve(realRoot, cwdRel);
  if (!existsSync(cwd) || !inside(realRoot, realpathSync(cwd))) return blocked("cwd is missing or escapes the repository (symlink)");
  if (namesGitDir(relative(realRoot, realpathSync(cwd)))) return blocked("cwd resolves (symlink) into the git directory");
  // a container runner's bare executable lives in the digest-pinned image; on the host only fixed identities resolve
  const inImage = runner.isolation === "container" && !runner.executable.includes("/");
  const exe = inImage ? null : resolveExecutable(runner.executable, realRoot);
  if (!inImage && !exe) return blocked(`executable '${runner.executable}' cannot be resolved inside the declared identity`);
  const exeDigest = inImage ? sha256(String(runner.image)) : sha256(readFileSync(exe));
  // every non-flag argv token is a potential path relative to cwd (a bare `HEAD` included, re-review N3): it must stay
  // inside the repository and outside the git directory, also after symlink resolution
  for (const a of runner.argv.filter((x) => !x.startsWith("-"))) {
    const p = resolve(cwd, a);
    if (/[./\\]/.test(a) && (!inside(realRoot, p) || namesGitDir(relative(realRoot, p)))) return blocked("an argv path escapes the repository or names the git directory");
    if (existsSync(p) && (!inside(realRoot, realpathSync(p)) || namesGitDir(relative(realRoot, realpathSync(p))))) return blocked("an argv path resolves (symlink) outside the repository or into the git directory");
  }
  mkdirSync(outDir, { recursive: true });
  const realOut = realpathSync(outDir);
  if (inside(realRoot, realOut) && existsSync(join(realRoot, ".git"))) { /* output inside the worktree is allowed but never read as evidence */ }

  // minimal environment: allowlisted names only, values never recorded
  const env = {};
  for (const name of runner.env) if (hostEnv[name] !== undefined) env[name] = hostEnv[name];
  env.ACCEPTANCE_OUT_DIR = realOut;
  // R-1: a BASE-pinned run preloads the platform case loader into every node process it starts (NODE_OPTIONS is
  // inherited by children); the producer's values replace anything the allowlist copied
  if (pin) {
    if (runner.executable !== "node" || runner.isolation === "container") return blocked("BASE pinning supports node runners at the restricted or node-permission tier only");
    env.NODE_OPTIONS = `--import=${pin.loaderUrl}`;
    env.AI_NATIVE_PIN_CONFIG = pin.config;
  }

  let command = exe;
  // `{resultFile}`: the one platform token, the runner-owned structured result file (never inside the repository)
  const RESULT_TOKEN = "{resultFile}";
  const hostResult = runner.resultFile ? join(realOut, runner.resultFile) : null;
  let args = runner.argv.map((x) => (hostResult ? x.replaceAll(RESULT_TOKEN, hostResult) : x));
  const controls = { shell: false, argvFixed: true, envNames: Object.keys(env).sort(), osBaselineEnvAddedByHost: process.platform === "win32", timeoutMs: runner.timeoutMs, outputBoundBytes: MAX_OUTPUT_BYTES };
  let isolated = false;
  if (runner.isolation === "node-permission") {
    if (runner.executable !== "node") return blocked("node-permission tier applies to node runners only");
    const declared = declaredReads(realRoot, runner.readPaths ?? []);
    if (declared.error) return blocked(declared.error);
    // the grant names the real path (what the process reads through any link) and the verified declared path, so a
    // case that opens an in-repository alias keeps working (01a26c7e, LOW)
    const reads = [...new Set(declared.reads.flatMap((r) => [r.real, r.lexical]))];
    // the script itself must be readable: first non-flag argv token. Its real path must stay inside the repository, off
    // its root and outside the git directory: a directory entry point such as "." would otherwise grant the whole
    // checkout, .git included (01a26c7e, HIGH)
    const script = runner.argv.find((a) => !a.startsWith("-"));
    if (script) {
      let real;
      try { real = realpathSync(resolve(cwd, script)); } catch { return blocked("the runner script does not exist"); }
      if (!inside(realRoot, real) || real === realRoot || namesGitDir(relative(realRoot, real))) return blocked("the runner script resolves to the repository root, outside it or into the git directory");
      reads.push(real);
    }
    for (const r of reads) {
      if (!statSync(r).isDirectory()) continue;
      const problem = nestedLinkProblem(realRoot, r);
      if (problem) return blocked(`readPaths: ${problem}`);
    }
    if (pin) reads.push(pin.loaderPath, pin.config);
    const flags = ["--permission", ...reads.map((p) => `--allow-fs-read=${p}`), `--allow-fs-write=${realOut}`, `--allow-fs-read=${realOut}`];
    args = [...flags, ...args];
    isolated = true;
    Object.assign(controls, { filesystemRead: reads.sort(), filesystemWrite: [realOut], childProcess: false, gitDirExposed: false, network: "not-restricted-by-node-permission" });
  } else if (runner.isolation === "container") {
    const declared = declaredReads(realRoot, runner.readPaths ?? []);
    if (declared.error) return blocked(declared.error);
    // the mount source is the verified real path; the target keeps the declared path the cases read
    const mounts = declared.reads.map((r) => ({ source: r.real, target: `/work/${r.lexical.slice(realRoot.length + 1).split(sep).join("/")}` }));
    const reads = mounts.map((m) => m.source);
    command = "docker";
    const net = "none"; // loopback service networks are refused by the contract validator; never host networking
    args = ["run", "--rm", "--network", net, "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      ...mounts.flatMap((m) => ["-v", `${m.source}:${m.target}:ro`]),
      "-v", `${realOut}:/out`, "-w", "/work", ...Object.keys(env).flatMap((n) => ["-e", n]),
      runner.image, runner.executable, ...runner.argv.map((x) => (runner.resultFile ? x.replaceAll(RESULT_TOKEN, `/out/${runner.resultFile}`) : x))];
    isolated = true;
    Object.assign(controls, { network: "none", filesystemRead: reads.sort(), filesystemWrite: [realOut], gitDirExposed: false, image: runner.image });
  }

  const started = Date.now();
  return await new Promise((resolveRun) => {
    let out = "";
    let err = "";
    let bytes = 0;
    let timedOut = false;
    let overflow = false;
    const child = spawnImpl(command, args, { cwd, env, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    const take = (which) => (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) { overflow = true; killTree(child); return; }
      if (which === "out") out += chunk; else err += chunk;
    };
    child.stdout.on("data", take("out"));
    child.stderr.on("data", take("err"));
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, runner.timeoutMs);
    const done = (code, error) => {
      clearTimeout(timer);
      // descendants left behind by a finished runner must not outlive it (POSIX process group; on Windows an orphan
      // whose parent already exited is not reachable by taskkill /T: residual risk, local ledger is circuit evidence only)
      const group = process.platform !== "win32" ? groupKillTarget(child.pid) : null;
      if (group !== null) { try { process.kill(group, "SIGKILL"); } catch { /* group gone */ } }
      const base = { executed: true, exitCode: code, stdout: out, stderr: err, durationMs: Date.now() - started, controls, isolated, tier: runner.isolation, executableDigest: exeDigest, envNames: controls.envNames, outDir: realOut };
      if (error) return resolveRun({ ...base, status: "BLOCKED", reasons: [`runner could not start: ${String(error.code ?? error.message).slice(0, 80)}`] });
      if (timedOut) return resolveRun({ ...base, status: "BLOCKED", reasons: [`runner exceeded its ${runner.timeoutMs}ms timeout and was killed`] });
      if (overflow) return resolveRun({ ...base, status: "BLOCKED", reasons: ["runner output exceeded the capture bound and was killed"] });
      if (hostResult) {
        // the structured result is the declared file; the process's own stdout stays a log
        const structured = readResult(hostResult);
        if (structured === null) return resolveRun({ ...base, status: "BLOCKED", reasons: ["runner wrote no readable structured result file (or it exceeded the capture bound)"] });
        return resolveRun({ ...base, stdout: structured, log: out, status: "RAN", reasons: [] });
      }
      resolveRun({ ...base, status: "RAN", reasons: [] });
    };
    child.on("error", (e) => done(null, e));
    child.on("close", (code) => done(code, null));
  });
}

/** One descriptor, regular file, bounded, never through a symlink. */
function readResult(file) {
  let fd;
  try { fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); } catch { return null; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_OUTPUT_BYTES) return null;
    return readFileSync(fd, "utf8");
  } catch { return null; } finally { closeSync(fd); }
}

/** Evidence labels only the controls the tier really enforced (RF-15). */
export const describeIsolation = (r) => ({ tier: r.tier, isolated: Boolean(r.isolated), label: r.isolated ? "isolated" : "restricted (not isolated)", controls: r.controls });
