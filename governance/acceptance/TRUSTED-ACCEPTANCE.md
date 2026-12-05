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
  error. The verdict artifact is written in every case.

A case that depends on an undeclared candidate file fails because the file does not exist in the container, whatever
API it uses. No in-process hook is involved. The candidate's edits to its own copy of the cases, manifest, plans,
contract or configuration change nothing that runs. They are reported as a note, and become BASE only through a
reviewed merge.

## Limits

* **In-process tampering.** The system under test runs inside the case process, because the cases import it. Product
  code can tamper with that process (patch an assertion module, write fake output). The container stops file and
  network dependencies, not this. The human review of the product diff is the control.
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
