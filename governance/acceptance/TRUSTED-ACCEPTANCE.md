# Trusted acceptance of pull requests to `develop` (R-1, v4.1.0)

**Purpose.** A pull request must not be able to change the acceptance cases that judge it (residual R-1 of v4.1.0).
The cases, their manifest, the evaluator and its configuration are taken from the target branch (BASE). The candidate
is only the system under test, and only in the paths BASE declares.

## How it works

* **Workflow.** `.github/workflows/acceptance-trusted.yml` lives on `main` (#195) and listens for
  `pull_request_target` events targeting `develop`, including `edited` for retargets.
  The evaluation job uses a read-only token, checks out the event's exact `develop` commit and fetches the candidate
  as Git objects. The publication job uses the `ai-native-trust` App to post `ai-native/trusted-acceptance` after
  checking the verdict and the live refs. See `governance/security/TRUSTED-ACCEPTANCE-DEPLOY.md` on `main` for
  deployment and ruleset details. The official workflow tests run from `main` in
  `runtime/gates/trusted-acceptance.test.mjs`. This branch's `trusted-acceptance-selftest` exercises the evaluator
  with Docker.
* **Evaluator.** `ci/trusted-acceptance/evaluate.mjs`, node builtins only. For every feature established at BASE (its
  `specs/<slug>/acceptance/plan.json` exists at BASE), it runs the BASE plan's mandatory cases with the BASE contract's
  runners.
* **Staging, from Git objects.** It contains:
  * the BASE case root (`casePinning.root`), checked file by file against the BASE manifest digests;
  * the BASE configuration files of the runners and the BASE plan datasets;
  * from the candidate, only the paths the BASE manifest declares (`sut` modules, `reads` prefixes). Each `sut` module
    must be one regular file at exactly its path, also when a `reads` prefix covers it.

  Symlinks and submodules there are BLOCKED, and so is a candidate path that resolves inside the pinned case root.
  Nothing else of the candidate exists.
* **Container.** Image `node:24.11.1-bookworm`, pinned by digest. Isolation:
  * staging mounted read-only at `/work`, read-only root filesystem, tmpfs `/tmp`;
  * `--network none`, `--cap-drop ALL`, `no-new-privileges`, user 1000;
  * process, memory, CPU and time limits;
  * no Docker socket, no environment from the runner.
* **Verdict.** PASS only when every mandatory case of every established feature is observed `ok`, once, without a SKIP
  or TODO directive, under exactly one matching TAP plan, and the runner exits 0. A `not ok` case is FAIL. Everything
  else is BLOCKED and fails the check: no Docker, BASE drift, a non-node or discovery runner, a missing case, a
  bail-out, a non-file dataset, a SUT module missing or replaced by a directory, an unreadable blob, or a container
  error. The evaluator writes the verdict file whenever it can run, and the workflow uploads it. Once the staging is built, the verdict also carries the review
  surface (see Limits).
* **Judge/SUT split (M1: spec 001).** `acceptance/cases/split.json`, a file of the pinned root (so the BASE manifest
  digest covers it), declares runners whose cases run in two containers that share only data:
  * **observer** (`001-dependency-graph.observe.mjs`): BASE code that builds the inputs, calls the product and prints
    one JSON observation of its raw outputs (`{ value }` or `{ threw: { name, message } }` per case). It holds no
    expected value and no assertion. It records a value only if it is plain JSON data that a JSON round trip leaves
    unchanged and that carries nothing else: a product result is a primitive or an ordinary array of this realm whose own
    properties are exactly its elements (no object of the product is reflected on), and only the observer's own records
    around those results are objects. Anything else (a function, `undefined`, an object, an accessor, a proxy, an
    exotic object, any other own property such as a `Symbol.toStringTag`) is recorded as a throw.
    Each value is copied from property descriptors where the in-process case asserted on it, before any later product
    call or await, and no getter, `toJSON` hook or proxy trap runs while it is copied: a result the product changes
    afterwards is judged as it was then. A thrown native Error is described from its own string data properties (and an
    intrinsic prototype's name); any other thrown object, and a Symbol, gets a fixed description. No code of it runs,
    so it fails that case only. These guarantees assume the shared intrinsics of the observer process (`JSON`,
    `Reflect`, `String.prototype` and the like) are intact: product code in that process can replace them, as it can
    write an observation of its own. That can make cases FAIL or the runner BLOCKED; turning a defect into a PASS that
    way needs the expected values, which is the test-aware class under Limits. The split verdict equals the in-process one except in fail-closed directions:
    values must be plain JSON data (G-02 compares strings), every expression of a case is evaluated even past the first
    failing one, and an observation over the transport limits makes the runner BLOCKED. It runs in the
    staging above, from which every judge file (the judge and its `judgeFiles`) is left out; a judge file that is also
    a runner configuration file or dataset is BLOCKED. The product must not print to stdout: a correct product that
    prints diagnostics there was PASS in-process and is BLOCKED split (a deliberate change);
  * **validation** (on the host): at most 1 MiB, valid UTF-8, exactly the canonical `JSON.stringify` text (this rejects
    duplicated keys, non-finite numbers and any extra output), no `__proto__`, `constructor` or `prototype` key,
    well-formed strings, bounded depth and size, exactly one entry per mandatory case id of the plan. An observer that
    does not complete, exits non-zero or fails a check makes every case of the runner BLOCKED; no judge runs;
  * **judge** (`001-dependency-graph.judge.mjs`): BASE code with the expected values and the assertions. It runs in a
    second container, same image and isolation, whose staging holds only its BASE files and `observation.json`:
    no candidate file. Its TAP decides, under the rules above. The observer's stdout is never read as TAP and its exit
    code never makes a PASS.

  The verdict says per feature `judged: "separate"` or `"in-process"`, with the observation's exit code, size and
  digest for a split runner; its second note counts the cases of each kind. A missing `split.json` means every runner
  is in-process; a malformed one, or one that is not the canonical 2-space JSON text (duplicated keys), is BLOCKED.
  The 001 judge carries its own copy of the TAP printer (`judgeFiles` is empty), because `harness.mjs` is shared with
  the in-process runners. **M2: specs 002 and 003 are split too**, so all 60 mandatory cases of the three runners are
  judged apart from the product:
  * observers `002-native-acceptance.observe.mjs` and `003-acceptance-integration.observe.mjs`, with the shared observer
    side `support/observation.mjs`. It holds the same `plain`, `record` and `threw` rules as the 001 observer, plus:
    `digestOf`, a `node:crypto` digest of a `record()` copy of a snapshot (a value JSON would drop or collapse throws);
    `hashOf`, the per-file hash of a snapshot, never the product's; `each`, which maps a collection a case iterated
    with `some()` or `map()` as those did (index order, each element read live when its turn comes, length taken
    once; for a `some()`, it stops at the element where `some()` stopped, so the observer holds the value `some()`
    compared but still decides nothing), only over an ordinary array whose own keys are exactly its indices and
    `length` (no method or accessor of
    its own runs); `field`, which reads one property of each element with one ordinary read, as the case did;
    `fileHashes`, a snapshot's sorted `[path, hash]` entries (every path counts, `__proto__` included; a successful product hash must be a string); and `inChild`
    (below). `digestOf` builds the hashed text itself: no inherited `toJSON` runs;
  * judges `002-native-acceptance.judge.mjs` and `003-acceptance-integration.judge.mjs`, with one judge file each,
    `support/judging.mjs` (the TAP printer, the observation reader and `need`). Every comparison between two observed
    values, and every `notEqual`, reads its operands through `need(record, key, kind)`: a missing or mistyped field
    fails the case, so two omissions are never equal and an omission is never "not PASS";
  * I-16 to I-18 no longer run a `node:test` suite in the product's process and read its TAP: the pinned suites
    `rf22-rollback.suite.mjs` and `upgrade-lifecycle.suite.mjs` are replaced by `support/rf22-rollback.observe.mjs` and
    `support/upgrade-lifecycle.observe.mjs`. They perform the same steps through the real bootstrap, CLI and upgrade
    engine, and record each asserted value. A file-tree, index or cache snapshot that the suite compared with deepEqual
    is recorded as a digest taken at the same point, and the judge compares the digests. Each of I-16, I-17 and I-18
    runs in a child process of the observer (`inChild`) with the old suite's limit (600 s, 300 s, 300 s), as the
    suites ran. `support/child-guard.mjs` is loaded first (`--import`). The child returns its record on file descriptor 3, under the same deadline and a 32 MiB bound; an
    unhandled rejection or uncaught exception at any time before exit, even after the record (which the suite's
    runner reported), withholds the guard's completion marker, and one after it (a throwing exit listener) writes a failure signal: the
    case fails either way. Snapshots hash each file with
    `node:crypto` and, as the suite did, with the product's `sha256`: both must match. The CLI diagnostics are
    collected and joined as the suite's assertion message did. I-16 shares one revocations file and one scratch owner across its runs, as the suite did: every project, cache
    and CLI home stays until the last run ends. I-15's two `some()` traversals are two projections. Each `upgrade()` call gets a fresh attestation record, and the fake `gh` reads the asset argument, as
    in the suite. The I-17 restored lock is copied as read and again after the product's validator had it; both
    must be the expected lock. I-17's three parts (the suite's rollback-keeps test and its two `canonical()` tests) run
    through `inSteps`: each one starts after one turn of the event loop, which runs the work the previous one left
    pending and that is ready by then. That is at least the boundary node:test gave the suite's subtests, and can run
    more of the product's work, never less: a product may FAIL here where the suite passed. Without a boundary such
    work ran at exit, after every part was recorded, and a later part could be PASS where the suite's later subtest
    failed (LOW finding of the focused review of `60e9d0c`, fixed). Work that is not ready within the turn still runs
    at exit, where the guard reports its failure;
  * the tests of this split read the plan ids of each spec from its `plan.json`, a JSON file, and compare them with
    the judge's TAP case names. A LOW finding of the same review notes that the comparison copies the names before it
    reads the ids. It is left as it is: a JSON parse yields plain data, so no getter can change a shared array there,
    and the judge does not read the plan (the evaluator checks the TAP plan against it);
  * a projection such as "the kind of each finding" keeps what the case's `some()` or `sort()` compared (I-09 keeps
    each finding's kind and detail together, and reads the detail only where the kind matched, as the `&&` did); the
    judge applies the same test. It differs only in fail-closed directions: a collection that is not an ordinary
    array fails, and the projection reads every element where `some()` stopped at the first match, so a malformed
    element after a match fails the case;
  * an observed value is a copy, so the judge cannot see object identity: a `notEqual` between two values that the
    product could return as one shared object compares them as scalars (`need(..., "digest")` for A-26).

  The native runner keeps one in-process form per spec: each `NNN-*.cases.mjs` chains its observer and judge through
  the same JSON data.

A case that depends on an undeclared candidate file fails because the file does not exist in the container, whatever
API it uses. No in-process hook is involved. The candidate's edits to its own copy of the cases, manifest, plans,
contract or configuration change nothing that runs. They are reported as a note, and become BASE only through a
reviewed merge.

## Limits

* **Product code that detects or subverts its cases.** For an in-process runner (none in BASE since M2; a contract
  runner missing from `split.json`), the system under test runs inside the case process, because the cases import it.
  Two classes of product code get PASS with a live defect there, and both are exercised by the tests:
  * **forged output:** a generic forgery that rewrites the `not ok` lines and the exit status. It knows nothing about
    the cases;
  * **test-aware code:** the defect is active only outside the evaluation. The product detects the staging, for
    example no `.git` and a case manifest present, and behaves correctly there.

  The container stops file and network dependencies, not these. Hardening the case process is not attempted: product
  code that reaches the inspector, V8 flags or `process` internals defeats any in-process control.

  The judge/SUT split above is the process boundary (decision 9, option (c): M1 for spec 001, M2 for specs 002 and
  003). It stops the first class: the rewrite reaches only the observations, and the judges decide from the values.
  It does not stop the second class, in any spec:
  * the observer runs with the product, which can shape what it records. Passing still needs the expected outputs
    for the public BASE inputs, which are in the diff: the cost of a test-aware defect is a few lines plus correct
    behavior for the tested inputs (the previous code for a regression, or answers derived from the public cases);
  * the evaluation can be detected (`CI=true`, `AI_NATIVE_TRUSTED_TIMEOUT`, `/work`, no `.git`);
  * a split runner costs a second container.

  * the observer process holds the product, which can also write a whole observation of its own, or change a shared
    intrinsic. The format and the BASE cases are public. A forged observation that passes needs the expected values,
    and for a relational check (two digests equal, a status not PASS) the expected relation, which the BASE judge
    states. Writing one is code aimed at the evaluation: the second class. Without it, the product only moves cases to
    FAIL or the runner to BLOCKED. That rests on each observer reading what its in-process case read, in the same order: the
    tests and four Codex review passes of M2 (each found narrower gaps, all fixed) check it, they do not prove it. A gap
    left would be a case that is PASS split where it was FAIL in-process.

  With M2, no case of specs 001-003 runs its assertions in the product's process. R-1 stays stated for the second
  class, and for any future runner that is not declared in `split.json`.
* **The review surface (evidence for a review, not a control by itself).** It is a staged Git inventory, not an
  execution trace. The verdict makes explicit the candidate code that was staged where the cases import it.
  `reviewSurface` covers every staged candidate file under the declared `sut` and `reads` paths that differs from
  BASE: added, modified (content, mode or type) and removed.
  * The evaluator derives it from the same validated tree entries it stages, and reads those blobs by the listed
    object id. It adds a BASE listing of the same paths. It is computed on the host from Git objects, so the
    candidate's process cannot rewrite it.
  * Every staged file is created exclusively, under the staging root, from a path made of plain names on this host.
    Two Git paths whose files this filesystem would alias are BLOCKED: a candidate path that is also a BASE
    configuration or dataset file, or a difference only in case or Unicode normalization. Directories that alias are
    merged, not BLOCKED; on such a filesystem that can change module lookup or a directory listing. The official
    evaluator runs on Linux, where names are case-sensitive. A name with a backslash, `.`, `..` or NUL is BLOCKED
    too, and on Windows a reserved device name or character.
  * The counts and `inventoryDigest` cover every change. The digest is `sha256:` followed by the hex sha256 of
    `JSON.stringify({ v: 1, changes })`, where `changes` holds the `[status, path]` pairs sorted by path in JavaScript
    string order (UTF-16 code units). `status` is `added`, `modified` or `removed`. Anyone with the verdict's lists can
    recompute it, provided the lists are not truncated. It covers paths and statuses, not file contents. The head SHA
    binds the contents. The path lists stop at 2 MiB of serialized paths and then say `truncated`.
  * The verdict is fitted to 6 MiB, below the caller's 8 MiB. TAP diagnostics are deduplicated and capped when they
    are collected, and notes are cut at 4,000 characters. If the verdict is still too large, the surface path lists
    are dropped, then the per-feature detail is cut, then dropped. The status, the SHAs, the counts and the digest stay.
  * A candidate path that is not valid UTF-8 is BLOCKED, so no two Git paths can collapse into one staged file.
  * If the BASE listing fails, including a BASE name that is not valid UTF-8, the surface is `available: false`.
    The note then asks for a review of the whole declared diff. The status never changes because of the surface.

  Its note is first, and the check summary shows it. The note carries no candidate path, because a path could spoof
  Markdown or log lines; the paths are in the verdict artifact as JSON. The workflow and case-definition notes still
  quote candidate paths, as they did before. The split adds no candidate text to reasons: a candidate path the staging guard refuses is not
  quoted, an unknown observation case
  id is counted, not quoted, and a container that exits 125, 126 or 127 gets a fixed reason (its stderr is in
  `stderrTail`, which the summary does not show). Rendering every reason and note as literal text belongs in
  main's caller (`runtime/gates/trusted-acceptance.mjs`), a main change outside this evaluator.

  When nothing differs, no code of the pull request was staged where the cases import it, and a PASS cannot come
  from it. When something differs, a PASS is evidence only together with a review of those paths.
  **No control requires that review today.** `develop` requires no approving review, and the App check can be
  published before anyone reviews. The human merge is the only act. A review that compensates for this limit would
  need a separate approval bound to the BASE, the head and the `inventoryDigest`. That is a human decision too. For a
  pull request that brings a whole product, as #190 does for v4.1.0, the surface is that product's declared inputs.

  Tests (`ci/trusted-acceptance/evaluate.test.mjs`):
  * the surface: changes, budget and truncation, canonical digest with delimiter-bearing paths, BASE not listable
    (status unchanged), verdict budget, a FAIL and a BLOCKED after staging;
  * a candidate path that is not valid UTF-8, a destination collision, a filesystem alias, a non-plain name, and a
    flood of TAP bail-outs;
  * both classes with a stand-in runner and in the real container.

  Tests of the split (`ci/trusted-acceptance/split.test.mjs`): the two stagings (no judge with the product, no
  candidate file with the judge), the generic forgery (PASS in-process, FAIL split), forged TAP plus `exit 0` from the
  observer process (BLOCKED, no judge run), an observer that exits non-zero or prints extra output, hostile
  observations (including extreme nesting), malformed, non-canonical or unsafe declarations, a judge file that is
  also a configuration file, the candidate's own declaration and judge, the test-aware limit, and the real 001
  observer and judge over stand-in modules (G-02 with function-valued results, a result changed in a queued microtask
  or by a `toJSON` hook, accessors and proxies, thrown values whose getters, `toString` or traps write and throw), and
  candidate text kept out of the reasons (container stderr, unknown case ids). M2 tests
  (`ci/trusted-acceptance/split-cases.test.mjs`): every contract runner is split; judges import only `node:` builtins
  and their own judge files; the `plain`, `record`, `threw`, `digestOf`, `each`, `field` and `fileHashes` rules; the 002 and 003
  judges fail every case on an empty, thrown or mistyped observation; and a partial record (an omitted or mistyped
  operand of a comparison, two omitted digests) fails the case; `inSteps` gives the steps of a child observation the
  suite's boundary (a later step sees the work an earlier one left pending, and a failure of that work fails the case),
  and I-17's observation is composed through it (the boundary is one event loop turn, not a drain). In the real
  container: intact PASS,
  generic forgery FAIL, forged TAP BLOCKED, and the judge container's view (no candidate file). The real-case
  rehearsal below runs a G-01 defect and an A-13 defect, in an informational CI step.

  Rehearsal on the real cases: `ci/trusted-acceptance/attack-rehearsal.test.mjs`, the selftest step on pull requests
  to `develop` (a pull request stacked on another branch skips it). #190 is pinned at `a6ff67a`, the head its merge is
  proposed for (official check `TRUSTED_ACCEPTANCE_PASS` on 2026-12-13; the earlier runs pinned `ca1b229`), and evaluated in the
  real container in five forms. Observed in selftest run 49271650566 (BASE `60e9d0c`, #190 at `ca1b229`) and expected from
  then on: intact PASS, defect FAIL, defect with forged output FAIL (every spec is split since M2;
  it was PASS in-process), a defect in `result.mjs` that A-13 detects (NOT_APPLICABLE counted as blocking) with the
  same forgery FAIL with A-13 among the failing cases, test-aware defect PASS, with all three specs `judged: "separate"` in every variant. That run reached A-13 as the only failing
  case of the `result.mjs` variant. Its review-surface expectation was wrong: #190 adds `runtime/acceptance/*`, so
  `graph.mjs` and `result.mjs` are listed in every variant and a forged one adds `telemetry.mjs`. The test now expects
  exactly that. Selftest run 49280484882 (BASE `c035c5a`) then ran the rehearsal to exit 0. The pin moved to
  `a6ff67a` after that run: the artifact of the first run at that pin is the evidence for it. Every variant carries the BASE case root. For the last one, the BASE case
  should fail in the same image over the developer checkout. The product never runs on the runner host.
* **What the declaration trusts.** The BASE manifest's `sut` and `reads` name what of the candidate the tests may
  depend on. The review of a change to the manifest is the control.
* **Check identity and freshness.** The publisher on `main` posts the verdict under the App identity and checks that
  the evaluated head is current and includes the evaluated `develop` tip. Merge-time enforcement depends on the
  maintainer applying the App-pinned required check, strict status checks and merge-only rules described in the
  deployment guide.

## Sequence for v4.1.0

1. The maintainer reviews and merges #194 into `develop` to install the evaluator, cases, manifest and configuration.
2. Update #190 with that `develop` tip. With the Actions event policy in place, the workflow on `main` evaluates #190
   against the cases from that tip. R-1 requires evidence from the official run and verification of check identity
   and freshness.
3. The maintainer applies the required check and ruleset changes in the deployment guide after verifying the official
   run. Making the check required before #190 merges can block other pull requests whose heads lack the runtime the
   cases import.

Rehearsal before the merge (informational, `trusted-acceptance-selftest`, run `47316104827`): #190 at `8ed49d5`,
evaluated with the cases of `76be827` in the container, PASS on 001 11/11, 002 31/31 and 003 18/18.
