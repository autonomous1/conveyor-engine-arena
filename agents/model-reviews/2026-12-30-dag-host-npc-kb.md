# Model review — DAG production + host-NPC stack KB sweep (2026-12-30)

## Scope

Swept the current tree at `4be44fa` (508) against the 490-508 reports and the
source: the 486-489 DAG point-nav migration, 490 shared DAG route, 491-495 host
NPC migration/launcher, 496 old host stack/shared nav-port removal, 501 host
cleanup, 504 team patrol places, 505-508 NPC wander stack, plus the 508 thin
entry and the current host/build counts. The KB was last verified against the
pre-486 state; the current source has since moved: the bot point/place nav is
the DAG, the shared `planPath`/`planLegs`/grid/follower port is removed, and the
host NPCs are the 495 launcher's bot-client instances using the 505/506/507/508
stack.

The starting `modev:check` failures were the new host/shared/bot exports outside
the coverage baseline, the stale 224-row matrix, and the
`createArenaHost` row saying `—` while the code now carries the 494 NPC-seat
`@invariant`.

## Findings

1. **Production navigation is no longer the shared grid.** The 486-489 bot point
   nav is `planPointDag`/`planDagLegs` with the 412 DAG sensor/gap and exact
   capsule/AABB follower; the 490 shared DAG route was added and the 496 removed
   the shared `planPath`/`planLegs`/grid/follower port. The old KB said the
   production brain still used the shared route/grid and R2 follower; it now
   records the DAG production and the retained route/region/planWedge/helper
   surface. The 415/416 0-collision gate, 484/486/488 wall tables and 505
   no-target remain the readiness gaps.
2. **The host NPC stack is the 491-508 migration, not the old host brain.** The
   494 first-class NPC seat preserves the agent's id/place/team/loadout; the 495
   launcher starts 8 `ce-bot` children with `npcLaunchSpecs`/`npcPatrolPlaces`
   and the 498 `--seat`/`--team`; 496 removed the host `bot-brain`/`bot-sense`/
   `WanderNav` and the shared nav port; 501 removed the dead host label/fire
   hooks; 504 scopes the team patrol places (10/team, union 20) and rotates the
   seats; 505 adds the standalone `npc-default`/wander goal set; 506 makes the
   `npc` role own wander even with the launcher's patrol argv; 507 adds the
   command-host `wander` and the 16-seat shell; 508 copies the stack into `src`.
   The host loop is plant-only; the old host bot state rows were deleted.
3. **The counts moved, and the reports were off by a little.** The current
   `brain.ts` is 1,544 lines (the 508 report says 1,541) against the 355
   thin-entry budget; the current `CommandName`/`HANDLERS` has 23 names (the 508
   report says 21→22, and the old KB said 22); the public export surface is 50
   names; the gene set is 52 (the 420 <=50 cap remains red). The KB now uses the
   source counts.
4. **The DAG and scale values changed.** The exact DAG is 7,080 triangles, 182
   nodes, hash `e9499bc4` (the old `5bd3942c` is stale); 1,654 collision AABBs;
   98 doors; 4 cabs; 192 pickups; 17 agents (8 host NPCs + 9 players). The
   shared exact-DAG/dynamic-overlay rows and the host flow scale are updated.
5. **The build/deploy and trust boundaries moved.** `npm run build` now includes
   `build:bot`; the host main launches 8 NPC children when `npcInstances` is true
   (default), with `ARENA_NPC_TOKEN_FILE`, `--no-npcs`/`ARENA_NO_NPCS`, and
   `ARENA_NPC_LOG_FILE`. The QA token and the bot/NPC token are distinct; the
   host's auth-claim role wins over the hello role. The full build still stops
   at the pre-existing `check:web` soldier-default gate.
6. **The host state model had retired rows.** `KB-host-13.1-6` (wanderNav),
   `KB-host-13.2-8` (botSense/botBrain/botLabels), `KB-host-13.4-7`
   (wanderWalks) and `KB-host-13.4-9` (botIds) were removed; the fire gates no
   longer have `botGates`; the agent records note the legacy `WanderAgent` fields
   are dead. Added rows for `startHostLoop`, `npcPatrolPlaces`,
   `npcLaunchSpecs`, `npcLauncherRequested` and `NpcLaunchSpec`.
