import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runRunner, probeTier, tierSatisfies, describeIsolation, resolveExecutable, groupKillTarget, grantTreeProblem, aliasSyntax } from "./runner.mjs";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ai-run-"));
  mkdirSync(join(root, ".git"));
  writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/x\n");
  mkdirSync(join(root, "t"));
  writeFileSync(join(root, "t/ok.mjs"), 'console.log("TAP version 13\\nok 1 - c1\\n1..1");');
  writeFileSync(join(root, "t/sleep.mjs"), "setInterval(()=>{},1000);");
  writeFileSync(join(root, "t/big.mjs"), 'const s="x".repeat(1<<20);for(let i=0;i<8;i++)process.stdout.write(s);setInterval(()=>{},1000);');
  writeFileSync(join(root, "t/env.mjs"), "console.log(JSON.stringify(Object.keys(process.env).sort()));");
  writeFileSync(join(root, "t/git.mjs"), `import {readFileSync} from "node:fs";
let r="readable";try{readFileSync(process.cwd()+"/.git/HEAD");}catch(e){r=e.code;}console.log(r);`);
  writeFileSync(join(root, "t/child.mjs"), `import {spawnSync} from "node:child_process";
let r="spawned";try{spawnSync(process.execPath,["-p","1"]);}catch(e){r=e.code;}console.log(r);`);
  return root;
}
const runner = (over = {}) => ({ id: "r", executable: "node", argv: ["t/ok.mjs"], cwd: ".", format: "tap13", timeoutMs: 20000, isolation: "restricted", env: ["SystemRoot"], ...over });
const out = (root) => join(root, "..", `out-${Math.random().toString(36).slice(2)}`);

