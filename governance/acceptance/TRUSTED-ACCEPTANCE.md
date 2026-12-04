# Trusted acceptance of pull requests to `develop` (R-1, v4.1.0)

**Purpose.** A pull request must not be able to change the acceptance cases that judge it (residual R-1 of v4.1.0).
The cases, their manifest, the evaluator and its configuration are taken from the target branch (BASE). The candidate
is only the system under test, and only in the paths BASE declares.

## How it works

* **Workflow.** `.github/workflows/acceptance-trusted.yml`, `pull_request_target` on `develop`:
  * it runs on `opened`, `synchronize`, `reopened`, `ready_for_review` and `edited`. A retarget to `develop` arrives
    as `edited` with the head unchanged. Every edit re-runs the full evaluation: a skipped job would post a check that
    counts as passing;
  * the workflow file and the evaluator are BASE's;
  * the token is read-only and no secret is used;
  * the candidate is fetched as Git objects, never checked out or executed on the runner.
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
* **Check identity (open, needs a repository setting).** A required check is matched by name and app. Every workflow
  job is a "GitHub Actions" check, so a pull request that adds a workflow with a job named `trusted-acceptance` can
  post a passing check of that name. Today the `develop` ruleset requires no approval and no code-owner review. Two
  ways to make the identity hold:
  * require a code-owner review on `develop`, with CODEOWNERS owning `.github/workflows/`, so that such a workflow
    cannot merge unreviewed. The verdict names every workflow file the candidate changes, to help the review;
  * or publish the verdict under a distinct App identity, as `main` does. That uses an App secret: an authorization
    decision.
* **Freshness.** The `develop` ruleset is not strict: a verdict computed on an older BASE stays green after `develop`
  moves. `strict_required_status_checks_policy: true` closes it.
* **Rollout order.** Requiring the check before #190 merges would block every other `develop` pull request whose head
  lacks the runtime the cases import. Require it after #190 is merged, or accept that block.
* **Not required by itself.** The check is enforced only when the `develop` ruleset requires `trusted-acceptance`. That
  is a repository setting the maintainer applies.

## Sequence for v4.1.0

1. This prerequisite PR (cases, manifest, evaluator, workflow) is reviewed and merged by the maintainer into `develop`.
2. #190 merges `develop` (merge commit). `acceptance-trusted` (from BASE) evaluates #190 with these BASE cases. R-1 can
   be closed only with that run's evidence and with the check identity settled.
3. The maintainer makes the gate binding on `develop`: required check `trusted-acceptance`, strict, and code-owner review
   over `.github/workflows/` (or a distinct App identity).

Rehearsal before the merge (informational, `trusted-acceptance-selftest`, run `47316104827`): #190 at `8ed49d5`,
evaluated with the cases of `76be827` in the container, PASS on 001 11/11, 002 31/31 and 003 18/18.