7. **The shared nav state model had retired rows.** Removed `KB-shared-13.4-3`
   (occupancy grid); updated `navBoxes`, plans and sense rows; added
   `resolveDagNode`/`dagMacroPath` rows; the `planWedge` statement now describes
   the bot planner and the 496 removal; the exact-DAG hash is `e9499bc4`.
8. **The bot state/model needed the NPC stack.** Added `missionForRole`,
   `npcJudge`, `chooseWanderTarget`, `runMission`, `parseCommand`, `npcTuning`,
   `openOnlyGate`, `chooseFleeTarget`, `routeOutOpen`, `splitMix`; added the
   session seat request/identity, the DAG scene state and the production DAG
   state rows; corrected `createCommandHost` to the wander handler and the
   23-name command surface.
9. **The client's bot-label option is now host-unused.** The 501 cleanup removed
   the host label/fire hooks; the protocol frame and client render/option remain.
   The client view now records that distinction and is verified at `4be44fa`.

## Edits

- `agents/bot-flow.md` / `bot-model.md`: replaced the partial/gym-only DAG
  section with the production 486-489 DAG, the 491-508 host NPC stack, the
  23-command/wander surface, the 50-name/52-gene counts, the DAG/current open
  gaps and the current single-source list.
- `agents/host-flow.md` / `host-model.md`: plant-only loop, 494 seat/495
  launcher, 496/501 removals, 504 team places, current scale/DAG, the retired
  host state rows and the launcher/508 caveats.
- `agents/shared-flow.md` / `shared-model.md`: the 496 nav-port removal, the
  retained route/region/planWedge/AABB/helper surface, the exact-DAG hash and
  scale, the shared-core/host-retirement wording.
- `agents/KB-INDEX.md`, `KB-CONTEXT.md`, `KB-DEPLOYMENT.md`, `KB-QUALITY.md`,
  `KB-RISKS.md`, `KB-GLOSSARY.md`: current line budgets, row counts, 39 tag
  gaps, 64/1294 coverage, QA/NPC token roles, launcher/build:bot, host-NPC
  terms, the thin-entry/genome-cap reds and the DAG/current readiness text.
- `agents/client-flow.md` / `agents/client-model.md` (via `packages/modev/data/client-model.yaml`):
  the host `bot-label` frames are gone (501); the client `botLabels` option is
  host-unused; the protocol/render stay.
- `packages/modev/data/{bot,host,shared}-model.yaml`: the rows above; generated
  `agents/KB-TRACE.md` and `agents/KB-GRAPH.json` are 237 rows/nodes.
- `packages/modev/data/coverage-baseline.json`: deliberate re-baseline for the
  remaining new exports; `packages/modev/test/{coverage,kb-schema,graph}.test.mjs`
  count guards updated (1294/64, 237 rows, host §13 S 10).

## Verification

- `npm run modev:check` — passed.
- `npm --prefix packages/modev run verify` — 44/44.
- `node packages/modev/cli.mjs drift` — no drift.
- `npm run codemap:check` — up to date.
- Health: `64/1294 exports (4.9%), 42 tagged rows / 39 tag gaps, 0 stale rows,
  worst host-flow 303/312 (9 free), 3 near the cap`.
- Generated: `KB-TRACE.md` 237 rows (70 invariants), `KB-GRAPH.json` 237 nodes.

## Open loops

- 508 thin-entry: `brain.ts` 1,544 lines vs ~1,200; designer decides raise vs
  split.
- 505 no-target (minTargets 2), 415/416 0-collision, 484/486/488 wall, 486 hunt
  timing, 495 4v4 `team c`, 507 command-suite target threshold and 485 wall.
- 420 gene cap: 52 `GENE_SPECS` vs <=50.
- The 508 host-NPC production parity and the 507 `--npc` combined shell remain
  the next verification; the 495 launcher needs a built `dist/ce-bot.mjs` from
  the 508 tree; the full build still stops at the pre-existing `check:web`
  soldier-default gate.
- The 493 driver's old-host reference remains a 496 leftover.
