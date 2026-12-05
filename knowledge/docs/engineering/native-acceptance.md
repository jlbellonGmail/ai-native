# Native Acceptance (v4.1.0 candidate)

Status: candidate, not released. This page describes the code on the v4.1.0 candidate branch; it makes no release claim.

Native Acceptance makes acceptance a mandatory, automatic phase of every SDD feature that declares acceptance
criteria. The developer does not ask for it: `/sdd-spec` writes `AC-n` criteria, `/sdd-tasks` emits the acceptance
task, and `/sdd-implement-all` runs the feature-level acceptance stage after the task loop and before the review loop.
Specs: `specs/001-dependency-graph`, `specs/002-native-acceptance`, `specs/003-acceptance-integration`.

## Architecture

| Piece | File | Role |
|---|---|---|
| Dependency manifest | `acceptance/dependency-manifest.json` (project-owned), `contracts/dependency-manifest.schema.json` | modules, public contracts, explicit dependencies |
| Graph and impact | `runtime/acceptance/{manifest,graph,impact}.mjs` | deterministic resolution; public-contract change declarations verified by commit + path + SHA-256 |
| Validation contract | `acceptance/validation-contract.json`, `contracts/acceptance-validation-contract.schema.json` | the only runners that may execute: fixed executable, argv, cwd, format, timeout, isolation tier, env allowlist, non-SUT paths |
| Acceptance plan | `specs/<slug>/acceptance/plan.json`, `contracts/acceptance-plan.schema.json` | written by the Builder; judged by `runtime/acceptance/plan.mjs` |
| Runner | `runtime/acceptance/runner.mjs` | shell-free spawn, minimal env, timeout with process-tree kill, bounded output; tiers `restricted` (not isolated), `node-permission`, `container` |
| Results | `runtime/acceptance/results-parser.mjs`, `result.mjs` | observed case IDs from TAP 13 / JUnit / node test output; six statuses mapped fail-closed to `result.mjs` |
| Evidence | `runtime/acceptance/evidence.mjs` | input fingerprint, hash-chained ledger in `<git-common-dir>/ai-native/acceptance/<slug>/ledger.jsonl` |
| Feature stage | `runtime/acceptance/feature.mjs` | platform-owned run + status read back from the ledger only |
| Downgrade detector | `runtime/acceptance/downgrade.mjs`, `runtime/policy/hitl.mjs` | BASE vs candidate data diff; forces `human_gate: required` |
| Trusted verdict | `runtime/acceptance/verdict.mjs`, `.github/workflows/merge-gate.yml` (`acceptance-analyze`), `runtime/gates/merge-gate.mjs` | candidate read as Git objects by a secret-free job; the existing trust-App publisher folds the verdict into the merge decision |
| Consumer L3 acceptance | `.github/workflows/l3-consumer.yml`, `runtime/consumer/acceptance-gate.mjs` | closure, analysis and decision jobs from the consumer's BASE-lock platform; consumer-owned human Environment |
| GI reference pilot | `.github/workflows/acceptance-pilot.yml`, `evaluation/pilot-gi/` | disposable pinned copy of gi-common-reference, real PostgreSQL, two runs |
| CI closure | `runtime/acceptance/ci-closure.mjs`, `ci.yml` job `acceptance-closure` | raw runner output of the evaluated commit; the trusted analyzer derives the result |
| Manual and traceability | `runtime/acceptance/manual.mjs`, `knowledge/sdd/templates/acceptance-manual-template.md` | manual rendered from plan + contract, parity check, traceability report |
| Upgrade matrix | `contracts/upgrade-matrix.json`, `runtime/bootstrap/upgrade-matrix.mjs` | exact admitted sources for the v4.1 line; legacy cutoff writer |

## Commands (existing dispatcher, no new slash command)

```text
node .ai-native/ai-native.mjs sdd acceptance plan <slug>                 check the plan (writes a skeleton only when absent)
node .ai-native/ai-native.mjs sdd acceptance manual <slug>               render MANUAL.md and check parity
node .ai-native/ai-native.mjs sdd acceptance run <slug> --base <ref>     platform-owned run; ledger in the git dir
node .ai-native/ai-native.mjs sdd acceptance status <slug> --base <ref>  status at this revision, from the ledger only
node .ai-native/ai-native.mjs sdd validate <slug> --level full           fails a non-legacy feature without criteria
```

