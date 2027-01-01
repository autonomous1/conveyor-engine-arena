# Task NN — <one-line title, imperative: "Extract X", "Add Y", "Fix Z">

> **Lane check (D20/D32/D34).** This is the coder/migration template. If the task
> designs or prototypes a new bot/brain/nav behaviour, it is a **bot task**:
> use `agents/bot-task-template.md`, leave `src/` out of the Files table, and let
> the bot prototype publish the `proto/` diff first. A coder-templated R-series
> prototype is the 328/329 lane violation; R1's migration is 335. This template
> is for the migration of a published diff, or a pure shared-tree change with no
> bot behaviour.
>
> **Migration productionization (D34).** A proto→src migration is productionization,
> not a copy. Complete the production docs (four-slot headers on every migrated
> module, JSDoc on new/changed exports, comments for non-obvious constants/guards/
> order), add/update the unit tests in `test/` that pin the migrated behavior, and
> run the actual unit tests. Do not run `scripts/sync-proto.sh`, copy `src/` over
> `proto/`, or run `git add`/`git commit`/`git push`; the operator owns those steps.
> See `agents/migration-prompt.md`.

Read `agents/AGENTS.md` first. Then this file. Then the KB sections named in **Knowledge base**: `node packages/modev/cli.mjs query section <layer> <§N>` (the map; do not edit it). Then `query symbol <name>` for each symbol in the Files table and open the source file it names — never read `agents/codemap.md`.

**Prohibitions:** `agents/AGENTS.md` (memory/skills, sibling repos).
**Codemap:** at most one exact-symbol search from the Files table, then open that source file. Do not scroll or re-open `codemap.md`.

**Repos:** all paths in `./conveyor-engine-arena`. Do not change the kernel. Do not read memory or skill bodies (see above).
**Node:** start shell commands with `cd ~/dev/conveyor-engine-arena && export PATH=~/.nvm/versions/node/v24.0.2/bin:$PATH &&`.
**Artifacts:** logs, fail-first output, scoped test output, and codemap diffs go under `plan/dsh-tasks/logs/` (name `<task>-<what>.log` / `<task>-codemap.diff`); the report goes under `plan/dsh-tasks/reports/`; live traces under `plan/dsh-tasks/live/`. Never write these to the repo root.

**Base tree:** <the commit this task is written against (`git rev-parse --short HEAD`) plus any prerequisite task or uncommitted paths. If a cited measurement or fail-first needs a change that is not in that commit, name the path and make landing it step 0; the coder's tree must be the designer's tree. A task that cites a dirty-tree result without naming it is invalid.>

**Context to Inject:** <the exact files the user pastes into the coder's fresh context window, together with this task file. One path per line, each with a one-line reason; repo-relative, or absolute for `~/dev/blueprint-scene`. List only the files the coder must read in full: the source under edit, its test file, and the specific report/log/evidence. Do not list `agents/codemap.md` (symbol lookup only, regenerated), generated files (`dist/`, codemap), or the kernel; `agents/AGENTS.md` is injected by the runner, do not list it. Every source/test path here must also appear in the Files table. If the task reproduces an existing failure, list the reproduction script and its log here too. Also list the KB file(s) named in **Knowledge base** as the fallback; the coder queries the named sections with `node packages/modev/cli.mjs query section <layer> <§N>`, not the whole file.>

> **Changed in vX.Y:** <one sentence: what this task assumes from prior tasks, what it closes, what it defers. Delete the whole line for a clean task with no dependency.>

**Architecture note:** <cite the specific `ARCHITECTURE` paragraph, `@invariant`, decision entry, or the **prototype/report** this task productionizes (a bot POC row, a research report). If it can't cite one, the task is speculative — stop and reconsider.>

**Rapid prototype solution:** <the published diff (`{{task_dir}}/logs/<task>-proto.diff`, from `git diff --no-index packages/bot-client/src packages/bot-client/proto`) and the base commit — the coder integrates the diff and does not re-derive. The fork is tracked while the branch lives; the diff and the driver are the spec. Delete the line for a fresh task.>

**Migration productionization (D34):** <proto→src migrations only. Name the production docs (four-slot headers on every migrated module, JSDoc on new/changed exports, comments for non-obvious constants/guards/order), the new/updated `test/` unit test files and cases that pin the driver's operations/constants/guards, and the scoped unit-test command. The coder must run the actual unit tests; live proto parity is separate. No `scripts/sync-proto.sh`, no `src/`→`proto/` copy, no `git add`/`git commit`/`git push`; the operator owns the sync and commit. Delete this slot for a non-migration task.>

**Knowledge base:** <the KB file(s) and section(s) this task touches, with the reason. E.g. `agents/host-model.md` §13 (the host state model) and `agents/host-flow.md` §5 (doors); `agents/client-kb.md` §13 (the client state model); `agents/shared-flow.md` §2–§3 (wire/protocol, data model) and `agents/shared-model.md` §11 (invariants). Name one half, not both: the section decides the file. Query the named section with `node packages/modev/cli.mjs query section <layer> <§N>` before the source; open the file only if the query fails. The KB is the map, not a field dump; a stale claim is a report note, not an edit. If this slot is missing or names no section, stop.>

