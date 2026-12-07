# Model review — the coder's two test passes on task 286 (2026-12-07)

**Observed:** the coder took >40 minutes to migrate two source files from
`packages/bot-client/proto` to `src`, ran the bot suite twice, and walked the
task's edited tests individually. **Task:** `plan/dsh-tasks/proposed/286-proto-migration.md`.

## 1. Scope

Read: task 286 (Test scope, Tests, Acceptance), the task template's Test scope
and Acceptance, `agents/coder-role.md` (the per-task loop, Pass 6, "Iterate on one
file, scope once"), `agents/decisions.md` D21/D30, and the working tree's
`packages/bot-client/src` change set. The proto POC commits are `679409f` and its
parents; the coder's source/test edits are in the working tree.

Changed: `agents/task-template.md` (Test scope + Acceptance), `agents/coder-role.md`
(per-task loop, Pass 6, scope-once paragraph), `agents/decisions.md` (D30), this
journal. No source, test, or plan edit.

## 2. Findings

1. **Task 286 names two overlapping scoped commands.** (a) Line 53: "`npm run
   test:scope bot` … **and** `npm run test:related -- packages/bot-client/src/brain.ts
   …`". (b) `test:scope bot` selects the full bot lane; `test:related` selects the
   six named files and their importers; the two overlap and the bot scope is the
   superset for this change. The coder followed the task and ran both. (c) Layer:
   task spec. (d) Action: the designer corrects 286 to **one** command
   (`test:scope bot`); the template now forbids the pair (D30).

2. **The task's Acceptance requires standalone per-file runs.** (a) Lines 149–150:
   "Standalone scoped runs of the new/edited test files pass; the names appear in
   the report." (b) That invites a per-file sweep of four tests after the scoped
   run; the role's "run the scoped command once" was contradicted by the task, and
   the task wins for the executor. (c) Layer: task spec/template. (d) Action: the
   template acceptance now says one scoped run, no per-file sweep; 286's line is
   the designer's correction.

3. **The template's "and/or" slot invited the pair.** (a) Before:
   "`npm run test:scope <scopes>` and/or `npm run test:related -- <files>`". (b) A
   designer reading that can name both; task 286 did. (c) Layer: template. (d)
   Action: the slot names one command — the scope for a lane-wide change, related
   for a focused one — and calls the pair a spec bug.

4. **The K5 baseline and matrix are stale after the new proto exports.** (a)
   `modev:check` fails `kb-coverage` (6 new bot exports outside the baseline:
   `Prop`, `WALK_CLEARANCE`, `availableProps`, `clampClearEnd`, `gridFor`,
   `teamAssignedCrate`) and `kb-matrix` (the codemap changed, the
   matrix did not). (b) These are the 279–285 proto commits, not this review's
   edits. (c) Layer: model data/baseline. (d) Action: the next model pass adds the
   rows (or deliberately re-baselines) and regenerates the matrix; recorded as an
   open loop, not fixed here.

## 3. Edits

| File | Change |
|---|---|
| `agents/task-template.md` | Test scope is **one** command (`test:related` when files are known, else `test:scope`); naming both is a spec bug. Acceptance: the one scoped run covers the new/edited tests; no per-file sweep. |
| `agents/coder-role.md` | Per-task loop and Pass 6: one scoped run; if a task names both, run `test:related` once and note it. The scope-once paragraph: the edited file alone is the only allowed targeted run; no walking the test list. |
| `agents/decisions.md` | **D30** — one scoped test run; a two-command Test scope is a spec bug; `test:related` is the superset; the scoped run is the acceptance. |

## 4. Task proposals

The designer should correct **286** (one Test scope command — `test:scope bot`,
the superset; replace the standalone per-file acceptance with the one scoped run). No new coder task; the
running session needs the operator's instruction to stop the second pass. Task
287 is a bot task, so it correctly has no Test scope slot.

## 5. Open loops

1. **286 correction** — the task file is the designer's; the coder is already
   reading the old version.
2. **K5 maintenance** — the 6 new bot exports and the stale matrix; the next
   model pass adds rows/re-baselines and runs `generate --write`.
3. **Other tasks** — any task that still says "Standalone scoped run(s)" is a
   finding; `rg "Standalone scoped" plan/dsh-tasks agents` finds them.
4. **The one scoped run includes the always-gates**; the coder role already says
   not to run the gate files separately.

## 6. `modev` status

`npm run modev:check` is red for the K5 debt above (2 lints: `kb-coverage`,
`kb-matrix`), not for the role/template edits. The six new exports are real bot
symbols from the proto commits; re-baselining without rows would hide them. The
health line: `20/1141 exports (1.8%), 22 tagged rows / 25 tag gaps, 0 stale,
worst host-model 276/312, 2 near the cap`.