## Statuses and gates

`PASS`, `FAIL`, `BLOCKED`, `STALE`, `NOT_RUN`, `NOT_APPLICABLE`. Only `PASS` and an approved or structural
`NOT_APPLICABLE` are non-blocking. `FAIL` maps to `FAIL`; `BLOCKED`, `STALE`, `NOT_RUN` map to `ERROR`.

- Zero observed cases, a missing, skipped or unknown case ID: `BLOCKED`, whatever the exit code (`node -e 0` cannot pass).
- Evidence of another revision: `STALE`. A changed path covered by no case input and not in the non-SUT class: `BLOCKED`.
- An edited, truncated or reordered ledger: `BLOCKED`. Worktree reports are renderings, never evidence.
- A `NOT_APPLICABLE` category or feature, or a DOWNGRADE, is `PENDING_APPROVAL`: tasks still complete, the feature
  acceptance stays `BLOCKED`, `implement-all`, the review outcome and the Coordinator return `NEEDS_HUMAN_DECISION`.
- `sdd review validate --command ...` runs never count toward acceptance.

## Activation and migration

A feature is REQUIRED when its spec has `AC-n` criteria, NOT_APPLICABLE only through `acceptance: not-applicable` plus
`acceptance-justification:` citing requirements (pending human approval), LEGACY when listed in
`acceptance/legacy-cutoff.json`, and otherwise BLOCKED at closure (`sdd validate --level normal` keeps the v4.0.2 warning).
The upgrade to the v4.1 line admits exactly v4.0.1, v4.0.2, v3.4.2 and v3.4.3 (v3.4.x reports the MAJOR crossing),
rejects any other source before writing, records the legacy cutoff, and rolls back byte for byte on failure.
A consumer without a validation contract gets `BLOCKED` with an actionable diagnostic; nothing is created silently.

## Trusted verdict path (002 RF-25, RF-31, RF-35)

- **Factory.** `merge-gate.yml` (pull_request_target to `main`, BASE code) runs `acceptance-analyze`: read-only
  token, no secret, no Environment; the PR head is fetched as Git objects only; it waits (bounded) for the
  registered `ci.yml` pull_request run of the exact head SHA, downloads its raw `acceptance-closure` artifact and
  the closure job's log as data, and runs `runtime/acceptance/verdict.mjs`. The existing trust-App holders
  (`merge-gate`, `finalize`) read ONLY that verdict JSON (bounded, no symlink, schema and head SHA checked), fold
  it into the merge decision (`governance/gates/gates.json` `acceptanceGovernance.required`) and publish
  `ai-native/acceptance-governance`. No third key holder exists. `NEEDS_HUMAN` clears only with the
  `ai-native-human-review` Environment approval of that run by a `governance.humanMergers` login, recorded with
  run id, reviewer, time, head SHA and findings digest; `FAIL` and `BLOCKED` never clear.
- **Approval bound to the verdict (R-4).** An Environment approval approves a job, not a verdict. The comment of
  the approval must therefore contain the exact token
  `AI-NATIVE-APPROVE repo=<owner/repo> run=<id> attempt=<n> head=<sha> verdict=sha256:<hex>` that the run prints
  (factory: the pending `ai-native/acceptance-governance` check summary; consumers: the `acceptance-analyze` step
  summary). Exactly one record of that Environment in the run may carry it, and it must be `approved`. BLOCKED: a
  missing token; a token of another repository, run, head or verdict, or of a later attempt; a malformed binding;
  two records carrying the token; a verdict from another attempt (partial re-run). A token of an earlier attempt of
  the same run is ignored, so after a full re-run the new token can be approved
  (`runtime/acceptance/approval-binding.mjs`). The evidence names the approver of that record. A rejected, failed
  or timed-out review is published as BLOCKED. A cancelled run, or a failed publication, can leave the check pending:
  never success, so the merge stays blocked until a new run. This binds what was approved, not who could
  approve: while the agent session holds the human's GitHub credentials (U0 pending), it could post a matching
  approval.
