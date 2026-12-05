# Model review — the bot-developer's `brains/**` write surface (2026-12-05)

**Task:** `plan/dsh-tasks/proposed/274-bot-brain-write-surface.md`.
**Base tree:** `e853686` (`HEAD`), a shared working tree. Intake `git status` carried
another lane's `test/fixtures/goap-arena/web/game/scene-graph.json` and
`test/health.test.ts`; neither is touched or committed here.

## 1. Scope

Read: the task; `agents/bot-developer-role.md` (full); `agents/bot-task-template.md`
(full); `agents/AGENTS.md` (full); `agents/decisions.md` (full, through D24);
`agents/bot-kb.md` §3 via `query section bot 3`; `brains/README.md`;
`packages/bot-client/src/brain-json.ts` (:120–179, :260–308, :1010–1079); the two
precedent reports `live-2026-11-28-235-p0-doctrine.md` and
`live-2026-11-28-239-p2-selection.md`. `query symbol loadBrain` returned
`brain-json.ts:275` with its `@post`/`@why`.

Changed: `agents/bot-developer-role.md`, `agents/AGENTS.md`,
`agents/bot-task-template.md`, `agents/decisions.md`, this journal, and the logs under
`plan/dsh-tasks/logs/274-*`. No `brains/`, `src/`, `test/`, `packages/` or kernel edit.
`agents/codemap.md` was not opened; no source change means no codemap run.

## 2. Findings

1. **The brief's write surface omitted `brains/`, and the lane was already using it.**
   (a) Claim: the Bot-developer Writes cell and the Permissions write bullet list
   `packages/bot-client/**` except `src/` plus `plan/`, and close with "Never the repo
   root"; `brains/` is a root-level directory, so a literal reading refuses the edit.
   (b) Evidence: on the base tree `rg -n "brains" agents/bot-developer-role.md
   agents/bot-task-template.md agents/AGENTS.md` → "NO MATCHES", while
   `plan/dsh-tasks/proposed/235-p0-doctrine-prototype.md:81` makes
   `brains/soldier-default.json` **New**, `237-p1-policy-prototype.md:84` **Edit**s it,
   and the 239 run added `brains/roles.json` + `brains/commander-flank.json` (239 §7).
   The operator committed all three: `5bbabb7`, `f72c4a6`, `0e216d0` (`git log --oneline
   -- brains/`).
   (c) Layer: role brief / repo rules / task template.
   (d) Action: the brief's lane table, new subsection and Permissions bullet; the
   `AGENTS.md` Roles and Layout lines; the template note and Files row; D25. This is a
   documentation contract check — the fail-first is the `rg` absence, not a unit test.
   No fake gate was added.

2. **One grant written in three places can drift; the three now state one contract.**
   (a) Claim: the acceptance requires the lane table, the new subsection and the
   Permissions bullet to name the same path (`brains/**`), default route (variant +
   `--brain`), in-place rule (backup → validate → restore unless kept) and committer
   (the operator).
   (b) Evidence: before, the lane table (`bot-developer-role.md:50`) and the Permissions
   bullet (`:437–441`) named no `brains/`; after, `rg` shows `brains/**` at `:50` and
   `:466` and the rules at `:180–206`. All three name the path and the operator
   committer; the two summaries carry "variant copy" and "backed up, validated and
   restored", and the subsection is where the route (`--brain`/`--brain-role`) and
   "unless the operator keeps it" are spelled out — the detail is deliberately in one
   place, as Design steps 1 and 3 prescribe the same parenthetical for both summaries.
   No statement licenses `brains/README.md`, `dist/web/brains/` or a new schema key.
   (c) Layer: role brief.
   (d) Action: wrote the three from the same sentence and re-read them against the
   acceptance list.

