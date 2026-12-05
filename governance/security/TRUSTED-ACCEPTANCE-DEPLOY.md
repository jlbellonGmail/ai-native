# Deploying the trusted acceptance evaluator for `develop` (R-1, v4.1.0)

**Status:** prepared, not active. R-1 stays **BLOCKED** until two things exist: the official run on #190 (its head,
against the current `develop`), and a verified identity and freshness for the check. A prepared pull request or a green
rehearsal does not close it.

GitHub's default policy also blocks `pull_request_target` in this repository today (section below). That stops these
gates and the existing `main` gates.

## Why the caller is on `main`

GitHub runs `pull_request_target` with the workflow file and checkout of the repository's **default branch** (`main`),
whatever branch the pull request targets ([changelog 2025-11-07][chg]; [securely using pull_request_target][prt]).
#194 puts `.github/workflows/acceptance-trusted.yml` in `develop`, and GitHub never runs that copy. So merging #194 alone
does not evaluate #190. The caller has to be on `main`.

The evaluator, the cases, the manifest and their configuration stay in `develop`. They come from #194
(`ci/trusted-acceptance/evaluate.mjs`, `acceptance/**`, `specs/**`), and each run uses **the exact `develop` commit of
the event** (`pull_request.base.sha`).

## What runs

`.github/workflows/acceptance-trusted.yml` listens to `pull_request_target` on `develop`, with the types `opened`,
`synchronize`, `reopened`, `ready_for_review` and `edited`. `edited` is what GitHub sends for a retarget, where the base
changes and the head does not. It has two jobs.

| Job | Credentials | What it does |
|---|---|---|
| `evaluate` | read-only `GITHUB_TOKEN`; no Environment, no App key | Checks out `develop` at the event BASE, clean. Fetches the candidate as Git objects. Runs `node caller/runtime/gates/trusted-acceptance.mjs run`, which runs **the BASE evaluator**. The candidate code runs only inside that evaluator's container. |
| `publish` | Environment `ai-native-trust` (restricted to `main`); App token `checks: write` only | Never fetches, checks out or runs the candidate. Reads the verdict as data, re-reads the live pull request and `develop`, and posts `ai-native/trusted-acceptance` on the evaluated head SHA as the `ai-native-trust` App. |

The evaluator's container is digest-pinned `node:24.11.1-bookworm`. Its isolation:

* staging mounted read-only, read-only root filesystem;
* `--network none`, all capabilities dropped, user 1000;
* no Docker socket and no environment.

The publisher's decision is in `runtime/gates/trusted-acceptance.mjs`, `decidePublication`.

| Situation | Result |
|---|---|
| The head moved after the event | nothing published; the newer event evaluates the new head |
| PR closed, or retargeted away from `develop` | nothing published |
| `develop` has no evaluator: today, before #194 | **failure** `TRUSTED_ACCEPTANCE_BLOCKED_BASE_WITHOUT_EVALUATOR`, with the cause |
| Missing or mismatched verdict, BLOCKED, FAIL | **failure** |
| PASS, but `develop` moved since the event | **failure** `BASE_MOVED` |
| PASS, but the head does not contain the evaluated BASE | **failure** `BASE_NOT_IN_HEAD` |
| PASS, same head, BASE still the tip and contained in the head | **success** |

It never publishes `neutral`, because branch protection counts it as passing. The check carries the BASE SHA as
`external_id`, and the summary lists the live head and tip.

* **Bound to its run.** The verdict artifact is named after the run attempt (`trusted-acceptance-verdict-attempt-N`),
  and the verdict records the run id and attempt. The publisher rejects a verdict from another run or attempt as
  `VERDICT_MISMATCH`. A PASS also requires the `evaluate` job to have ended `success`.
  A partial re-run ("Re-run failed jobs") that repeats only `publish` finds no artifact for the new attempt and
  publishes `VERDICT_MISSING`. Re-run all jobs instead.
* **A success is never posted directly.** The check is created `in_progress`, which does not pass. The publisher then
  re-reads the pull request and `develop`, and only after that completes the check:
  * `success` if nothing changed;
  * `failure` (`TRUSTED_ACCEPTANCE_CHANGED_DURING_PUBLICATION_<code>`) if something did.

  If the re-read, the completion or the job fails or is cancelled, the check stays `in_progress`, and a required check
  never accepts that. A failure is posted completed at once.