- **Target branch preconditions (R-2, R-3).** The analyze job reads the target branch rules from the API (never
  from the PR). It judges the candidate against the live target tip, not the merge base or an older event `base.sha`.
  It is BLOCKED unless:
  * the head contains the tip;
  * the gate's exact check name is required, from its expected source, by a rule with "Require branches to be up
    to date before merging" (`strict`). For the factory that is `ai-native/merge-gate` from the trust App id pinned
    in the BASE `gates.json` (`mergeGate.appId`), never "any source", another App or GitHub Actions. For a consumer it is this run's own `<caller job> / acceptance-governance` from
    GitHub Actions; another caller job's check does not count.

  An unreadable answer, missing analyzer inputs or an unknown mode is BLOCKED. A consumer `base-ref` that differs
  from the pull request's target fails the gate. The consumer's l3, closure and analysis jobs use one base SHA,
  taken by the l3 job; the analysis is BLOCKED if the live tip has moved since.

  Consumers also need:
  * a `pull_request` rule with `require_code_owner_review`, at least one approval and
    `dismiss_stale_reviews_on_push`, so an owner's approval of one caller edit does not survive a rewrite;
  * a CODEOWNERS file at the target tip that gives owners to the caller workflow, to every other workflow and to a
    new runnable workflow file (`.yml`/`.yaml`) directly under `.github/workflows/`, whatever its name (an unowned
    workflow could post the same required check name). New names are checked structurally, not by sample names: a line WITH owners must cover every file in
    that directory, in one of a closed list of forms (`/.github/workflows/`, `/.github/workflows/*`, `/.github/`,
    `*`, `**` and equivalents; per-extension rules such as `*.yml`, and directory-only wildcard forms such as
    `/.github/workflows/*/`, which match subdirectories, do not count), and no LATER line without owners
    may match a `.yml`/`.yaml` file there (checked conservatively: any wildcard that can reach one counts, and so
    does any pattern the local matcher does not interpret). The file must also stay in a canonical subset the
    gate can verify: printable ASCII, tab and space only; no escape `\`, character range `[ ]` or leading `!`
    (GitHub documents all three as unsupported), no repeated `/`, and `**` only as a whole segment. A file with any
    other line is BLOCKED and not interpreted at all,
    because parity with GitHub's parser cannot be proven for arbitrary text. Under
    the last-match rule the owner of any such file is then that line or a later one with owners. And to every
    CODEOWNERS location (`.github/`, root, `docs/`), so an unowned higher-priority file cannot be added unreviewed.
    The file in use is the first regular file of one successful tree listing (a directory at a higher-priority
    path is skipped); a failed listing, an unreadable file, or a symlink or submodule at the first existing
    location is BLOCKED (never parsed, never a fall-through to a lower-priority file);
  * no error in GitHub's own CODEOWNERS validation of the evaluated tip (an owner without write access is one);
  * an approver who is a required User reviewer of the Environment as the repository settings report it, not only
    a login of the caller's `acceptance-reviewers` input.

  A caller-only edit is `CLOSURE_PRODUCER_CHANGED` even when no feature closes.
- **Cases pinned by BASE (R-1).** Status: **R-1 remains BLOCKED** (`V4.1.0-STATE.md`, "R-1 conclusion"). The pinning
  below is in force and tested, but the in-process run-time provenance is a defense, not a proven guarantee: an
  independent review found channels it does not attribute (timer callbacks, `eval` workers, `package.json` alias
  metadata, some `fs` APIs). The structural fix is a constructed container filesystem (proposed in STATE). The
  candidate is the system under test; the cases that judge it are the BASE's.
  The BASE validation contract fixes the case root, its manifest and the loader:

  ```json
  "casePinning": { "root": "acceptance/cases", "manifest": "acceptance/cases/manifest.json", "loader": "ai-native-case-loader/1" }
  ```

  The manifest (`node runtime/acceptance/case-pinning.mjs --write .`, reviewed and committed; `--check` verifies it)
  lists every file under the root with its sha256, and the SUT modules pinned files may load (`sut`). In the CI
  closure, a feature whose plan exists at BASE is run as follows (`runtime/acceptance/case-pinning.mjs`):
  * the BASE tree under the root must hold exactly the manifest's files, as regular blobs, with exactly its digests
    (otherwise the feature is BLOCKED: there is no fall back to the candidate's cases);
  * the candidate's root is replaced by those BASE bytes, read from Git objects (its edits, deletions and added files
    under the root have no effect). The BASE bytes of the pinned runners' `configFiles` and of the BASE plans'
    dataset files are written too. A symlinked parent of the root is refused. A BASE whose pinning is invalid never
    runs the candidate's cases for an established feature (BLOCKED);
  * the BASE plan's mandatory cases run with the BASE contract's runners, the platform loader
    (`runtime/acceptance/case-loader.mjs`) preloaded through `NODE_OPTIONS`. The loader re-injects itself into node
    children and worker threads whose caller replaces the environment or the worker `execArgv`. The feature is
    classified by the BASE spec and cutoff, so the candidate cannot move it into its own cutoff.

  The loader enforces, for every module node loads (static, dynamic, ESM, CommonJS):
  * a file under the root is loaded only with its BASE digest, so a SUT that rewrites a pinned file during the run is
    caught when the file loads;
  * a pinned file may load only node builtins, other manifest files, or modules the BASE manifest declares in `sut`.
    A helper outside the root, a temp-directory module, a redirected or computed specifier that resolves elsewhere,
    a `data:`/`http:` module or a package is a violation. Paths are compared with their exact case;
  * a module is resolved only from an origin that was itself loaded (a `createRequire` origin naming a file that
    was never loaded is a violation);
  * a node process entry is a pinned file, a declared SUT module, or a file in the temp directory (generated
    fixtures);
  * run-time provenance: every module resolution, file read (`fs`, sync, callback and promise forms, directory listings
    and stat/exists) and process spawn is attributed to the innermost user frame of the real call stack. When that
    frame is a pinned file, the operation may touch only pinned files (digest-verified, also when read as data), the
    BASE configuration and dataset files the producer materialized (digest-verified), declared SUT modules (loads) and
    declared SUT artifact paths (`reads` in the manifest: directory prefixes or files), the temp directory, or paths
    outside the repository. Any other file of the candidate's tree is a violation. A shell started by pinned code is a
    violation (its commands cannot be attributed). This is observation of what actually runs, not static analysis.
    Covered channels: module resolution (a failed one too), `fs` reads in sync, callback, promise and stream forms,
    `copyFile`/`cp`/`openAsBlob`/`readlink`, directory listings (the repository root included) and stat/exists; the
    effective target of a link is checked as well as the given path. Node processes pinned code starts may carry only
    test-runner flags, are counted, and each must record its own loader start (fewer starts than processes: BLOCKED).
    Any other executable pinned code starts must not run in, or be pointed at, the candidate's checkout. A module
    outside the repository (a generated temp entry) may load repository files only if they are pinned or declared SUT;
  * the closure job (`ci.yml`) runs the producer and the loader from BASE (Git objects of the target branch, outside the
    candidate checkout) when BASE has them; the candidate's own copies never produce pinned evidence;
  * a change to anything the BASE pinned cases depend on (the root, a declared `sut` module or `reads` path) selects
    every established pinned feature, in the producer and in the analyzer;
  * pinning needs synchronous module hooks (Node >= 22.15; CI uses 24): an older runtime is BLOCKED with that reason.

  A violation throws and is recorded; the producer marks the runner BLOCKED. A pinning contract also refuses a runner
  whose argv names a script outside the root. The trusted analyzer accepts a pinned feature's output only with:
  * pinning metadata of this BASE SHA, of the BASE manifest digest and of the platform loader;
  * zero violations and at least one loader start;
  * the same fields, start count included, anchored in the producing job log.

  Anything else is BLOCKED. Governance findings (NEEDS_HUMAN):
  * `CASES_NOT_PINNED`: a REQUIRED feature with no plan at BASE; and, project-wide, a BASE with established features
    but no `casePinning`, whichever feature the change selects. Its cases are the candidate's own, so it never closes
    silently. `CASE_PINNING_INVALID`: a BASE whose pinning does not match its manifest. A new feature's cases are first landed through a reviewed
    prerequisite change (they become BASE), then the implementation is judged by them.
  * `CASE_DEFINITION_CHANGED`: a changed path under the pinned root (manifest included), a changed `casePinning`, or
    a changed plan of a BASE-pinned feature. This verdict ran the BASE bytes; the change becomes the next BASE.
  * (a pinned transcript from a loader other than BASE's, the analyzer's own, is BLOCKED, not a finding).
  * `PINNED_CONFIG_DIFFERS`: the candidate changes a configuration file the pinned run took from BASE.

  The early `ci.yml` HITL derivation reports `CASE_DEFINITION_CHANGED` too. Pinning applies to node runners at the
  `restricted` and `node-permission` tiers; a pinned feature with another runner (python, container) is BLOCKED,
  never run unpinned. At those tiers a closure is always `CLOSURE_NOT_ISOLATED` too, so a pinned feature never
  closes PASS without the human decision.

  What pinning guarantees, and what it does not:
  * guaranteed: the PR's edits to the case root, the manifest, the plan, the contract, the runner configuration and
    the plan datasets do not change what this verdict runs; a test-side module outside the declared closure, a
    digest mismatch at load, or an invalid BASE pinning is BLOCKED or NEEDS_HUMAN, never PASS;
  * not guaranteed: the loader, its report file and the child/worker re-injection are in-process controls. Code
    under test runs in the case process as the same OS user and can undo them at run time, patch objects in memory
    or rewrite files. That is active sabotage by the product code, outside what pinning can stop; the human review
    of the product diff (always required at these tiers) is the control;
  * guaranteed since 2026-12-04 (run-time provenance): pinned code that reads undeclared candidate data, loads a
    candidate helper through any API (`createRequire` rooted at a SUT module included) or starts a shell is BLOCKED;
  * the trust boundary is the BASE manifest: `sut` (modules) and `reads` (artifacts) name what of the candidate's tree
    the tests may depend on, as the system under test. That declaration is reviewed when the cases become BASE. A
    pinned case that asks a SUT function to read a file is testing the SUT's output, attributed to the SUT.

  Also enforced: pinned features run before any unpinned one, each from a fresh materialization; a pinning contract
  names its scripts (no bare `--test` discovery); the analyzer accepts pinned transcripts only for node runners at
  the pinnable tiers; BASE configuration and dataset entries must be regular files; deleting the spec or plan of an
  established pinned feature is BLOCKED.
- **Consumers.** The reusable `l3-consumer.yml`, from the platform commit pinned by the consumer's BASE lock, runs
  `acceptance-closure` (its own job, fresh head checkout), `acceptance-analyze` (no product test, candidate as Git
  objects), `acceptance-human` (consumer-owned Environment, input `acceptance-environment`) and
  `acceptance-governance` (`runtime/consumer/acceptance-gate.mjs`). The consumer requires
  `l3 / acceptance-governance`. `NEEDS_HUMAN` clears only with an approval record of that Environment in this run
  by a login of `acceptance-reviewers` (type User, not the PR author); a job result alone, an Environment without
  reviewers or no reviewers configured is BLOCKED. Limit: the whole pipeline runs inside the consumer PR's own
  `pull_request` workflow, so a PR that replaces its caller workflow with a job of the same name runs no platform
  code at all. In consumers RF-25 is therefore enforced only together with a required human review of
  `.github/**` changes (CODEOWNERS plus the consumer ruleset); without it, consumer acceptance governance is
  advisory against a hostile PR author, and is reported as such (BLOCKED for the guarantee, not PASS).
- **Closure derivation.** The analyzer re-parses the raw bytes against the head's plan and contract, re-judges the
  plan (AC coverage, matrix, dataset bytes), requires the recorded tier to equal the contract's and meet every
  case minimum, requires every criterion to have a mandatory case labelled rejection-expecting (RF-32 at merge: a
  seeded-failure history is not verifiable from one commit's closure; the label is checked, whether the case
  really can fail is the review's job), checks the producing run (workflow path,
  `pull_request`, head SHA). When the producer (`ci.yml` plus the imports of `ci-closure.mjs`, or the consumer's
  caller workflow) differs from BASE, the artifact was produced by candidate code: the closure is still derived
  (FAIL stays FAIL, missing or unanchored output stays BLOCKED) and each changed producer file is the governance
  finding `CLOSURE_PRODUCER_CHANGED`, so a PASS can only close through the human Environment approval.
- **Candidate code next to the closure.** Each runner's output digest is written to the producing job's log from
  memory before anything reaches disk (`ACCEPTANCE_RAW_DIGEST`); the analyzer requires exactly one matching anchor
  per runner, so a process rewriting the artifact after a runner finished, or writing to the log, yields BLOCKED.
  A runner's process group is killed when it exits (POSIX), and the tree on timeout (both OSes). What anchors do
  not prevent: candidate code of one runner modifying files a later runner loads, before that runner starts. Only
  the `container` tier isolates runners from each other and from the job, so a closure whose runners did not all
  run at `container` adds the governance finding `CLOSURE_NOT_ISOLATED` (NEEDS_HUMAN): it never closes silently.
- **Selection.** A changed feature is one with a changed `specs/<slug>/` path, or any feature whose plan (at BASE or
  at the head) declares a changed path among its case inputs; a code-only change re-runs those features and is
  never PASS without their closure.
- **Impact.** The BASE dependency graph and the head graph are analysed together: deleting the manifest, a module,
  a public contract or an edge never drops a BASE obligation and is itself a DOWNGRADE; an affected consumer
  module with no plan is BLOCKED.
- **Configuration (002 RF-17/RF-18).** A runner declares `configFiles` (non-secret repository files, fingerprinted
  by content and counted as inputs) and `envValues` (allowlisted non-secret names whose values are fingerprinted).
  Secret-like files or names are refused; an unreadable one is BLOCKED; dropping one is `CONFIG_INPUT_REMOVED`.

## Own acceptance of specs 001-003 and the GI pilot

- `acceptance/validation-contract.json` and `specs/00{1,2,3}-*/acceptance/plan.json` (generated by
  `acceptance/cases/generate-plans.cjs`) with the cases in `acceptance/cases/` (TAP, named by case ID, exercising
  the real modules; 003 I-16 runs the per-source upgrade tests). Their declared inputs are the whole platform tree:
  conservative for STALE and for selection (any platform change re-runs them). The per-feature uncovered-path
  check (002 RF-30) is therefore not vacuous: it fires on a changed path outside that tree and outside the non-SUT
  class. Against `main` it found `governance/SESSION-CONTEXT.md` (audit V-65 at `877fb9c`), now a single named
  non-SUT Markdown file (a widening of the class, `NON_SUT_CLASS_WIDENED`: human gate). A PLATFORM audit report
  committed under `.audit/reports/` after the audited SHA is such a path as well (RF-34 does not admit `.audit/`),
  so the own acceptance is measured at the audited SHA, before the report commit. The check belongs to the local
  circuit view (`sdd acceptance run|status`); the trusted merge verdict selects features by case inputs and does
  not re-apply it (audit S-58): there, a changed path outside every case input selects no feature, and a selected
  feature closes on its CI cases. The runners are `restricted`, so their merge closure
  always carries `CLOSURE_NOT_ISOLATED` for the human. I-15 validates the pilot definition; the PostgreSQL
  execution itself is the `acceptance-pilot` workflow's evidence.
- The GI PostgreSQL reference pilot (003 RF-6, RF-14 to RF-17) runs in `acceptance-pilot.yml` on a disposable clone
  of `gi-common-reference` at a pinned SHA with the remote removed; the overlay (`evaluation/pilot-gi/`) is
  committed only inside the copy. PostgreSQL comes from a pinned `postgres:16-alpine` digest through GI's own
  testcontainers fixtures; the platform stage runs twice and must PASS identically. Evidence classes: real
  PostgreSQL integration, simulated (`test_sim_*`), API in-process through FastAPI TestClient; nothing is labelled
  HTTP-socket end-to-end. Its result is recorded in `governance/execution/current/V4.1.0-PILOT-EVIDENCE.md`.

## Limits of this candidate (honest state)

- Human configuration outside the repository is still required: the `ai-native-human-review` Environment with the
  human as only required reviewer, `ai-native-trust` restricted to `main`, the `main` ruleset requiring
  `ai-native/merge-gate` from the trust App, and human/agent identity separation (U0).
- **Bootstrap.** `merge-gate.yml` runs on `pull_request_target`, i.e. the BASE copy of the workflow. The v4.1.0
  release PR itself is therefore judged by the v4.0.2 merge-gate (no acceptance verdict), and once v4.1.0 is on
  `main`, a PR that changes the closure producer (`ci.yml`, `ci-closure.mjs` and its imports) carries
  `CLOSURE_PRODUCER_CHANGED` and needs the human Environment approval. From the merge commit on, every PR event to `main` (opened,
  synchronize, reopened, ready_for_review) runs the v4.1.0 gate, including PRs opened before the merge once they
  are updated (strict required checks). The acceptance verdict only binds where `merge-gate.yml` runs: PRs to `main`. RF-25 asks for it on every protected target
  branch; for `develop` it is BLOCKED (no trusted verdict is posted there; the `ci.yml` closure is early feedback
  only), pending a human decision to run the gate on `develop` too.
- A consumer must make `l3 / acceptance-governance` required and own a human Environment; otherwise its acceptance
  governance is not enforced (BLOCKED without the Environment, unenforced without the required check).
  The Environment and the reviewer logins are inputs of the consumer's caller workflow at the PR head (fifth review
  R5-4). Since R-3 the approver must also be a required reviewer of that Environment in the repository settings,
  and the gate is BLOCKED unless the target branch requires code-owner review and CODEOWNERS owns the caller
  workflow. What stays outside the platform's reach: a PR that replaces the caller with a job of the same name runs
  no platform code, so only that code-owner review stops it; ruleset bypass actors and whether the code owners are
  independent humans cannot be read with a read-only token.
- A PR to `main` that deletes a REQUIRED feature (its spec or plan) is BLOCKED with no human path (`verdict.mjs`,
  deriveClosure); so is a full revert of v4.1.0, which also removes the `acceptance-closure` job. Recovery is a
  forward fix that keeps specs 001-003, the contract, the plans and the closure job (fifth review R5-1, R5-7).
- A case's own code decides its own result: the platform verifies that the declared cases ran, were observed,
  can fail (a rejection-expecting case per criterion) and, for a BASE-pinned feature, ran the BASE bytes of the whole
  test side (R-1), but it cannot prove that a test asserts what its name says. That remains the review of the case
  change (`CASE_DEFINITION_CHANGED`, `CASES_NOT_PINNED`). Code under test runs in the case's process: it can still
  patch objects in memory (an assertion module, the runner's output) or rewrite a pinned data file that is read
  rather than loaded. Pinning stops the PR from editing its cases; it does not isolate the SUT from the case process.
  No isolation tier separates the SUT from the case process that imports it: the review of the product diff is the
  control for in-process tampering (a real limit, stated in STATE).
- `restricted` is labelled not isolated; `node-permission` only where the runtime supports it; `container` needs a
  container runtime and is BLOCKED without one (no fallback). `loopback` service networks are refused.
- The local acceptance ledger is a keyless hash chain: anything with the developer's OS rights can append a
  chain-valid entry. It is circuit evidence for `implement-all` and the review packet only; merge closure never
  reads it.
- On Windows an orphan whose parent already exited is not reachable by `taskkill /T` (POSIX kills the group).
- Fork PRs: GitHub leaves `pull_requests` empty on workflow runs from forks, so `acceptance-analyze` finds no CI
  run of the PR, waits its full bound (45 min) and reports BLOCKED (fail closed, at an availability cost).
- `implementAll` runs the stage only when the caller passes `feature`; the Coordinator refuses a Feature without it.