**KB delta:** <the KB section whose claim this task makes wrong, one per layer the behaviour touches — the model developer queues the edit; the coder does not edit `agents/`. Write `none` for a task that changes only internal bookkeeping. A behaviour change with `none` here is a finding for the reviewer.>

**Files to touch:** <paths with a one-line purpose each. This bounds the executor's codemap scope; nothing outside this list is in scope. A `packages/bot-client/src/**` path is legal only for a migration with a **Rapid prototype solution** line and its published diff. There is no production-fix exception in that tree: bot-client fixes are designed in `proto/` first; `src/shared/**` or `src/server/**` fixes are separate (D20/D33). For a migration, include the new/edited `test/**` files and any `test/scopes.json` pattern the new tests need; never `proto/`, `scripts/sync-proto.sh` or git operations.>

**Codemap delta:** <entries to add, move, or remove. "Remove" only for symbols that had entries in the prior codemap — verify with `rg` before writing. Line-number shifts are expected when comments are inserted; the rule is "no signature text changes, no reordering, no removed symbols," not "no `:line` changes.">
**Headers and tags:** for every touched module that exports more than one symbol — and, in a migration, every migrated module, even a one-export module — update or create its four-slot header (`ARCHITECTURE` / `Wiring` / `Order` / `Invariants`); tag every new or changed export (`@invariant` with `(test: <name>)` or a deferred `(test lands …)`, plus `@pre` / `@post` / `@why` / `@when` / `@see` / `@internal`). A migration's documentation is complete production documentation: comments for the non-obvious constants, guards and order; port the prototype's why and remove POC-only labels/debug scaffolding unless the task names it as production instrumentation. See `agents/AGENTS.md` "Comment as contract".

**Test-must-fail-first:** <for a new invariant, the test that fails on current `HEAD`, with the expected failure to paste in the report. For extractions, the import-error fail-first (`ERR_MODULE_NOT_FOUND`) is honest and sufficient — state in the report that it is weaker than an assertion fail-first. For a migration, the new/updated unit test that pins the migrated behavior is the fail-first; capture it on the base. The live proto parity run is a separate check, not fail-first.>
**Test scope:** **one** command, not two: the designer names it — `npm run test:scope <scopes>` when the change is the lane's whole contract (the scope selects the full lane plus the always-gates), or `npm run test:related -- <files>` for a focused change. Never write both; two overlapping scoped runs are a spec bug. If both appear, the coder runs the one that selects the superset once and notes it. Name which new/edited test files belong to the scope and the expected `selected N/<total>`. If a new test matches no `test/scopes.json` scope, add the pattern to the manifest as a step. The scoped run is the task loop; the full `npm test` is the merge gate (CI on push/PR and every two hours), not a per-task requirement. A migration's one scoped command must select the new/updated unit tests; a `--tree proto` live parity run is not a substitute.
**Timebox (D31):** 15 minutes of test-loop (the clock starts at the first scoped run; the targeted fixes count); stop at 15 minutes or after two targeted fixes, whichever comes first, and report the halt — the failing assertion, the hypothesis, the fixes, the single command, `selected N/<total>`, the elapsed, and the halt reason. A second scoped run is the last resort, not the loop.>
**Artifacts:** <exact paths under `plan/dsh-tasks/logs/`, e.g. `49-fail-first.log`, `49-tests.log`, `49-codemap.diff`; never the repo root. The report links them.>

### Problem
<What is wrong today, or what does not exist yet. Two to four paragraphs. Name the specific symbols and behaviors involved. If this is a refactor, say what the current shape is and why it does not support what is next.>

### Design

<Numbered steps. Each step names files and symbols. Add an implementation-note subsection only when the shape of the code is not obvious from the prose.>

1. <step>
2. <step>
3. <step>

### Migration analysis (prototype-derived tasks only — omit this whole section for a fresh task)

<Prototype-derived tasks only. The **published diff** is the checklist
(`logs/<task>-proto.diff` = `git diff --no-index packages/bot-client/src
packages/bot-client/proto` at the base commit). One row per **file and hunk** in
it — not only the driver steps you read. Name the source symbol it becomes, the
constant/guard/order it relies on (and the failure that put it there), and the
status: `migrate`, or `defer` with the reason. A hunk with no row is an incomplete
migration, and the operator's re-sync deletes it. The diff is a reference, never a
patch: `git apply` is forbidden (D21).>

| diff file | hunk / driver step | relies on (const / guard / order) | source behaviour that must match | status |
|---|---|---|---|---|
| <…> | <…> | <…> | <…> | migrate / defer + why |

**Migration completion:** <after the task, `git diff --no-index
packages/bot-client/src packages/bot-client/proto` shows only <the instrumentation
hunks this task names> and <the deferred files named above>; the coder pastes the
residual diff in the report. The new/edited unit tests run and pass, the production
docs are complete, and no `scripts/sync-proto.sh`/`src`→`proto`/git commit was run
by the coder.>