**Stated limit, inherited from the evaluator (#194).** The cases import the system under test, so candidate code runs
inside the case process, in the container. It can tamper with that process and forge the TAP output and exit status.
That would produce an App-authored success. The container stops file and network dependencies, not this. The control
is the human review of the product diff. See `governance/acceptance/TRUSTED-ACCEPTANCE.md` in #194, section "Limits".
This deployment does not change it.

## Identity of the check

* **Producer.** Only the `ai-native-trust` App posts the check. Its key lives only in the Environment `ai-native-trust`,
  whose deployment branch is `main` (`governance/security/SECRETS-BOUNDARY.md`). A workflow added by a pull request to
  `develop` runs under the PR ref and cannot get that key. Its jobs are `github-actions` checks (integration 15368).
* **Reserved name.** `ai-native/trusted-acceptance` is in `governance/gates/gates.json` `reservedCheckNames`. The
  trust-gate fails any pull request to `main` whose workflows name it.
* **Pending (ruleset, human).** The `develop` ruleset must require the check **pinned to the App**: integration
  5170488, the id of `ai-native-trust` on `ai-native/trust-gate` today. Until then the check is advisory.
* **No code-owner path.** CODEOWNERS names one maintainer, who authors both PRs, and GitHub does not let anyone approve
  their own pull request. Code-owner review cannot be the identity control here; the App pin is.

## Freshness

| When | What holds |
|---|---|
| At publication | Read before creating the check and read again before completing it. Both reads require: the evaluated head is the live PR head, the evaluated BASE is the live `develop` tip (`git/ref/heads/develop`), and the BASE is an ancestor of the head (`compare` = `ahead`/`identical`). Each read is several API requests, not an atomic snapshot. A change after the last read, including one between its requests, is a post-publication change (next rows). The publication step does not close that window; strict and merge-only do. |
| At merge, with only the App pin | **Not closed.** If `develop` moves after publication, the old success stays on the same head. |
| At merge, plus `strict_required_status_checks_policy: true` | The head must contain the current `develop` tip, so an update is a new head and a new evaluation. **Remaining gap:** `develop` can advance to a commit the head already contains (a squash or rebase merge of shared commits, or stacked branches). Then strict is satisfied while the check was computed against the older BASE. |
| Plus `allowed_merge_methods: ["merge"]` on `develop` | Every new `develop` tip is a fresh merge commit that no other head contains. The ruleset forbids direct pushes and has no bypass actors. This closes the gap above. **This reasoning is not verified live:** it needs the ruleset change and a real run. |

One more assumption is unverified: that `pull_request.base.sha` in a `synchronize` event is the base tip at that time.
If it is stale, the publisher fails closed with `BASE_MOVED`, never a false success. Step 6 below checks it.

## The `pull_request_target` default block (public repositories)

GitHub blocks `pull_request_target` by default in affected public repositories that have no Actions event policy.
Enforcement started on 2026-12-02 ([prt]).

**This repository is blocked: verified on 2026-12-05.**

* `GET /repos/jlbellonGmail/ai-native/actions/policies?has_parents=true` returned `{"total_count":0}`, so no event
  policy exists.
* The pull request that adds this file (#195, head `5257f2d`) triggered trust-gate (run `47475663325`) and merge-gate
  (run `47475664535`). Both ended in `startup_failure`, with no jobs. The run annotation says: "GitHub restricts
  `pull_request_target` on public repositories by default. To allow the event trigger, configure an Actions policy."
  The previous runs of those unchanged files, on 2026-11-24, succeeded.

**Consequence.** No `pull_request_target` workflow starts:

* not the existing `main` gates. The `main` ruleset requires their checks, so no pull request to `main` can merge,
  #195 included;
* not this evaluator.

**Unblocking is a human authorization:** an Actions policy, which the rules of this task leave to the maintainer. A
narrow proposal limits it to the four workflows that use `pull_request_target`:

```sh
gh api -X POST repos/jlbellonGmail/ai-native/actions/policies --input - <<'JSON'
{"name": "allow pull_request_target for the trust gates", "enforcement": "active",
 "conditions": {"workflow_path": {"include": [".github/workflows/trust-gate.yml", ".github/workflows/merge-gate.yml",
   ".github/workflows/post-merge.yml", ".github/workflows/acceptance-trusted.yml"], "exclude": []}},
 "rules": [{"type": "restrict_action_events", "parameters": {"allowed_events": ["pull_request_target"]}}]}
JSON
```

Those four workflows use only `pull_request_target`. The other workflows use `pull_request`, `push`, `schedule`,
`workflow_call` and `workflow_dispatch`, and fall outside this condition. The documentation does not state how
`workflow_path` matches. **Verify the policy** by re-triggering #195 (push, or close and reopen) and checking that
trust-gate and merge-gate start.

## Tests

| Where | What |
|---|---|
| `runtime/gates/trusted-acceptance.test.mjs` (CI `validators`, every OS) | A BASE without the evaluator is BLOCKED and nothing runs. A misplaced or dirty BASE checkout, a head that is not fetched, and an evaluator that leaves no or a mismatched verdict are BLOCKED. Publication matrix: head moved, BASE moved, BASE not in the head, retarget without a head change, retarget away, closed PR, FAIL/BLOCKED/missing verdict. `publish` reads with the read-only token, posts only with the App token, and verifies the author App. Workflow shape. The repository's own secret-exposure and reserved-name gates. |
| `trusted-acceptance-deploy-selftest` (real Docker, `pull_request` to `main`) | `develop` as it is: BLOCKED `BASE_WITHOUT_EVALUATOR`. **Simulated** with local merge commits: #194 merged into `develop`, then #190 merges that `develop`. The real evaluator and container give PASS, and the decision is success. `develop` moving: `BASE_MOVED`. Head moved: nothing. #190 not updated: never success. |
| Only after the Actions policy and the human merge | The real `pull_request_target` event on `main`; the Environment and App token; the check posted on #190's head and pinned by the ruleset; the real `synchronize` and `edited` payloads; the post-publication re-check against the real API. |

## Human steps, in order, and what to verify after each

0. **Allow `pull_request_target`** with an Actions policy (section above). Verify by re-triggering this PR: trust-gate
   and merge-gate must start, not end in `startup_failure`.
1. **Merge this PR into `main`** (trust-gate neutral → human review, then merge-gate).
2. **Before merging #194, align its copy of the workflow.** Either delete `.github/workflows/acceptance-trusted.yml` from
   `develop`, or make it identical to `main`'s. GitHub never runs that copy, and a later release merge would otherwise
   overwrite `main`'s file. #194's `evaluate.test.mjs` asserts that file's shape and needs the same change. This is
   pending: it changes #194.
3. **Merge #194 into `develop`.** Every open PR to `develop` re-evaluates on its next event.
4. **Update #190 with `develop`** (merge commit), and mark it ready if that is the decision. The `synchronize` runs
   `acceptance-trusted` from `main`. Verify:
   * the run used `develop` at the new tip;
   * `ai-native/trusted-acceptance` on #190's head is authored by `ai-native-trust` (5170488);
   * the summary shows `BASE contained in head: true`;
   * the verdict artifact is PASS for 001/002/003.
5. **Ruleset `ai-native-develop`.** Add `{"context": "ai-native/trusted-acceptance", "integration_id": 5170488}` to
   the required status checks, set `strict_required_status_checks_policy: true`, and set
   `allowed_merge_methods: ["merge"]`.
6. **Verify freshness live.** Move `develop` with another PR. #190 must show "out of date". After the update, the new
   head gets a new check whose `external_id` is the new tip. A retarget (`edited`) gives a new check on the same head.

**R-1 can close** only with the run of step 4 on #190's head and the current `develop`, the ruleset of step 5, and the
checks of step 6.

The check does not replace the human review of #190's product diff, which is the control for the inherited in-process
limit (above). None of these steps enforces that review: the maintainer has to record it.

[chg]: https://github.blog/changelog/2025-11-07-actions-pull_request_target-and-environment-branch-protections-changes/
[prt]: https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target
