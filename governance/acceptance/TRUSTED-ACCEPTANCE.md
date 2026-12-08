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

  Symlinks and submodules there are BLOCKED. Nothing else of the candidate exists.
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

A case that depends on an undeclared candidate file fails because the file does not exist in the container, whatever
API it uses. No in-process hook is involved. The candidate's edits to its own copy of the cases, manifest, plans,
contract or configuration change nothing that runs. They are reported as a note, and become BASE only through a
reviewed merge.

## Limits

* **Product code that detects or subverts its cases.** The system under test runs inside the case process, because the
  cases import it. Two classes of product code get PASS with a live defect, and both are exercised by the tests:
  * **forged output:** a generic forgery that rewrites the `not ok` lines and the exit status. It knows nothing about
    the cases;
  * **test-aware code:** the defect is active only outside the evaluation. The product detects the staging, for
    example no `.git` and a case manifest present, and behaves correctly there.

  The container stops file and network dependencies, not these. Hardening the case process is not attempted: product
  code that reaches the inspector, V8 flags or `process` internals defeats any in-process control.

  A process boundary would stop the first class only. The cases would run as trusted judgments in their own process,
  over bounded data that the product returns from a separate sandbox. That means rewriting the 60 cases and their two
  support suites into an observation part and a judgment part, or adding one adapter per interface (returned graph
  methods, resolver callbacks, shared filesystem fixtures). It is **not done in this change**:
  * the second class still passes. Its cost is a few lines plus correct behavior for the tested inputs: the previous
    code for a regression, or answers derived from the public cases;
  * the boundary does remove the cheapest attack, a generic forgery that needs no knowledge of the cases.

  Whether to accept the limit or build the boundary, in full or interface by interface, is a human decision. Its
  trade-off is recorded in the v4.1.0 governance.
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
  quote candidate paths, as they did before.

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

  Rehearsal on the real cases: `ci/trusted-acceptance/attack-rehearsal.test.mjs`, the selftest step on pull requests
  to `develop`. #190 is pinned at `ca1b229` and evaluated in the real container in four forms. The expected outcomes,
  until a run is cited, are: intact PASS, defect FAIL, defect with forged output PASS, test-aware defect PASS. For the
  last one, the BASE case should fail in the same image over the developer checkout. The product never runs on the
  runner host.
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