### Implementation note

<Concrete code the executor can paste and adjust. Full module if new; exact diff blocks if editing. If the scaffold has a bug, the executor fixes it and notes the fix — the scaffold is a starting point, not a spec.>

### Tests

<- **`test/<name>.test.ts`** — new or edited. For a migration, every migrated behavior gets a unit test that pins the driver's operation, constant/guard and order. Real objects where possible, no mocks unless unavoidable.>
<- **Existing tests unchanged** — state which, or "all"; a dropped test is a real bug.>
<- **Migration test mapping (D34)** — name the new/updated unit cases per driver operation/constant/guard and the one scoped command that runs them. A migration with only the existing tests or only the bot-developer's live parity is incomplete.>
<- **Test count** — before → after. State the expected delta; a mismatch is investigable.>

### Acceptance (hard gate)

<- `npm run typecheck` passes; the **scoped** run from Test scope passes, or the report records the **D31 halt** (the failing assertion, the hypothesis, the two fixes, the elapsed, `selected N/<total>`) and the operator re-scopes — a halt is a finding, not a weakened gate; **N scoped tests, 0 fail** when it passes. The scoped runner builds `dist` only when a selected test imports it; do not run the full `npm test` — it is the merge gate (CI on push/PR and every two hours), not the per-task loop.>
<- The **one** scoped run from Test scope covers the new/edited test files; the report names the new test cases and the test-loop elapsed/fixes. Do not add a per-file sweep; a second scoped run only as the D31 last resort after two targeted fixes.>
<- **Fail-first is demonstrated** — report includes the failing run before the fix and the passing run after, both verbatim.>
<- **Prototype parity** (prototype-derived tasks only): after the port, the bot-developer runs the driver's scenario against the product path and both outputs are pasted. A unit test is not parity.>
<- **Migration productionization (D34, proto→src only):** every migrated module has complete production docs (four-slot header, JSDoc, comments); the new/updated unit tests cover each migrated behavior and pass in the scoped unit-test run; the report gives the test count delta and the actual command. A migration that adds only existing tests or relies on live parity is incomplete. The coder did not run `scripts/sync-proto.sh`, copy `src` over `proto`, or run `git add`/`git commit`/`git push`; the operator owns those steps.>
<- `npm run codemap:check` passes.>
<- Codemap delta captured via `mkdir -p plan/dsh-tasks/logs && cp agents/codemap.md /tmp/codemap-prev.md && npm run codemap && git diff --no-index /tmp/codemap-prev.md agents/codemap.md > plan/dsh-tasks/logs/<task>-codemap.diff` contains only the expected added lines (and their `:line` shifts). Paste the summary and the log path; the full diff stays in `logs/`.>
<- Every touched module that exports more than one symbol has its four-slot header (new or updated), and every new/changed export carries its JSDoc tags; `test/module-headers.test.ts` and `test/contract-grep.test.ts` pass in the scoped run; the codemap diff shows the header/tag lines and no unexplained comment churn.>
<- `src/shared/bots/goap.ts` unchanged: `git diff src/shared/bots/goap.ts` empty.>
<- No new `Math.random` / `Date.now` in the touched source; existing ones are noted but not removed.>
<- <Any file whose behavior must not change — list specifically.>

### Out of scope

<- Deferred to a named future task, with a one-line reason.>
<- Adjacent refactors that would be tempting.>
<- Behavior changes that would sneak in through the acceptance gate.>
<- The source→proto re-sync, `scripts/sync-proto.sh`, and `git add`/`git commit`/`git push` for a migration; the operator owns them after the report.>

### Open questions

<- Design choices where the default is stated but could reasonably differ. Each entry: question, default, when to reopen.>

### Files (read only these)

| File | Repo | Use |
|---|---|---|
| <path> | conveyor-engine-arena | Edit / Read-only reference / New |
| `agents/codemap.md` | conveyor-engine-arena | Regenerate; symbol lookup only. Do not edit by hand. |
| `agents/<layer>-{flow,model}.md` or `agents/client-kb.md` | conveyor-engine-arena | Read-only. The §… named in Knowledge base (one row per file the task reads); `*-kb.md` is the split's index page. |
| `src/shared/bots/goap.ts` | conveyor-engine-arena | Read-only reference to confirm it is **not** edited. |
| <prototype/report path> | conveyor-engine-arena | Read-only. The behaviour this task productionizes (a bot POC, a research report). |

### Appendix: <pre-flight cross-check | fixture | exact diffs>

<If the task edits a file with n scattered references to a symbol, put an `rg` here so the executor verifies the reference set before editing. This is the check that caught task 13's clean extraction — without it, an unexpected extra reference site makes the extraction silently wrong. Also record the `node packages/modev/cli.mjs query symbol|file|section` commands used to verify this task's symbols; a cited symbol with no query in the appendix was not verified against the model.>

<If the task uses a fixture, put the full fixture here so the executor doesn't have to search for one.>

<If the task replaces specific comment text, put the exact current → new diff here, so the executor doesn't paraphrase.>
