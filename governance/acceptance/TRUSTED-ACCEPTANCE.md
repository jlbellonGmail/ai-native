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
  error. The verdict artifact is written in every case. Once the staging is built, the verdict also carries the review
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

  The container stops file and network dependencies, not these. A process boundary between the cases and the product
  would stop the first class only. It would mean rewriting the 60 cases and their two support suites into an
  observation part and a judgment part. The second class costs the same few lines and passes any acceptance run,
  because the cases see correct behavior. So that rewrite is not done: it would not change what a PASS can claim
  against adversarial product code. This is not hardening of the case process either: an attacker who reaches the
  inspector, V8 flags or `process` internals defeats any in-process control.
* **The review surface.** The control for both classes is the human review of the product code that ran. The verdict
  makes that code explicit. `reviewSurface` lists every candidate file under the declared `sut` and `reads` paths that
  differs from BASE: added, modified (content or mode) and removed. The evaluator computes it from Git objects, outside
  the container, so the candidate cannot shape it. Its first note, which the check summary shows, gives the counts and
  the first paths. When the list is empty, no code of the pull request ran inside the case process. A PASS then cannot
  come from the pull request's code.
  A PASS with a non-empty surface holds only together with the review of those files. For a pull request that brings a
  whole product, as #190 does for v4.1.0, the surface is that product.

  Tests (`ci/trusted-acceptance/evaluate.test.mjs`):
  * the surface itself;
  * both classes with a stand-in runner and in the real container.

  Rehearsal on the real cases: `ci/trusted-acceptance/attack-rehearsal.test.mjs`, the selftest step on pull requests
  to `develop`. #190 is evaluated in the real container in four forms: intact PASS, defect FAIL, defect with forged
  output PASS, test-aware defect PASS.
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
