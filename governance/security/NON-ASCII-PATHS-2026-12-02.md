# Non-ASCII paths in the trust-gate and HITL path lists (2026-12-02)

Status: **fixed on this branch (PR #193), pending human review and merge.** Pre-existing on `develop` (`34b33e3`) and
`main` (`d08531e`).

## Defect

* By default, Git quotes path names with non-ASCII bytes in line output (`core.quotePath`). For example,
  `.github/workflows/é.yml` is printed as `".github/workflows/\303\251.yml"`.
* Three readers split that output on newlines, so a quoted path matched no control-plane glob and could not be read
  back:

| Reader | Used by | Effect of a quoted path |
|---|---|---|
| `runtime/gates/control-plane.mjs` `changedFiles` | trust-gate | The change is not classified as control plane: `TRUST_GATE_PASS` instead of human review |
| `runtime/gates/control-plane.mjs` `listFilesAtCommit` | trust-gate workflow inspection | The workflow is not read, so a spoofed reserved check name in it is not detected |
| `runtime/policy/hitl.mjs` `checkChangeAgainstBase` | HITL gate (`hitl --base`) | `final-only` instead of `required` for a control-plane change |

Reproduced on `34b33e3` by the new regression tests, which pin `core.quotePath=true`:

* `changedFiles` returned `[ '".github/workflows/\303\251.yml"' ]`;
* HITL returned `final-only` for an untracked `contracts/política.json`.

## Fix

* The three readers use `-z` and split on NUL. There is no other behaviour change.
* Regression tests:
  * `runtime/gates/trust-gate.test.mjs`: "non-ASCII paths are diffed and listed unquoted";
  * `runtime/policy/hitl.test.mjs`: "non-ASCII changed or untracked paths are read unquoted".
* Both tests fail on `34b33e3` and pass with the fix.

## Scope and effect

* The trust-gate that judges PRs to `main` runs from `main`. The fix protects `main` only after a release that carries
  it is merged.
* The same pattern in v4.1.0's new code (`runtime/acceptance/verdict.mjs`, `ci-closure.mjs`) was found by the Codex
  review of PR #190 and fixed there (`dfd81ca`).
* `runtime/lib/git.mjs` uses line output in status and integrity listings. Those are not gates and are not changed
  here.
* No alert, ruleset, Environment or secret was changed.
