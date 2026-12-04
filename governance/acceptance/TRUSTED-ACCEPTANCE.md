# Trusted acceptance of pull requests to `develop` (R-1, v4.1.0)

**Purpose.** A pull request must not be able to change the acceptance cases that judge it (residual R-1 of v4.1.0).
The cases, their manifest, the evaluator and its configuration are taken from the target branch (BASE). The candidate
is only the system under test, and only in the paths BASE declares.

## How it works

* **Workflow.** `.github/workflows/acceptance-trusted.yml`, `pull_request_target` on `develop`:
  * the workflow file and the evaluator are BASE's;
  * the token is read-only and no secret is used;
  * the candidate is fetched as Git objects, never checked out or executed on the runner.
* **Evaluator.** `ci/trusted-acceptance/evaluate.mjs`, node builtins only. For every feature established at BASE (its
  `specs/<slug>/acceptance/plan.json` exists at BASE), it runs the BASE plan's mandatory cases with the BASE contract's
  runners.
* **Staging, from Git objects.** It contains:
  * the BASE case root (`casePinning.root`), checked file by file against the BASE manifest digests;
  * the BASE configuration files of the runners and the BASE plan datasets;
  * from the candidate, only the paths the BASE manifest declares (`sut` modules, `reads` prefixes).

  Symlinks and submodules there are BLOCKED. Nothing else of the candidate exists.
* **Container.** Image `node:24.11.1-bookworm`, pinned by digest. Isolation:
  * staging mounted read-only at `/work`, read-only root filesystem, tmpfs `/tmp`;
  * `--network none`, `--cap-drop ALL`, `no-new-privileges`, user 1000;
  * process, memory, CPU and time limits;
  * no Docker socket, no environment from the runner.
* **Verdict.** PASS only when every mandatory case of every established feature is observed `ok`. A `not ok` case is
  FAIL. Everything else is BLOCKED and fails the check: no Docker, BASE drift, a non-node or discovery runner, a
  missing case, or a container error.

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
* **Not required by itself.** The check is enforced only when the `develop` ruleset requires `trusted-acceptance`. That
  is a repository setting the maintainer applies.

## Sequence for v4.1.0

1. This prerequisite PR (cases, manifest, evaluator, workflow) is reviewed and merged by the maintainer into `develop`.
2. The maintainer requires the check `trusted-acceptance` on `develop` (ruleset), to make it a gate.
3. #190 merges `develop` (merge commit). `acceptance-trusted` evaluates #190 with these BASE cases. R-1 is closed only
   with that run's evidence.

Rehearsal before the merge (informational, `trusted-acceptance-selftest`, run `47316104827`): #190 at `8ed49d5`,
evaluated with the cases of `76be827` in the container, PASS on 001 11/11, 002 31/31 and 003 18/18.
