---
targetRepo: jlbellonGmail/ai-native
targetCommit: a1e157610836302a04de755e03a8435e6da0a5c2
platform:
  version: v4.1.0-candidate
  commit: a1e157610836302a04de755e03a8435e6da0a5c2
auditMethod: "1.2"
profile: PLATFORM
tool:
  name: Codex scoped evidence reassessment
  model: GPT
date: "2026-12-24T14:37:47.921Z"
scope: "Prior e2a525f evidence plus the six-file policy delta merged in a1e1576; selective review, low confidence"
score: 77
isMergeGate: false
---

# PLATFORM 1.2 - v4.1.0 candidate a1e1576

**77/100, low confidence. Normal release-gate FAIL.** This is a scoped reassessment by the current agent using the previous report's evidence and a review of the policy delta. It does not establish independent human audit or certify a release. The source report for e2a525f and its evidence are historical; the following assessment does not attribute their executions to this commit.

## Evidence and limitations

* The historical e2a525f assessment recorded six consolidated BLOCKED acceptance results, despite 11/11, 31/31 and 18/18 individual cases per base. Six paths lack acceptance coverage; three develop classifications and 22 main findings were pending. The candidate retains that product tree apart from the six files of #206. R-1 remains open, U0 and plan-approval key custody remain pending.
* #206 was merged into the release branch at a1e1576. Its delta adds a release-decision module and tests, changes pretag and release workflow, and adds a policy review workflow and proposal. The normal PLATFORM result is unchanged. Exception use is bounded to this repository, tag, a scoped tree, a valid report scoring at least 77 with score-only failure, the exact #204 merge SHA, and an owner comment after merge bound to the report digest. GitHub read failure denies authorization. The policy permits exceptional publication with residual risks; it does not close R-1 or U0 or validate missing acceptance coverage.
* GitHub workflow metadata for a1e1576 reports CI 51604125581, Release 51604125475, trusted-acceptance-selftest 51604125476 and CodeQL 51604125614 successful. These are PR runs, not post-merge CI or published-asset verification. Publication and pretag are not established by this metadata. Windows validator CI is NOT_RUN.
* The policy tests use simulated GitHub responses. Live owner authorization, control-plane Environment approval, the exact merge SHA and post-merge CI are not verified here. No risk is accepted by this report. Review of the six-file policy delta is selective and performed in the same agent context; independent human review remains required.
* Historical local build and consumer checks support only the e2a525f product evidence. No new full consumer, authenticated advisory inventory, exhaustive semantic review or live bypass/custody verification was performed. Release assets and attestations require verification after publication.

## Findings

F1: Six consolidated acceptances remain BLOCKED in the historical evidence. No authoritative coverage or per-item approval is inferred. F2: R-1 and U0 remain open/pending. F3: Windows validator CI remains NOT_RUN. F4: Consumer, complete semantic review, live settings and supply-chain evidence remain limited. F5: The versioned ruleset reference differs from live settings. F6: The new exception enables publication below the ordinary threshold after exact owner authorization; it introduces a deliberate residual governance risk and requires post-merge verification. The policy's unit tests do not prove real GitHub authorization or publication.

No new independent security certification is claimed. G3 remains not determined for essential verification: the historical consolidated results are BLOCKED. Any applicable ceiling does not improve the score. The 77 score retains the prior criterion levels after considering the limited policy delta; no increase is awarded for a proposed exception. Normal gate failure and the separate owner decision remain visible.

## Scoring matrix

Levels: COMPLETO 100%, MENOR 75%, PARCIAL 50%. Scores are point-in-time judgments from the evidence above; F4 denotes the identified evidence/review limitation rather than a claim the capability is absent. Losses in different criteria identify different impacts, not additional counts of independent defects.