3. **`bot-kb` §3 still describes the pre-doctrine budgets.** (a) Claim (KB):
   "`STEP_MS` is the per-step sleep and `REPLAN_MS` the periodic replan"; "Two plan
   budgets: `PLAN_BUDGET_MS` (250) … the safety pool keeps 250 ms"
   (`agents/bot-kb.md:59–67`). (b) Evidence: `brain-json.ts:82` has
   `plan: { replanMs: 5_000, planBudgetMs: 600, threatPlanBudgetMs: 1_500,
   coldPlanBudgetMs: 4_000 }`, and `brain.ts:2630` charges a `safety` plan
   `D.plan.planBudgetMs` (600). The old names now appear only in the migration comment
   at `brain-json.ts:72–73`; `rg` over `packages/bot-client/src` finds `STEP_MS` and
   `PURSUE_SPEED` but no `REPLAN_MS`/`PLAN_BUDGET_MS` constant. The 250 is wrong and
   the constants no longer exist. (c) Layer: KB content (`bot-kb` §3). (d) Action: **not
   edited here** — this task's KB delta is `none`, and the task makes §3 read-only. It
   is queued in §5 for the next model pass.

4. **The role brief's Current state undercounts the lints.** (a) Claim:
   "`npm run modev:check` = **six lints** (length, section refs, count claims, schema,
   registry, generated) + self-check + 16 tests" (`agents/model-developer-role.md`,
   Current state). (b) Evidence: the check prints seven — the six above plus
   `kb-verified` (D24; `plan/dsh-tasks/logs/274-modev-check.log:19`). (c) Layer: role
   brief. (d) Action: not edited here (the 274 Files table does not include
   `agents/model-developer-role.md`); queued in §5 for the next model pass.

Honest scope note: no claim in `brains/README.md` or the loader was changed; the
loader's contract was read only to cite it. The task's "seven lints" and the role's
"six lints" are finding 4; the task's count is the one the check printed.

## 3. Edits

| File | Section | Change |
|---|---|---|
| `agents/bot-developer-role.md` | `## Your lane`, table cell | Added `brains/**` after the `POCS.md` clause, with the variant/in-place/validate/operator-commits parenthetical; `src/`-never sentence untouched. |
| `agents/bot-developer-role.md` | new `### The brains — data you may tune` | Five rules: what it is, variant first, in place only for a default change (backup/restore), validate before connecting (the README step-3 command), the schema is not yours, the operator commits. Placed after the proto-fork block, before `## The environment`. |
| `agents/bot-developer-role.md` | `## Permissions and boundaries` | Added `brains/**` to the write bullet; amended "Never the repo root" to name `brains/**` as the one root-level directory. `src/`, kernel, host and teleport bullets unchanged. |
| `agents/AGENTS.md` | Roles line | Added the one-clause write summary after `agents/bot-developer-role.md`. |
| `agents/AGENTS.md` | Layout | Added the `brains/` bullet after `web/`, before `dev/scenes/`. |
| `agents/bot-task-template.md` | Boxed note | Added the `brains/<file>.json` data-only sentence after the `src/`/`test/` sentence. |
| `agents/bot-task-template.md` | Files table | Added the `brains/<file>.json` **Edit / New** row after `probe/<name>.ts`. |
| `agents/decisions.md` | new D25 (after D24) | The grant, exclusions, variant-first default, backup-validate-restore, operator commits; **Why** (P0–P3, the three commits, the 203 class, D19) and **In practice**. |

Before/after `rg` (the fail-first and the acceptance check):