test("restricted: runs shell-free, labelled NOT isolated, minimal env", async () => {
  const root = fixture();
  try {
    const r = await runRunner({ root, runner: runner({ argv: ["t/env.mjs"] }), outDir: out(root), hostEnv: { SystemRoot: process.env.SystemRoot ?? "", SECRET_TOKEN: "s3cr3t", PATH: "/x" } });
    assert.equal(r.status, "RAN");
    const keys = JSON.parse(r.stdout.trim());
    assert.ok(!keys.includes("SECRET_TOKEN"), "non-allowlisted secret never reaches the process");
    assert.ok(!keys.includes("SECRET_TOKEN") && (process.platform === "win32" || !keys.includes("PATH")), "only allowlisted names reach the process (Windows adds OS baseline names)");
    assert.ok(keys.includes("ACCEPTANCE_OUT_DIR"));
    assert.equal(describeIsolation(r).isolated, false);
    assert.match(describeIsolation(r).label, /not isolated/);
    assert.equal(r.controls.shell, false);
    assert.ok(!JSON.stringify(r.controls).includes("s3cr3t"));
    const ok = await runRunner({ root, runner: runner(), outDir: out(root) });
    assert.match(ok.stdout, /ok 1 - c1/);
    assert.match(ok.executableDigest, /^[0-9a-f]{64}$/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("undeclared requests are BLOCKED without fallback (RF-10)", async () => {
  const root = fixture();
  try {
    for (const request of [{ argv: ["t/ok.mjs", "--extra"] }, { executable: "bash" }, { env: ["PATH", "HOME"] }, { cwd: ".." }]) {
      const r = await runRunner({ root, runner: runner(), outDir: out(root), request });
      assert.equal(r.status, "BLOCKED");
      assert.equal(r.executed, false);
    }
    assert.equal((await runRunner({ root, runner: runner({ executable: "sh", argv: ["-c", "true"] }), outDir: out(root) })).status, "BLOCKED");
    assert.equal((await runRunner({ root, runner: runner({ argv: ["-e", "0"] }), outDir: out(root) })).status, "BLOCKED");
    assert.equal((await runRunner({ root, runner: runner({ cwd: "nope" }), outDir: out(root) })).status, "BLOCKED");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("timeout kills the process and output bound blocks", async () => {
  const root = fixture();
  try {
    const t = await runRunner({ root, runner: runner({ argv: ["t/sleep.mjs"], timeoutMs: 800 }), outDir: out(root) });
    assert.equal(t.status, "BLOCKED");
    assert.match(t.reasons[0], /timeout/);
    const b = await runRunner({ root, runner: runner({ argv: ["t/big.mjs"] }), outDir: out(root) });
    assert.equal(b.status, "BLOCKED");
    assert.match(b.reasons[0], /output exceeded/);
    assert.ok(b.stdout.length <= 4 * 1024 * 1024 + 1024 * 1024);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("node-permission: reports enforced controls; git dir and child processes unreachable", async () => {
  const root = fixture();
  try {
    assert.equal(probeTier("node-permission").available, true);
    const r = await runRunner({ root, runner: runner({ isolation: "node-permission", argv: ["t/git.mjs"] }), outDir: out(root) });
    assert.equal(r.status, "RAN");
    assert.equal(r.stdout.trim(), "ERR_ACCESS_DENIED", "git common dir unreachable");
    assert.equal(r.isolated, true);
    assert.equal(r.controls.childProcess, false);
    assert.equal(r.controls.gitDirExposed, false);
    const c = await runRunner({ root, runner: runner({ isolation: "node-permission", argv: ["t/child.mjs"] }), outDir: out(root) });
    assert.equal(c.stdout.trim(), "ERR_ACCESS_DENIED");
    // restricted does NOT block the same read: proves the tiers differ
    const rr = await runRunner({ root, runner: runner({ argv: ["t/git.mjs"] }), outDir: out(root) });
    // argv may never name the git directory, nor widen the permission model (independent review F5)
    assert.equal((await runRunner({ root, runner: runner({ isolation: "node-permission", argv: ["t/git.mjs", ".git/HEAD"] }), outDir: out(root) })).status, "BLOCKED");
    assert.equal((await runRunner({ root, runner: runner({ isolation: "node-permission", argv: ["--allow-fs-read=*", "t/git.mjs"] }), outDir: out(root) })).status, "BLOCKED");
    assert.equal(rr.stdout.trim(), "readable");
    // readPaths may never expose the git dir or root
    const bad = await runRunner({ root, runner: runner({ isolation: "node-permission", readPaths: [".git"] }), outDir: out(root) });
    assert.equal(bad.status, "BLOCKED");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("unavailable tier or a run below the case minimum is BLOCKED before spawn, no fallback (RF-16, RF-33)", async () => {
  const root = fixture();
  try {
    let spawned = false;
    const spawnImpl = () => { spawned = true; throw new Error("must not spawn"); };
    const noContainer = await runRunner({ root, runner: runner({ isolation: "container", image: "x@sha256:" + "a".repeat(64) }), outDir: out(root), probe: () => ({ available: false, reason: "no container runtime is available" }), spawnImpl });
    assert.equal(noContainer.status, "BLOCKED");
    assert.match(noContainer.reasons[0], /no fallback/);
    const noPerm = await runRunner({ root, runner: runner({ isolation: "node-permission" }), outDir: out(root), probe: () => ({ available: false, reason: "Node permission model is not supported by this runtime" }), spawnImpl });
    assert.equal(noPerm.status, "BLOCKED");
    const below = await runRunner({ root, runner: runner(), outDir: out(root), minTier: "node-permission", spawnImpl });
    assert.equal(below.status, "BLOCKED");
    assert.match(below.reasons[0], /below the case minimum/);
    assert.equal(spawned, false);
    assert.equal(tierSatisfies("container", "restricted"), true);
    assert.equal(tierSatisfies("restricted", "container"), false);
    // real host without a docker daemon: the real probe blocks. Probed ONCE and that result is the one the runner
    // sees (a daemon that answers the second probe but not the first made a double probe flaky on Windows CI)
    const realProbe = probeTier("container");
    if (!realProbe.available) {
      const real = await runRunner({ root, runner: runner({ isolation: "container", image: "x@sha256:" + "a".repeat(64) }), outDir: out(root), probe: () => realProbe, spawnImpl });
      assert.equal(real.status, "BLOCKED");
      assert.equal(spawned, false);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("container tier builds a network-none, read-only, git-free invocation", async () => {
  const root = fixture();
  try {
    let seen;
    const spawnImpl = (cmd, args) => {
      seen = { cmd, args };
      const { EventEmitter } = require_events();
      const c = new EventEmitter();
      c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.pid = 1;
      setImmediate(() => c.emit("close", 0));
      return c;
    };
    mkdirSync(join(root, "data"));
    const img = "reg/x@sha256:" + "b".repeat(64);
    // the fake child reports pid 1: no signal may reach a real process (kill(-1) would hit every process of the user)
    const kills = [];
    const realKill = process.kill;
    process.kill = (pid, sig) => { kills.push(pid); return true; };
    let r;
    try {
      r = await runRunner({ root, runner: runner({ isolation: "container", image: img, readPaths: ["data"] }), outDir: out(root), probe: () => ({ available: true }), spawnImpl });
    } finally { process.kill = realKill; }
    assert.deepEqual(kills, []);
    assert.equal(r.status, "RAN");
    assert.equal(seen.cmd, "docker");
    const j = seen.args.join(" ");
    assert.match(j, /--network none/);
    assert.match(j, /--read-only/);
    assert.ok(!j.includes(".git"));
    assert.equal(r.controls.network, "none");
    assert.equal(r.controls.gitDirExposed, false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

import { EventEmitter } from "node:events";
function require_events() { return { EventEmitter }; }

test("executable resolution is repository-scoped", () => {
  const root = fixture();
  try {
    assert.equal(resolveExecutable("node", root), process.execPath);
    assert.equal(resolveExecutable("t/missing.exe", root), null);
    assert.equal(existsSync(resolveExecutable("t/ok.mjs", root)), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("process-group kill never targets pid 0, 1 or a missing pid", () => {
  for (const pid of [undefined, null, 0, 1, -5, 1.5, "123", NaN]) assert.equal(groupKillTarget(pid), null, String(pid));
  assert.equal(groupKillTarget(2), -2);
  assert.equal(groupKillTarget(4242), -4242);
});

test("independent re-review N3: a bare argv token or cwd can never reach the git directory", async () => {
  const root = fixture();
  try {
    writeFileSync(join(root, ".git", "x"), 'console.log("TAP version 13\\nok 1 - c1\\n1..1");');
    const viaCwd = await runRunner({ root, runner: runner({ cwd: ".git", argv: ["x"] }), outDir: out(root) });
    assert.equal(viaCwd.status, "BLOCKED");
    assert.equal(viaCwd.executed, false);
    assert.match(viaCwd.reasons.join(), /cwd names the git directory/);
    const upper = await runRunner({ root, runner: runner({ cwd: ".GIT", argv: ["x"] }), outDir: out(root) });
    assert.equal(upper.status, "BLOCKED");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// descendants: a grandchild started by the runner must not outlive it (bounded waits, no real kill outside the tree)
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
async function goneWithin(pid, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (!alive(pid)) return true; await new Promise((r) => setTimeout(r, 100)); }
  return !alive(pid);
}
const GRANDCHILD = (exitParent) => `import {spawn} from "node:child_process";import {writeFileSync} from "node:fs";
const g=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});
writeFileSync(process.env.ACCEPTANCE_OUT_DIR+"/grandchild.pid",String(g.pid));
${exitParent ? "console.log(\"TAP version 13\\nok 1 - c1\\n1..1\");process.exit(0);" : "setInterval(()=>{},1000);"}`;

test("timeout kills the whole tree: the grandchild does not survive the runner (Linux and Windows)", async () => {
  const root = fixture();
  const o = out(root);
  try {
    writeFileSync(join(root, "t/tree.mjs"), GRANDCHILD(false));
    const r = await runRunner({ root, runner: runner({ argv: ["t/tree.mjs"], timeoutMs: 3000 }), outDir: o });
    assert.equal(r.status, "BLOCKED");
    assert.match(r.reasons[0], /timeout/);
    const pid = Number(readFileSync(join(o, "grandchild.pid"), "utf8"));
    assert.ok(Number.isInteger(pid) && pid > 1);
    assert.equal(await goneWithin(pid, 10000), true, `grandchild ${pid} still alive after the timeout kill`);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(o, { recursive: true, force: true }); }
});

test("POSIX: a grandchild left behind by a runner that exited is killed with its process group", { skip: process.platform === "win32" && "Windows: an orphan whose parent exited is not reachable by taskkill /T (documented residual)" }, async () => {
  const root = fixture();
  const o = out(root);
  try {
    writeFileSync(join(root, "t/orphan.mjs"), GRANDCHILD(true));
    const r = await runRunner({ root, runner: runner({ argv: ["t/orphan.mjs"], timeoutMs: 15000 }), outDir: o });
    assert.equal(r.status, "RAN");
    const pid = Number(readFileSync(join(o, "grandchild.pid"), "utf8"));
    assert.equal(await goneWithin(pid, 10000), true, `orphan ${pid} outlived the runner`);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(o, { recursive: true, force: true }); }
});

test("a declared result file is the structured output; the process stdout stays a log; a missing file is BLOCKED", async () => {
  const root = fixture();
  const o = out(root);
  try {
    writeFileSync(join(root, "t/res.mjs"), 'import {writeFileSync} from "node:fs";console.log("noise that is not TAP");writeFileSync(process.argv[2],"TAP version 13\\nok 1 - c1\\n1..1\\n");');
    const r = await runRunner({ root, runner: runner({ argv: ["t/res.mjs", "{resultFile}"], resultFile: "result.tap" }), outDir: o });
    assert.equal(r.status, "RAN", JSON.stringify(r.reasons));
    assert.equal(r.stdout, "TAP version 13\nok 1 - c1\n1..1\n");
    assert.match(r.log, /noise that is not TAP/);
    // the token resolves inside the runner-owned output directory, never inside the repository
    assert.equal(existsSync(join(root, "{resultFile}")), false);
    writeFileSync(join(root, "t/nores.mjs"), 'console.log("TAP version 13\\nok 1 - c1\\n1..1");');
    const m = await runRunner({ root, runner: runner({ argv: ["t/nores.mjs", "{resultFile}"], resultFile: "result.tap" }), outDir: out(root) });
    assert.equal(m.status, "BLOCKED");
    assert.match(m.reasons[0], /no readable structured result file/);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(o, { recursive: true, force: true }); }
});

// ---- review 01a26c56 (HIGH): readPaths resolved through symlinks ------------------------------------------------
// A directory link: a junction on Windows (no privilege needed), a symlink elsewhere. realpath follows both.
const linkDir = (target, path) => symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
const fakeChild = (calls) => (cmd, args) => {
  calls.push({ cmd, args });
  const c = new EventEmitter();
  c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.pid = 1;
  setImmediate(() => c.emit("close", 0));
  return c;
};
const PINNED_NODE = "node:24.11.1-bookworm@sha256:9a2ed90cd91b1f3412affe080b62e69b057ba8661d9844e143a6bbd76a23260f";
// the source of a one-point TAP case that passes when the file at `path` reads "ok" (built with JSON.stringify, so the
// generated program never depends on escape sequences in this file)
const CASE_READING = (path) => `import {readFileSync} from "node:fs";
const v = readFileSync(${JSON.stringify(path)}, "utf8");
console.log(["TAP version 13", (v === "ok" ? "ok" : "not ok") + " 1 - c1", "1..1"].join(String.fromCharCode(10)));
`;

test("review 01a26c56: a readPaths entry whose real path leaves the repository, reaches its root or the git directory, or does not exist, is BLOCKED before anything starts (container and node-permission)", async () => {
  const root = fixture();
  const outside = mkdtempSync(join(tmpdir(), "ai-run-outside-"));
  try {
    writeFileSync(join(outside, "secret.txt"), "host secret");
    linkDir(outside, join(root, "data"));
    linkDir(root, join(root, "whole"));
    linkDir(join(root, ".git"), join(root, "gitlink"));
    const kills = [];
    const realKill = process.kill;
    process.kill = (pid) => { kills.push(pid); return true; };
    try {
      for (const isolation of ["container", "node-permission"]) {
        for (const [entry, re] of [["data", /resolves \(symlink\) outside the repository/], ["whole", /resolves \(symlink\) outside the repository, to its root/], ["gitlink", /into the git directory/], ["missing", /does not exist/]]) {
          const calls = [];
          const r = await runRunner({ root, runner: runner({ isolation, image: "reg/x@sha256:" + "b".repeat(64), readPaths: [entry] }), outDir: out(root), probe: () => ({ available: true }), spawnImpl: fakeChild(calls) });
          assert.equal(r.status, "BLOCKED", `${isolation} ${entry}`);
          assert.match((r.reasons ?? []).join(" "), re, `${isolation} ${entry}`);
          assert.deepEqual(calls, [], `${isolation} ${entry}: nothing may start`);
        }
      }
    } finally { process.kill = realKill; }
    assert.deepEqual(kills, []);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

test("review 01a26c56: a readPaths link that stays inside the repository mounts its verified real path at the declared path", async () => {
  const root = fixture();
  try {
    mkdirSync(join(root, "real-inputs"));
    writeFileSync(join(root, "real-inputs", "f.txt"), "x");
    linkDir(join(root, "real-inputs"), join(root, "inputs"));
    const calls = [];
    const realKill = process.kill;
    process.kill = () => true;
    let r;
    try {
      r = await runRunner({ root, runner: runner({ isolation: "container", image: "reg/x@sha256:" + "b".repeat(64), readPaths: ["inputs"] }), outDir: out(root), probe: () => ({ available: true }), spawnImpl: fakeChild(calls) });
    } finally { process.kill = realKill; }
    assert.equal(r.status, "RAN");
    const v = calls[0].args[calls[0].args.indexOf("-v") + 1];
    assert.equal(v, `${realpathSync(join(root, "real-inputs"))}:/work/inputs:ro`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Real Docker (Linux runners with a daemon, e.g. ubuntu-latest CI). The control proves the threat is real: `docker -v`
// on a symlink mounts the link's target. The runner must refuse the same entry, and a legitimate input must still mount.
const dockerProbe = process.platform === "linux" ? probeTier("container") : { available: false };
test("review 01a26c56, real Docker: docker -v follows a symlink to host data; the container runner refuses that entry and still mounts a real input", { skip: dockerProbe.available ? false : "needs a Linux Docker daemon", timeout: 900000 }, async () => {
  const root = fixture();
  const outside = mkdtempSync(join(tmpdir(), "ai-run-outside-"));
  try {
    writeFileSync(join(outside, "secret.txt"), "host secret");
    linkDir(outside, join(root, "data"));
    // control: plain docker, no runner, mounts the link's host target
    const control = spawnSync("docker", ["run", "--rm", "--network", "none", "-v", `${join(root, "data")}:/x:ro`, PINNED_NODE, "node", "-e", "process.stdout.write(require('fs').readFileSync('/x/secret.txt','utf8'))"], { encoding: "utf8", timeout: 600000 });
    assert.equal(control.status, 0, control.stderr);
    assert.equal(control.stdout, "host secret", "docker -v follows the symlink: the threat is real");
    // a real input: a case that reads a declared file and prints one TAP point
    mkdirSync(join(root, "inputs"));
    writeFileSync(join(root, "inputs", "case.mjs"), CASE_READING("/work/inputs/f.txt"));
    writeFileSync(join(root, "inputs", "f.txt"), "ok");
    // the runner refuses the symlinked entry before docker starts; the script is legitimate, so only readPaths can block
    const refused = await runRunner({ root, runner: runner({ isolation: "container", executable: "node", image: PINNED_NODE, argv: ["inputs/case.mjs"], readPaths: ["inputs", "data"], timeoutMs: 600000 }), outDir: out(root) });
    assert.equal(refused.status, "BLOCKED");
    assert.match((refused.reasons ?? []).join(" "), /resolves \(symlink\) outside the repository/);
    const ran = await runRunner({ root, runner: runner({ isolation: "container", executable: "node", image: PINNED_NODE, argv: ["inputs/case.mjs"], readPaths: ["inputs"], timeoutMs: 600000 }), outDir: out(root) });
    assert.equal(ran.status, "RAN", JSON.stringify(ran).slice(0, 400));
    assert.match(ran.stdout, /^ok 1 - c1$/m);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

test("review 01a26c7e (HIGH): the node-permission tier refuses a nested link out of a granted directory and a script that resolves to the repository root; the container tier keeps nested links inside the container", async () => {
  const root = fixture();
  const outside = mkdtempSync(join(tmpdir(), "ai-run-outside-"));
  try {
    writeFileSync(join(outside, "secret.txt"), "host secret");
    mkdirSync(join(root, "inputs", "deep"), { recursive: true });
    writeFileSync(join(root, "inputs", "f.txt"), "ok");
    linkDir(outside, join(root, "inputs", "deep", "leak"));
    const realKill = process.kill;
    process.kill = () => true;
    try {
      const calls = [];
      const nested = await runRunner({ root, runner: runner({ isolation: "node-permission", readPaths: ["inputs"] }), outDir: out(root), probe: () => ({ available: true }), spawnImpl: fakeChild(calls) });
      assert.equal(nested.status, "BLOCKED");
      assert.match((nested.reasons ?? []).join(" "), /inputs[/]deep[/]leak is a link under a granted directory/);
      assert.deepEqual(calls, []);
      // a directory entry point "." would grant the whole checkout, .git included
      const dot = await runRunner({ root, runner: runner({ isolation: "node-permission", argv: ["."] }), outDir: out(root), probe: () => ({ available: true }), spawnImpl: fakeChild(calls) });
      assert.equal(dot.status, "BLOCKED");
      assert.match((dot.reasons ?? []).join(" "), /script resolves to the repository root/);
      assert.deepEqual(calls, []);
      // the container invocation is allowed (a fake child here): a nested link resolves inside the container's filesystem
      const ctr = await runRunner({ root, runner: runner({ isolation: "container", image: "reg/x@sha256:" + "b".repeat(64), readPaths: ["inputs"] }), outDir: out(root), probe: () => ({ available: true }), spawnImpl: fakeChild(calls) });
      assert.equal(ctr.status, "RAN");
    } finally { process.kill = realKill; }
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

const permProbe = probeTier("node-permission");
test("review 01a26c7e (LOW), real node --permission: a case that reads through an in-repository alias still runs", { skip: permProbe.available ? false : "the Node permission model is not available" }, async () => {
  const root = fixture();
  try {
    mkdirSync(join(root, "real-inputs"));
    writeFileSync(join(root, "real-inputs", "f.txt"), "ok");
    linkDir(join(root, "real-inputs"), join(root, "inputs"));
    writeFileSync(join(root, "t", "alias.mjs"), CASE_READING("inputs/f.txt"));
    const r = await runRunner({ root, runner: runner({ isolation: "node-permission", argv: ["t/alias.mjs"], readPaths: ["inputs"] }), outDir: out(root) });
    assert.equal(r.status, "RAN", JSON.stringify(r).slice(0, 400));
    assert.match(r.stdout, /^ok 1 - c1$/m);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("review 01a26c8c (HIGH): a granted directory with ANY nested link (even one inside the repository), a nested .git or a '*' in a granted name is BLOCKED; the walk has one bound and never throws", async () => {
  const root = fixture();
  try {
    mkdirSync(join(root, "inputs", "sub"), { recursive: true });
    mkdirSync(join(root, "other"), { recursive: true });
    writeFileSync(join(root, "inputs", "f.txt"), "ok");
    const realKill = process.kill;
    process.kill = () => true;
    try {
      const calls = [];
      const go = (over) => runRunner({ root, runner: runner({ isolation: "node-permission", ...over }), outDir: out(root), probe: () => ({ available: true }), spawnImpl: fakeChild(calls) });
      // clean tree: allowed
      assert.equal((await go({ readPaths: ["inputs"] })).status, "RAN");
      // an in-repository directory link would expose a tree the walk never saw
      linkDir(join(root, "other"), join(root, "inputs", "sub", "alias"));
      const transitive = await go({ readPaths: ["inputs"] });
      assert.equal(transitive.status, "BLOCKED");
      assert.match((transitive.reasons ?? []).join(" "), /inputs[/]sub[/]alias is a link under a granted directory/);
      rmSync(join(root, "inputs", "sub", "alias"), { recursive: true, force: true });
      // a nested git directory
      mkdirSync(join(root, "inputs", "sub", ".GIT"));
      const git = await go({ readPaths: ["inputs"] });
      assert.equal(git.status, "BLOCKED");
      assert.match((git.reasons ?? []).join(" "), /[.]GIT is a git directory or file under a granted directory/);
      rmSync(join(root, "inputs", "sub", ".GIT"), { recursive: true, force: true });
      // Node reads '*' in a grant as a wildcard (POSIX names may contain it; Windows names cannot)
      if (process.platform !== "win32") {
        mkdirSync(join(root, "in*"));
        const star = await go({ readPaths: ["in*"] });
        assert.equal(star.status, "BLOCKED");
        assert.match((star.reasons ?? []).join(" "), /contains '[*]'/);
      }
      assert.deepEqual(calls.length, 1, "only the clean run spawned");
    } finally { process.kill = realKill; }
    // one bound across all granted directories; an unreadable directory is a problem string, not an exception
    mkdirSync(join(root, "b1")); mkdirSync(join(root, "b2"));
    for (const d of ["b1", "b2"]) for (let i = 0; i < 3; i++) writeFileSync(join(root, d, `f${i}`), "x");
    const realRoot = realpathSync(root);
    assert.equal(grantTreeProblem(realRoot, [join(realRoot, "b1"), join(realRoot, "b2")], 6), null);
    assert.match(grantTreeProblem(realRoot, [join(realRoot, "b1"), join(realRoot, "b2")], 5), /more than 5 entries/);
    assert.match(grantTreeProblem(realRoot, [join(realRoot, "missing")]), /cannot be walked/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("review 01a26c96: stream or short-name spellings, NODE_OPTIONS from the host and an output directory holding the checkout are BLOCKED in the node-permission tier before anything starts", async () => {
  const root = fixture();
  try {
    mkdirSync(join(root, "inputs"), { recursive: true });
    writeFileSync(join(root, "inputs", "f.txt"), "ok");
    const realKill = process.kill;
    process.kill = () => true;
    try {
      const calls = [];
      const go = (over, extra = {}) => runRunner({ root, runner: runner({ isolation: "node-permission", ...over }), outDir: out(root), probe: () => ({ available: true }), spawnImpl: fakeChild(calls), ...extra });
      const reason = (r) => (r.reasons ?? []).join(" ");
      // NTFS stream syntax names another file than its segments suggest (on POSIX ':' is refused the same way)
      const stream = await go({ readPaths: ["inputs::$DATA"] });
      assert.equal(stream.status, "BLOCKED");
      if (process.platform === "win32") assert.match(reason(stream), /stream or short-name syntax/);
      const scriptStream = await go({ argv: ["t/ok.mjs::$DATA"] });
      assert.equal(scriptStream.status, "BLOCKED");
      if (process.platform === "win32") {
        const short = await go({ readPaths: ["INPUTS~1"] });
        assert.equal(short.status, "BLOCKED");
        assert.match(reason(short), /stream or short-name syntax/);
      }
      // NODE_OPTIONS carries permission flags: copied from the host it would rewrite the grant
      const opts = await go({ env: ["SystemRoot", "NODE_OPTIONS"] }, { hostEnv: { ...process.env, NODE_OPTIONS: "--allow-fs-read=*" } });
      assert.equal(opts.status, "BLOCKED");
      assert.match(reason(opts), /NODE_OPTIONS cannot be passed/);
      // the output directory is granted read and write: one that contains the checkout is refused
      const wide = await runRunner({ root, runner: runner({ isolation: "node-permission" }), outDir: join(root, ".."), probe: () => ({ available: true }), spawnImpl: fakeChild(calls) });
      assert.equal(wide.status, "BLOCKED");
      assert.match(reason(wide), /output directory contains the repository/);
      assert.deepEqual(calls, []);
      // the plain case still runs
      assert.equal((await go({ readPaths: ["inputs"] })).status, "RAN");
    } finally { process.kill = realKill; }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("review 01a26c9e: the alias-spelling check refuses only Windows stream syntax and real 8.3 short names; a drive letter, long '~' names and POSIX names pass; an absolute in-checkout script still runs", async () => {
  for (const [p, want] of [["inputs::$DATA", true], ["t/ok.mjs:x", true], ["GIT~1", true], ["a/PROGRA~2/b", true], ["INPUTS~1.TXT", true],
    [String.raw`C:\repo\t\ok.mjs`, false], ["c:/repo/t/ok.mjs", false], ["build~2026", false], ["notes~", false], ["inputs", false]]) {
    assert.equal(aliasSyntax(p, "win32"), want, p);
  }
  assert.equal(aliasSyntax("a:b/GIT~1", "linux"), false);
  const root = fixture();
  try {
    const realKill = process.kill;
    process.kill = () => true;
    try {
      const calls = [];
      const abs = join(realpathSync(root), "t", "ok.mjs");
      const r = await runRunner({ root, runner: runner({ isolation: "node-permission", argv: [abs] }), outDir: out(root), probe: () => ({ available: true }), spawnImpl: fakeChild(calls) });
      assert.equal(r.status, "RAN", JSON.stringify(r.reasons));
    } finally { process.kill = realKill; }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