| ID | Max | Level | Points | Evidence and material reduction |
|---|---:|---|---:|---|
| Q1.1 purpose | 3 | COMPLETO | 3 | README and V4.1.0-MINOR define purpose and scope. |
| Q1.2 capabilities | 3 | MENOR | 2.25 | CI and individual acceptance cases observed; complete capability execution unverified (F4). |
| Q1.3 coherence | 3 | MENOR | 2.25 | doc-drift PASS; historical trust text and template/live mismatch (F5). |
| Q1.4 mandatory requirements | 3 | PARCIAL | 1.5 | Six BLOCKED, R-1 and U0 pending (F1/F2). |
| Q2.1 initialization | 3 | MENOR | 2.25 | Documented init and historical E2E; candidate real-consumer run unverified (F4). |
| Q2.2 residuals | 3 | MENOR | 2.25 | Exact local bundle inventory uses allowed paths and excludes tests; content-level residual review remains incomplete (F4). |
| Q2.3 customization | 3 | MENOR | 2.25 | Profiles and consumer inputs documented; real integration not verified (F4). |
| Q2.4 portability | 3 | MENOR | 2.25 | Ubuntu CI and targeted Windows local consumer/shim checks passed; complete Windows validator CI is NOT_RUN (F3). |
| Q3.1 structure | 3 | MENOR | 2.25 | Repository and full delta inventoried; interactions not comprehensively assessed (F4). |
| Q3.2 separation | 3 | MENOR | 2.25 | BASE and split separation observed; R-1 test-aware limit remains (F2). |
| Q3.3 simplicity | 3 | MENOR | 2.25 | No duplicate blob among 263 shipped Git paths; semantic duplication/dead-code review incomplete (F4). |
| Q3.4 evolution | 3 | MENOR | 2.25 | Four source fixtures and upgrade cases observed; full delta maintainability unverified (F4). |
| Q4.1 README | 3 | COMPLETO | 3 | README states purpose, setup, verification and commands. |
| Q4.2 installation | 3 | MENOR | 2.25 | Instructions and historical E2E; candidate consumer not verified (F4). |
| Q4.3 operations | 2 | MENOR | 1.5 | Runbook exists; trust documentation contains historical sequence (F5). |
| Q4.4 contribution | 2 | COMPLETO | 2 | CONTRIBUTING and branch/worktree policy document change, validation and human merge conventions. Pending RF-34 decisions are tracked under Q1.4, not as missing contribution conventions. |
| Q4.5 examples | 2 | COMPLETO | 2 | README has installation/operation examples and a specific failure-code table with actions. |
| Q5.1 controls | 3 | COMPLETO | 3 | Ubuntu CI and structural validators passed. |
| Q5.2 strategy | 3 | PARCIAL | 1.5 | Six paths uncovered; Historical Docker evaluator step succeeded, rehearsal skipped (F1/F2). |
| Q5.3 execution | 4 | PARCIAL | 2 | Individual cases PASS; six consolidated BLOCKED and Windows validators NOT_RUN (F1/F3). |
| Q5.4 regression | 3 | PARCIAL | 1.5 | Pinned split and tests exist; uncovered paths and test-aware limit remain (F1/F2). |
| Q5.5 gates | 3 | MENOR | 2.25 | Local gates retain their results; the new exceptional release decision is separate from the normal gate and requires exact owner authorization. RF-30 merge-time coverage limitation remains (F1/F6). |
| Q6.1 Git | 3 | COMPLETO | 3 | Release branch/worktree and Git policy documented; audited head clean before report. |
| Q6.2 protection | 3 | MENOR | 2.25 | Public check/rules metadata; live bypass completeness unverified and template differs (F4/F5). |
| Q6.3 CI | 3 | MENOR | 2.25 | Ubuntu CI success; user verified the checkout/merge-tree identities; Windows validator CI remains NOT_RUN (F3). |
| Q6.4 versioning | 3 | COMPLETO | 3 | v4.1.0 version and release policy documented; the new exception is tag- and repository-scoped and leaves publication pending. |
| Q6.5 reproducibility | 2 | COMPLETO | 2 | Two builds of exact e2a525f v4.1.0 yielded identical bundle and five companion files, and the bundle digest matches platform metadata. Published provenance remains independently unverified under Q7.5 (F4). |
| Q6.6 compatibility | 2 | MENOR | 1.5 | Four sources and rollback cases; published assets not independently verified (F4). |
| Q7.1 secrets | 3 | MENOR | 2.25 | Secret controls exist; custody and U0 unverified, no leakage claimed (F2/F4). |
| Q7.2 dependencies | 2 | MENOR | 1.5 | Lock/pinning and CI evidence; complete advisory inventory unverified (F4). |
| Q7.3 automation | 2 | MENOR | 1.5 | Workflow controls exist; the new release exception requires a post-merge owner comment and live API verification; control-plane human review remains pending (F1/F4/F6). |
| Q7.4 secure defaults | 2 | COMPLETO | 2 | Security policy default-deny and MCP profile/catalog/operation denial; three targeted gateway/server tests PASS and the Linux CI gateway suite step succeeded. |
| Q7.5 supply chain | 3 | MENOR | 2.25 | SBOM/attestation pipeline exists; full candidate chain unverified (F4). |
| Q8.1 canonical source | 2 | MENOR | 1.5 | Canonical policy and doc drift checks; global consistency unverified (F4/F5). |
| Q8.2 responsibilities | 2 | MENOR | 1.5 | HITL roles documented; U0 separation pending (F2). |
| Q8.3 fail-safe | 2 | PARCIAL | 1 | The ordinary gate retains BLOCKED/FAIL; the new exceptional path permits release with a valid low-scoring report and exact post-merge owner authorization. R-1 remains open (F1/F2/F6). |
| Q8.4 traceability | 2 | MENOR | 1.5 | User verified closure artifact digest and its head/base binding; human approval chain remains pending (F4). |

Subtotals Q1 9/12; Q2 9/12; Q3 9/12; Q4 10.75/12; Q5 10.25/16; Q6 14/16; Q7 9.5/12; Q8 5.5/8. Total 77/100.

## Release decision

The ordinary gate remains FAIL. Only the separately implemented exception may authorize this scoped release after the owner merges #204 and posts the exact authorization for the resulting SHA and report. Human control-plane review, required checks, post-merge CI, pretag, and post-publication asset verification remain separate. This assessment is not a human approval.