```text
=== git status --short ===
 M test/fixtures/goap-arena/web/game/scene-graph.json
 M test/health.test.ts
=== git log -1 ===
e853686 model-dev: KB schema + shared-model pilot, tooling into packages/modev, stale-KB refresh and the update trigger (K1, K1b, K1c)
=== status bot-client/proto brains src test ===
 M test/fixtures/goap-arena/web/game/scene-graph.json
 M test/health.test.ts
=== rg brains in agents (expect none) ===
NO MATCHES (expected on the base tree)
=== rg brains/ in 235/237 ===
plan/dsh-tasks/proposed/235-p0-doctrine-prototype.md:1:# Bot task 235 — P0 doctrine: are today's ~65 executor constants behaviour-neutral behind one `Doctrine` type, and does editing `brains/soldier-default.json` move exactly the behaviour it names?
plan/dsh-tasks/proposed/235-p0-doctrine-prototype.md:20:Does moving every executor heuristic into a `Doctrine` object with defaults equal to today's constants leave the bot's offline plan trace **byte-identical** and the live outcomes unchanged — and does editing one doctrine value in `brains/soldier-default.json` change exactly that behaviour (the `defend` radius, the `hunt` length, the retreat threshold) with no other line moving?
plan/dsh-tasks/proposed/235-p0-doctrine-prototype.md:48:- **One JSON edit moves the behaviour:** with `brains/soldier-default.json` edited (`predict.blend: 0.2 → 0.5`, `executors.hunt.minutes: 2 → 1`), the same predictor inputs produce a different predicted pose (`DOCTRINE blend=0.5` plus the pose delta) where the control produces 0.2; the live no-args `hunt` records `minutes=1` and ends at ~60 s. A further edit (`attack.retreatHp: 25 → 35`) is run live if the scenario can stage an hp-35 threat; if it cannot, the report says "not observed" and does not claim it. The `defend.radiusM` default is proven at the seam the prototype chooses (handler or parser) and pasted as a `DOCTRINE defend.radiusM=` line — no live defend trial is needed.
plan/dsh-tasks/proposed/235-p0-doctrine-prototype.md:80:| `packages/bot-client/proto/cli.ts` | conveyor-engine-arena | Edit. Resolve the brain file (P0: a `--brain` path defaulting to `brains/soldier-default.json`) and pass the doctrine in. |
plan/dsh-tasks/proposed/235-p0-doctrine-prototype.md:81:| `brains/soldier-default.json` | conveyor-engine-arena | **New.** `v`/`id`/`role`/`risk` + `doctrine` only. |
plan/dsh-tasks/proposed/237-p1-policy-prototype.md:84:| `brains/soldier-default.json` | conveyor-engine-arena | Edit. Add `policy`. |
=== git log brains ===
3f8532a brain: promote the GA harness and the genome whitelist (242)
0e216d0 bot-client: P2 role selection — role + risk resolves the brain file (239); ledger 36
f72c4a6 bot-client: P1 policy — combat vocabulary moves into the brain JSON (237); ledger 35
5bbabb7 bot-client: P0 doctrine behind brains/soldier-default.json (235); ledger 34
```

