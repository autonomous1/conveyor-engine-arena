# Model review — the D31 test-loop timebox (2026-12-10)

**Proposal:** `plan/dsh-tasks/reports/d31-test-budget-proposal.md` (operator).
**Finding:** the coder is spending >40 minutes per task on testing. D30 stopped the
`test:related`/per-file fan-out, but it did not cap the **fix loop**: the coder
re-runs the scoped suite and explores failures past the point of usefulness. The
286 migration was stopped at ~50 minutes; 321's one scoped run was starved by the
host; 324's own Timebox section is the first task to name the budget.

## Decision

**D31 — the test loop is timeboxed.** 15 minutes of test-loop (the scoped run +
the targeted fixes); stop at 15 minutes or after two targeted fixes, whichever
comes first; report the halt (failing assertion, hypothesis, fixes, single
command, `selected N/<total>`, elapsed, halt reason). The live/two-bot runs are
the bot lane's and do not count. A halt is a finding for the operator to
re-scope, not a weakened gate; no deleting/skipping an assertion to get green.
D30's one primary scoped run stands; the D31 second scoped run is the last
resort.

**Why:** the acceptance already names what the run must prove; a capped failure
with the evidence is more useful than a green run at any cost. The 286's ~50
minutes proved the cost without a matching benefit.

## Edits

| File | Change |
|---|---|
| `agents/decisions.md` | D31 added; D30 amended: one **primary** scoped run, the edited file alone while fixing, the D31 second run as last resort. |
| `agents/task-template.md` | Test scope gains the 15-minute budget/stop rule and the report fields; Acceptance allows the D31 halt and forbids the per-file sweep/second-run loop. |
| `agents/coder-role.md` | Per-task loop, Pass 6, scope-once, triage, the Test-scope design rule and Pass 7 carry the budget, the stop and the record. |
| `agents/model-reviews/2026-12-10-d31-test-budget.md` | This review. |

The 324 task (`324-pawn-path-blocking.md` §"Timebox and the testing budget") already
carries the first explicit timebox; the template now makes it the default for
every task from 324 on. No task file was edited.

## Open loops

1. **324 is the first live use** — watch its report for the single command,
   `selected N/<total>`, the elapsed, the fixes and any halt.
2. **The 15-minute number** — if a legitimate scoped run cannot finish inside it
   on this repo, the report's elapsed is the evidence to adjust; do not silently
   extend it.
3. **The designer** — a task without the timebox is a finding; the coder applies
   D31 anyway. The 324 draft is the model.
4. **No lint** — the role/template are prose; `git diff --check` only.

## `modev` status

No code or KB change; `modev:check` is not affected by this review. The arena's
model check was last red on the K5 coverage/matrix debt (the 311/321 lane), not on
these edits.