```text
=== rg brains in the three agents files ===
agents/AGENTS.md:9:**Roles:** the role briefs are `agents/coder-role.md` (coder method and Pre-Flight/HALT contract), `agents/designer-role.md`, `agents/bot-developer-role.md` (the live prototype lane; may edit `brains/**` as data — validate and restore, the operator commits), `agents/model-developer-role.md` (the model is a deliverable; writes `agents/` and `packages/modev/`; a stale model costs a coder session; split a KB before it passes the read window), and `agents/researcher-role.md` (external sources measured against this tree; writes `agents/research/` only); this file is the repo-wide rule set common to them. `src/shared/bots/goap.ts` is frozen unless the task explicitly requires a change.
agents/AGENTS.md:111:- `brains/` the bot's behaviour as JSON: one file per brain (`doctrine` + `policy`), `roles.json` the role/risk map, `README.md` the format; `loadBrain`/`loadRoles` read it and `npm run build` ships it to `dist/web/brains/` (243).
agents/bot-task-template.md:16:> coder's task is drafted from the POC only after it wins. `brains/<file>.json` is
agents/bot-task-template.md:19:> an in-place edit unless the operator keeps it (the brief's 'The brains' rules).
agents/bot-task-template.md:81:| `brains/<file>.json` | conveyor-engine-arena | **Edit / New** — only when the run tunes the brain; values only (no new keys), validated before the run, restored unless the operator keeps it. |
agents/bot-developer-role.md:50:| **Bot-developer (you)** | live play, rapid prototypes, diagnosis, live testing | `packages/bot-client/**` **except `src/`** — `proto/` (the fork), `probe/`, `tests/` (the drivers and the task's script), the `POCS.md` row; `brains/**` (the brain JSON: a variant copy, or an in-place tune backed up, validated and restored; the operator commits); `plan/dsh-tasks/live/**` (raw captures only); the live journal. `src/` never: only the operator copies `src/` → `proto/` and commits it |
agents/bot-developer-role.md:180:### The brains — data you may tune
agents/bot-developer-role.md:182:`brains/` is the bot's behaviour as JSON: `doctrine` (P0 budgets, bands,
agents/bot-developer-role.md:186:- **Variant first.** Copy `brains/<base>.json` to `brains/<task-slug>.json`, change
agents/bot-developer-role.md:187:  `id`/`role`/`risk` and the values, run with `--brain brains/<variant>.json` (or
agents/bot-developer-role.md:189:  tracked and reviewable (`brains/README.md`, "Adding a brain"). You may delete a
agents/bot-developer-role.md:192:  `cp brains/<f>.json plan/dsh-tasks/logs/<task>-<f>.orig.json`. Restore it at the
agents/bot-developer-role.md:193:  end unless the operator says keep; a dirty `brains/soldier-default.json` changes
agents/bot-developer-role.md:195:- **Validate before connecting**, as `brains/README.md` step 3 does:
agents/bot-developer-role.md:196:  `node --import ./scripts/ts-ext-register.mjs -e 'import("./packages/bot-client/src/brain-json.ts").then(m => m.loadBrain("brains/<file>.json"))'`.
agents/bot-developer-role.md:203:  `brains/README.md` is documentation (read, do not edit); `dist/web/brains/` is
agents/bot-developer-role.md:466:  (the fork), `probe/`, `tests/` (including the `POCS.md` row) — plus `brains/**` (the
agents/bot-developer-role.md:471:  repo root (scripts, logs, diffs); `brains/**` is the one root-level directory you may

=== rg D25 ===
570:## D25 — The bot-developer may tune `brains/**`; the loader validates and the operator commits (2026-12-05)

=== git diff --stat -- agents/ ===
 agents/AGENTS.md             |  3 ++-
 agents/bot-developer-role.md | 41 ++++++++++++++++++++++++++++++++++++-----
 agents/bot-task-template.md  |  6 +++++-
 agents/decisions.md          | 24 ++++++++++++++++++++++++
 4 files changed, 67 insertions(+), 7 deletions(-)

=== git status --short ===
 M agents/AGENTS.md
 M agents/bot-developer-role.md
 M agents/bot-task-template.md
 M agents/decisions.md
 M test/fixtures/goap-arena/web/game/scene-graph.json
 M test/health.test.ts
```

Final `git status --short` (this task's files, the shared tree's pre-existing dirt,
and the new journal):

```text
 M agents/AGENTS.md
 M agents/bot-developer-role.md
 M agents/bot-task-template.md
 M agents/decisions.md
 M test/fixtures/goap-arena/web/game/scene-graph.json
 M test/health.test.ts
?? agents/model-reviews/2026-12-05-bot-brains-surface.md
```

`274-role.diff` (`git diff -- agents/`):

```diff
diff --git a/agents/AGENTS.md b/agents/AGENTS.md
index b569f1a..757379e 100644
--- a/agents/AGENTS.md
+++ b/agents/AGENTS.md
@@ -6,7 +6,7 @@ Browser arena client + authoritative Node host for Conveyor Engine. The host tic
 
 **Node version:** use `~/.nvm/versions/node/v24.0.2/bin/node`. PATH `node` is nvm v4.4.2, which can't run this repo. Start shell commands with `cd ~/dev/conveyor-engine-arena && export PATH=~/.nvm/versions/node/v24.0.2/bin:$PATH &&` so `node`, `npm` and `npx` are Node 24. Don't try other Node versions.
 
-**Roles:** the role briefs are `agents/coder-role.md` (coder method and Pre-Flight/HALT contract), `agents/designer-role.md`, `agents/bot-developer-role.md`, `agents/model-developer-role.md` (the model is a deliverable; writes `agents/` and `packages/modev/`; a stale model costs a coder session; split a KB before it passes the read window), and `agents/researcher-role.md` (external sources measured against this tree; writes `agents/research/` only); this file is the repo-wide rule set common to them. `src/shared/bots/goap.ts` is frozen unless the task explicitly requires a change.
+**Roles:** the role briefs are `agents/coder-role.md` (coder method and Pre-Flight/HALT contract), `agents/designer-role.md`, `agents/bot-developer-role.md` (the live prototype lane; may edit `brains/**` as data — validate and restore, the operator commits), `agents/model-developer-role.md` (the model is a deliverable; writes `agents/` and `packages/modev/`; a stale model costs a coder session; split a KB before it passes the read window), and `agents/researcher-role.md` (external sources measured against this tree; writes `agents/research/` only); this file is the repo-wide rule set common to them. `src/shared/bots/goap.ts` is frozen unless the task explicitly requires a change.
 
 **Starting a session.** Initializing a role is its own task: the first turn of a
 session started with a role brief is **one sentence and nothing else**. Name the role
@@ -108,6 +108,7 @@ A candidate invariant is not an `@invariant` until a test or tag confirms it; th
 - `src/util/` map bake (`bake-map.ts`, run by `npm run bake:map`).
 - `src/app.ts`, `src/run.ts`, `src/bench*.ts`: headless example app, scenarios and bench.
 - `web/` static: `index.html`, `game/arena.game.json` (hand-edited manifest) + baked `*.placements.json`, `bounds.json`, `spawn-points.json`; `assets/models` GLBs.
+- `brains/` the bot's behaviour as JSON: one file per brain (`doctrine` + `policy`), `roles.json` the role/risk map, `README.md` the format; `loadBrain`/`loadRoles` read it and `npm run build` ships it to `dist/web/brains/` (243).
 - `dev/scenes/arena-1/` Inkscape designs and source models for the scene bake (`npm run bake:scene` → blueprint-scene).
 - `packages/bot-client/` the bot lane: `connection.ts`, `world.ts`, `input.ts`, `cli.ts`, `brain.ts`, and the tracked drivers under `tests/`.
 - `test/*.test.ts` node:test suites. `scripts/` build-client, bake and helper scripts.
diff --git a/agents/bot-developer-role.md b/agents/bot-developer-role.md
index 2b7a2fe..9f22cf6 100644
--- a/agents/bot-developer-role.md
+++ b/agents/bot-developer-role.md
@@ -47,7 +47,7 @@ the order**, observed in real time, with the operator watching the same pawn.
 |---|---|---|
 | **Designer** | task specs, reviews, KB edits | `plan/dsh-tasks/proposed/` |
 | **Coder** | task execution, source changes, tests | `src/`, `test/`, the refinements of your prototypes, reports |
-| **Bot-developer (you)** | live play, rapid prototypes, diagnosis, live testing | `packages/bot-client/**` **except `src/`** — `proto/` (the fork), `probe/`, `tests/` (the drivers and the task's script), the `POCS.md` row; `plan/dsh-tasks/live/**` (raw captures only); the live journal. `src/` never: only the operator copies `src/` → `proto/` and commits it |
+| **Bot-developer (you)** | live play, rapid prototypes, diagnosis, live testing | `packages/bot-client/**` **except `src/`** — `proto/` (the fork), `probe/`, `tests/` (the drivers and the task's script), the `POCS.md` row; `brains/**` (the brain JSON: a variant copy, or an in-place tune backed up, validated and restored; the operator commits); `plan/dsh-tasks/live/**` (raw captures only); the live journal. `src/` never: only the operator copies `src/` → `proto/` and commits it |
 | **Operator** | the host, the match, the orders, the judgment | — |
 
 Ownership is edit rights: **every lane reads the KBs** through `modev`; only the
@@ -177,6 +177,34 @@ The command suite's surface is still the single file `probe/commands-prototype.t
 `proto/`, while `proto/commands.ts` is exercised only once the suite's import is the
 canonical `../src/commands.ts`. Check both lines before claiming which code ran.
 
+### The brains — data you may tune
+
+`brains/` is the bot's behaviour as JSON: `doctrine` (P0 budgets, bands,
+tolerances), `policy` (P1 facts/actions/goals) and `roles.json` (P2 role → brain).
+A JSON edit is the tuning loop the lane's POC tasks already use (235/237/239).
+
+- **Variant first.** Copy `brains/<base>.json` to `brains/<task-slug>.json`, change
+  `id`/`role`/`risk` and the values, run with `--brain brains/<variant>.json` (or
+  `--brain-role`/`--risk` for the map). The default stays untouched; the variant is
+  tracked and reviewable (`brains/README.md`, "Adding a brain"). You may delete a
+  variant you added; never delete a shipped brain or its `roles.json` row.
+- **In place only when the task is to change the default.** Back it up first:
+  `cp brains/<f>.json plan/dsh-tasks/logs/<task>-<f>.orig.json`. Restore it at the
+  end unless the operator says keep; a dirty `brains/soldier-default.json` changes
+  the coder's tests and the served config.
+- **Validate before connecting**, as `brains/README.md` step 3 does:
+  `node --import ./scripts/ts-ext-register.mjs -e 'import("./packages/bot-client/src/brain-json.ts").then(m => m.loadBrain("brains/<file>.json"))'`.
+  The loader rejects a wrong `v`, an unknown key, a wrong type or a bad expression
+  by JSON path (`brain-json.ts:275`), and it is resolved once before the first brain
+  call (`@why`), so a mid-run edit is not read. One value per trial; the JSON diff
+  and the measured effect go in the report.
+- **The schema is not yours.** No new key, expression op or policy shape —
+  `brain-json.ts` is the coder's; a knob the file lacks is a `proto/` POC first.
+  `brains/README.md` is documentation (read, do not edit); `dist/web/brains/` is
+  build output (D19).
+- **The operator commits.** The report's "Changes made" carries the JSON diff and
+  the run's `BRAIN file=` line; the bot-developer never commits.
+
 ---
 
 ## The environment: the operator's host (default: local)
@@ -435,10 +463,13 @@ hypothesis. Then reproduce with the same place/goal/start; record the pose every
 - **Do not edit `agents/`** — the KBs are the designer's and the model
   developer's; a stale or wrong section is a report line.
 - **Write** everything under `packages/bot-client/**` **except `src/`** — `proto/`
-  (the fork), `probe/`, `tests/` (including the `POCS.md` row) — plus the logs under
-  `plan/dsh-tasks/logs/**` and the journal under `plan/dsh-tasks/reports/**`;
-  `plan/dsh-tasks/live/**` only for a raw capture. `plan/` is gitignored; the bot
-  files under `packages/` are tracked and reviewable. Never the repo root.
+  (the fork), `probe/`, `tests/` (including the `POCS.md` row) — plus `brains/**` (the
+  brain JSON: a variant copy, or an in-place tune backed up, validated and restored; the
+  operator commits), the logs under `plan/dsh-tasks/logs/**` and the journal under
+  `plan/dsh-tasks/reports/**`; `plan/dsh-tasks/live/**` only for a raw capture. `plan/`
+  is gitignored; the bot files under `packages/` are tracked and reviewable. Never the
+  repo root (scripts, logs, diffs); `brains/**` is the one root-level directory you may
+  edit.
 - **`packages/bot-client/src/**` is not yours.** You never edit it — that is the
   coder's lane, and a live fix there is the violation the 203 failure exposed. Your
   workspace is `proto/`; the **operator** is the only one who copies `src/` → `proto/`
diff --git a/agents/bot-task-template.md b/agents/bot-task-template.md
index 334a7f0..add2c47 100644
--- a/agents/bot-task-template.md
+++ b/agents/bot-task-template.md
@@ -13,7 +13,10 @@ build is required, the operator runs it.
 > task.** The bot-developer's turns are ~10× faster than the coder's by design. The
 > evidence is the runs table and the POC package (script/diff + migration analysis),
 > not a unit test. Do not put `src/` or `test/` in this task's Files table; the
-> coder's task is drafted from the POC only after it wins.
+> coder's task is drafted from the POC only after it wins. `brains/<file>.json` is
+> the one product-side file a run may edit — as data (the values), never code:
+> prefer a variant file run with `--brain`, validate it before the run, and restore
+> an in-place edit unless the operator keeps it (the brief's 'The brains' rules).
 >
 > Write the run's script under `packages/bot-client/probe/<name>.ts` — tracked and
 > reviewable; the **Files** table names it. The script implements the behaviour
@@ -75,6 +78,7 @@ build is required, the operator runs it.
 | <the bot session/CLI file> | conveyor-engine-arena | Read-only. The commands and the log fields. |
 | <the host/arena file> | conveyor-engine-arena | Read-only. The accept path, the seat rule. |
 | `packages/bot-client/probe/<name>.ts` | conveyor-engine-arena | **New.** The run's script (tracked, reviewable). |
+| `brains/<file>.json` | conveyor-engine-arena | **Edit / New** — only when the run tunes the brain; values only (no new keys), validated before the run, restored unless the operator keeps it. |
 | `plan/dsh-tasks/logs/<NN>-*` | conveyor-engine-arena | **New.** The raw evidence. |
 | `plan/dsh-tasks/reports/<NN>-<slug>.md` | conveyor-engine-arena | **New.** The report. |
 
diff --git a/agents/decisions.md b/agents/decisions.md
index 56978e3..3de4179 100644
--- a/agents/decisions.md
+++ b/agents/decisions.md
@@ -566,3 +566,27 @@ the file (a lint green is not a verification). The task slot puts the KB in the
 acceptance instead of a "next time"; a `none` on a behaviour change is a review
 finding. The refresh worklist itself is the review's §4 table; the K2 coverage
 lints (symbol/invariant/decision coverage) remain proposals, not gates.
+
+## D25 — The bot-developer may tune `brains/**`; the loader validates and the operator commits (2026-12-05)
+
+The bot-developer's write surface includes `brains/**`: an existing brain file, a
+variant file for a POC, and a `roles.json` entry only when the task names it. It
+excludes new schema keys, expression ops and policy shapes — `brain-json.ts` is the
+coder's — and it excludes `brains/README.md` and `dist/web/brains/`. The default
+route is a variant run with `--brain`; an in-place tune of the default is legal only
+when the task is to change the default, backed up first and restored unless the
+operator keeps it. Every edit is validated with `loadBrain` before connecting, one
+value per trial, and the operator is the only committer.
+
+**Why:** P0–P3 moved the behaviour into `brains/` so it could be tuned without code
+(235–243), and the lane already did it — `235`/`237`/`239`, commits `5bbabb7`/
+`f72c4a6`/`0e216d0` — while its brief named only `packages/bot-client/**` (minus
+`src/`) and `plan/`. A lane writing outside its brief is the 203-class failure even
+when the write is right. The default is also load-bearing: `brains/soldier-default.json`
+is `DEFAULT_BRAIN_PATH`, the coder's tests read it, and `npm run build` ships it to
+`dist/web/brains/`, so an un-restored tune changes another lane's gate (D19).
+
+**In practice:** variant first; back up an in-place default edit; validate before
+connecting; one value per trial; no new keys; `brains/README.md` read-only;
+`dist/web/brains/` never; the operator commits. The brief's three statements (lane
+table, "The brains", "Permissions and boundaries") carry the same surface.
```

## 4. Task proposals

None. The deliverable is the lane contract itself; no code follows. The first consumer
is the next bot task that tunes a brain, and the template now makes that row legal. A
`modev` lint over the write surfaces would be a new task (and a phrase lint over prose
is a fake gate — see §5).

## 5. Open loops

1. **`bot-kb` §3 refresh** (finding 3): its budget names/values are pre-doctrine. Next
   model pass rewrites the paragraph to `DEFAULT_DOCTRINE` (`replanMs 5_000`,
   `planBudgetMs 600`, `threatPlanBudgetMs 1_500`, `coldPlanBudgetMs 4_000`) and drops
   `REPLAN_MS`/`PLAN_BUDGET_MS`; the `*Last verified:*` anchor should move only after
   the read (D24). Not edited in 274.
2. **`brains/README.md` ownership.** It documents the format and says the GA harness
   "never writes to `brains/`"; it does not state the lane rule. If it should, that is a
   one-line operator/coder edit (the task names it, this pass does not make it).
3. **The sandbox profile.** The brief grants the path, but a bot session's dsh
   workspace may be scoped to the repo without `brains/`; the operator adds it there
   if a run is ever denied. The brief is the lane contract; the profile is the
   operator's. This is the operator's one action only if a denial occurs.
4. **Variant vs in-place default, and freezing a tuned default.** The task's defaults
   stand (variant + `--brain`; operator commit + JSON diff is the record). Reopen with
   the first tuned default that ships, or if the operator wants one live brain file.
5. **No gate over the write surfaces.** The role briefs are prose; the acceptance is a
   read, and a phrase lint would be a fake gate. If a contract lint is ever wanted, it
   is its own proposal.
6. **The role brief's lint count** (finding 4): the Current state sentence says six
   lints; the check prints seven. Next model pass changes "six" to "seven" and adds
   `kb-verified` to the parenthetical.

## 6. `modev` status

Nothing landed in `packages/modev`; no KB or YAML edit. `npm run modev:check` on
`e853686` before and after the edits: seven `kb-*` lints ok (count-claims, generated,
length, registry, schema, section-refs, verified), self-check passed (5 fixtures, one
finding per failure mode), 16/16 tests, exit 0. Logs:
`plan/dsh-tasks/logs/274-modev-check-before.log` and
`plan/dsh-tasks/logs/274-modev-check.log`. `npm --prefix packages/modev run validate`
was not run because the KB model did not change; the task's gate is `modev:check`.

```text
# before — 274-modev-check-before.log
modev: kb-count-claims — ok
modev: kb-generated — ok
modev: kb-length — ok
modev: kb-registry — ok
modev: kb-schema — ok
modev: kb-section-refs — ok
modev: kb-verified — ok

modev:check passed
modev: self-check passed — 5 fixtures, one finding per failure mode
ℹ tests 16
ℹ pass 16
ℹ fail 0
```

```text
# after — 274-modev-check.log
modev: kb-count-claims — ok
modev: kb-generated — ok
modev: kb-length — ok
modev: kb-registry — ok
modev: kb-schema — ok
modev: kb-section-refs — ok
modev: kb-verified — ok

modev:check passed
modev: self-check passed — 5 fixtures, one finding per failure mode
ℹ tests 16
ℹ pass 16
ℹ fail 0
```
