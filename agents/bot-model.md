# Bot-client knowledge base — model (§11–§14)

The bot's state: the invariant index (§11), the layer map (§12), the per-container
state model (§13.1–§13.6) and the open gaps (§14). The runtime flow (§1–§8) is
in `agents/bot-flow.md`; the section numbers are the pre-split ones, so a task
that names `bot-kb` §13 still means this §13. `agents/bot-kb.md` is the index.

*Last verified: 2026-12-30 @ 4be44fa.*

## 11. Invariant index

<!-- generated: bot.11 -->
| ID | symbol | statement | test | tag | D# | verified |
|---|---|---|---|---|---|---|
| KB-bot-11-1 | `createCommandHost` | one dispatch at a time; a second dispatch while busy rejects with `code:1,why:"busy"` | test/bot-commands.test.ts::dispatch_rejects_while_busy | — | — | 2026-12-05 @ ef07fea |
| KB-bot-11-2 | `openMailbox.poll` | a row at most once until the inbox is truncated; a truncated inbox restarts at zero | test/bot-mailbox.test.ts::mailbox_polls_only_new_rows_and_restarts_after_truncation | — | — | 2026-12-05 @ ef07fea |
| KB-bot-11-3 | `PortalQueue` | FIFO within a priority; one granted bot per door; release grants the next head; a TTL frees a lost holder | test/bot-portal-queue.test.ts::portal_queue_grants_one_at_a_time | @invariant | — | 2026-12-16 @ ec92bc1 |
| KB-bot-11-4 | `navigateCrossPortal` | request/gate/align/press/cross/doneClaim/clear/release; the 405 token/queue and the 419 rank gate (lead first; followers wait on the previous done claim); the slot follows the live queue head; press on `arrived` or the `doorInReach` use-volume overlap (464); the R3 runtime owns the one retry; no alternate-target fallback (344) | test/bot-nav-slot.test.ts::r5_crossPortal_slot_follows_the_live_queue_head | @invariant | — | 2026-12-27 @ 428f6d6 |
| KB-bot-11-5 | `createNavigator` | the NavTarget union (goTo/goToDoor/crossPortal/standAt/standAlt/ride/rideTo/unlock/pickup/walkPoint) goes through Navigator.navigate; the typed NavState owns plan/stand/resolvedStand/standYawSet/operatorId/sticky/collected; the 325 team-door pin/step is one source | test/bot-nav-target.test.ts::bot_nav_target_accepts_every_union_kind_and_the_typed_state | — | — | 2026-12-18 @ 3870b9f |
| KB-bot-11-6 | `createCommandHost` | one dispatch at a time; the `wander` handler (one of the 23 command names) runs the 505 wander mission for npc-role seats only (soldier seats get `not-npc`); the hunt friend/foe (302) and foes-only switch (306); the arm hall-lock/crate bounds (313/314); the live brain swap (294); the P1 policy gate and the arm honest-only code 0 (411) | test/bot-brain-arm.test.ts::arm_hall_lock_prefers_a_local_crate_over_a_nearer_other_place_one | — | — | 2026-12-30 @ 4be44fa |
| KB-bot-11-7 | `loadTeam` | the closed team file: unique seats, a model in the view's choices, a brain path or role+risk that resolves, spawn/friends/foes/objective; the loader never mutates the view; memberAt is the per-seat member | test/bot-team-json.test.ts::team_loader_validates_the_closed_schema | @invariant | — | 2026-12-16 @ ec92bc1 |
| KB-bot-11-8 | `createBotFollower` | the R2d bot-local ORCA follower: the shared safety (shouldYield/probe/slide/contact-hold) plus linearProgram2/linearProgram3; the per-run velocity book; the doctrine.nav params; the 486/489 DAG sensor/gap local and exact capsule/AABB probes with no occupancy grid; no wall-clock/random; the period-6/336 arrival | test/bot-nav-follower.test.ts::bot_follower_runs_the_orca_with_the_shared_safety_and_logs_the_params | — | — | 2026-12-30 @ 4be44fa |
| KB-bot-11-9 | `createVelocityBook` | the fixed-tick velocity book: sorted peer ids, the 1.0 m teleport rejection, the finite-difference planar velocity; no wall-clock/random | test/bot-nav-follower.test.ts::bot_follower_velocity_book_is_fixed_tick_and_rejects_a_teleport | — | — | 2026-12-17 @ 2dfba8d |
| KB-bot-11-10 | `createStepRuntime` | one Step instance per action/target across safe replans; a target change cancels; a committed crossing suppresses safety/threat/door/pickup; failed and stuck share one retry and an exhausted entry persists for the run | test/bot-nav-runtime.test.ts::committed_protected | — | — | 2026-12-18 @ 3870b9f |
| KB-bot-11-11 | `Step` | the runtime owns the crossing's committed flag; the seam's onGoal/onAbort hooks release the token on completion or abort | test/bot-nav-runtime.test.ts::committed_abort_hook | @invariant | — | 2026-12-18 @ 3870b9f |
| KB-bot-11-12 | `createMissionSense` | the sense imports no policy/planner/steps module and reads only the session plus its injected options | test/bot-brain-split.test.ts::brain_split_import_graph | @invariant | — | 2026-12-18 @ 3870b9f |
| KB-bot-11-13 | `choosePlan` | the plan cache and the team door pin/crossing guard stay in the brain entry; the planner only chooses the plan | test/bot-brain-split.test.ts::brain_split_keeps_the_loop_and_the_team_pin_in_the_brain | @invariant | — | 2026-12-18 @ 3870b9f |
| KB-bot-11-14 | `createStepBinding` | each plan-step kind has one binder and the step adapters choose no stand/door/route | test/bot-plan-seams.test.ts::plan_step_map_covers_every_kind | @invariant | — | 2026-12-18 @ 3870b9f |
| KB-bot-11-15 | `createDagRangeSensor` | the 412 DAG range-finder in the production bot follower (486/489): the full/sliding/attention fan, a world-space surface cache and a fresh door/lift/prop/pawn overlay; the 496 removed the shared grid port; the bot's point nav is DAG | — | — | — | 2026-12-30 @ 4be44fa |
| KB-bot-11-16 | `createGapPlanner` | the 412 follow-the-gap local planner in the production bot follower (486/489): goal-in-gap, commit/hysteresis, final approach, 392 braking and 416 escapeNow; reports 405 token-wait and never opens a door | test/bot-nav-gap.test.ts | — | — | 2026-12-30 @ 4be44fa |
| KB-bot-11-17 | `missionForRole` | the npc brain role selects the 505 wander mission; other roles keep the parsed mission (the team/soldier patrol); the launcher's --goal patrol is preserved as missionGoal; applied at CLI spawn before connect (506) | — | — | — | 2026-12-30 @ 4be44fa |
| KB-bot-11-18 | `npcJudge` | the old host arbiter reproduced for the standalone npc-default: wander 1, escape 6, evade 8.5/9.5, fightback 9, cover +1 and the old latches; the 505 GOALPARITY 10/10; the NPC goal set is wander/escape/evade/fightback only | — | — | — | 2026-12-30 @ 4be44fa |
| KB-bot-11-19 | `chooseWanderTarget` | the old WanderNav random region-centre/local-own-place sampler with the open-only route; each candidate is validated by a full planPointDag; the 505 8-NPC wander; not the team patrol | — | — | — | 2026-12-30 @ 4be44fa |
| KB-bot-11-20 | `runMission` | the mission loop: patrol (the 504 team places) and the 505 wander (npc role); the 505 old goal set; the 506 death/respawn resume; openOnly/stop/leg-window seams; the 508 production copy; no new behavior test | — | — | — | 2026-12-30 @ 4be44fa |
| KB-bot-11-21 | `parseCommand` | the `wander` command (one of the 23 command names; minutes default 1440, range 0.5-1440); the npc-policy `not-npc` guard; the 507 command host handler, migrated in 508 | test/bot-commands.test.ts::parse_command_accepts_every_handler | — | — | 2026-12-30 @ 4be44fa |
| KB-bot-11-22 | `npcTuning` | the old host NpcTuning defaults read from the npc policy params; the 505 npc-default brain; the four old goals/priorities | — | — | — | 2026-12-30 @ 4be44fa |
| KB-bot-11-23 | `openOnlyGate` | the 505 wander gate: only open leaves are traversed, shut leaves masked/locked; the door press/crossPortal/unlock actions are filtered from the wander leg policy | — | — | — | 2026-12-30 @ 4be44fa |
| KB-bot-11-24 | `chooseFleeTarget` | the old host flee picker: the nearest cover/far/away target; part of the 505 standalone npc-default evade/escape set | — | — | — | 2026-12-30 @ 4be44fa |
| KB-bot-11-25 | `routeOutOpen` | the 505 wander open-only route check: the route to outside is planRoute with the open-only gate; no door press/crossPortal; the Escape fallback uses it | — | — | — | 2026-12-30 @ 4be44fa |
| KB-bot-11-26 | `splitMix` | the deterministic splitmix RNG the 505 WanderNav/npcJudge sampler takes; no Math.random; the same caller-injected clock/RNG rule as the brain | — | — | — | 2026-12-30 @ 4be44fa |
<!-- /generated -->

## 12. Layer map

| Group | Modules | Consumer |
|---|---|---|
| connection | `connection.ts`, `socket.ts`, `node-socket.ts` | the CLI, the drivers |
| world | `world.ts` | the brain, every driver |
| brain | `brain.ts`, `brain/{sense,policy,planner,steps,runtime}.ts`, `missions.ts`, `predict.ts` | the CLI, the command host |
| commands/mailbox | `commands.ts`, `mailbox.ts` | the command-host driver |
| input | `input.ts` | the connection |

## 13. Bot state model

**Owns:** the lane's containers, keys, and lifetimes. The flows are §1–§6; the
cross-layer contract is `agents/shared-model.md` §13.

### 13.1 Session

<!-- generated: bot.13.1 -->
| ID | tag | state | container / owner | element type | key → value | written by | lifetime |
|---|---|---|---|---|---|---|---|
| KB-bot-13.1-1 | B | owned pawn | `ownedId` (`connection.ts`) | number | — | welcome | per session |
| KB-bot-13.1-2 | B | input sequence | `inputSeq` (`input.ts`) | number | — | `sendInput` | monotonic; reset by `resetSeq` |
| KB-bot-13.1-3 | B | reconnect policy | `reconnect` | `"auto" \| "abort"` | — | `connectBot` | per session |
| KB-bot-13.1-4 | X | socket | `SocketLike` (`socket.ts`) | `ws` / browser socket | — | `connectBot` | per session |
| KB-bot-13.1-5 | B | live blocker | `BotSession.blockedBy` / `welcomeBlockedBy` (`connection.ts`) | `BlockedBy \| undefined` | — | `asSnapshot` frames / the welcome | per snapshot; absent when free; the welcome field is connect-time |
| KB-bot-13.1-6 | B | host seat request/identity | `BotSession.seat`/`team`/`role` (`connection.ts`) | the hello seat/team/role/name; the host welcome/players | — | `connectBot` hello; welcome/players frames | per session; seat is the owned agent once welcomed |
<!-- /generated -->

### 13.2 World

<!-- generated: bot.13.2 -->
| ID | tag | state | container / owner | element type | key → value | written by | lifetime |
|---|---|---|---|---|---|---|---|
| KB-bot-13.2-1 | S | pawn rows | `BotWorld` pawn map | `PawnPose` | entity id → pose | snapshot rows | per session |
| KB-bot-13.2-2 | B | health rows | `health` map | `{hp,dead}` | entity → vital | health frames, welcome | per session |
| KB-bot-13.2-3 | B | doors | `doors` map | `DoorState` | door id → open/locked | welcome, door frames | per session |
| KB-bot-13.2-4 | B | pickups | `pickups` set | placement id | — | welcome, pickup frames | until taken |
| KB-bot-13.2-5 | B | keys | `keys` set | key id | — | welcome, key frames | per session |
| KB-bot-13.2-6 | B | claims | `claims` map | `ClaimRow` | goal key → owner/expires | `claims` frames | until released or expired |
| KB-bot-13.2-7 | B | signals | `messages` ring | `MsgRow[64]` | — | `msg` frames | ring; oldest dropped |
| KB-bot-13.2-8 | B | landed | `landed` ring | `GrenadePose[16]` | — | stop poses | ring; oldest dropped |
| KB-bot-13.2-9 | S | player ids | `playerIds` set | entity id | — | `players` frames | per session |
| KB-bot-13.2-10 | S | scene graph/regions/DAG | `graph`, `regions`, `spatialDAG` | parsed; the arena-1 e9499bc4 DAG | — | welcome or preload | boot-only |
| KB-bot-13.2-11 | B | collision radius | `world.pawnRadius` / `PawnPose.radius` (`world.ts`) | self view.radius (owned player 0.45; QA/unowned 0.4; static fallback) | — | the self snapshot `view.radius` | per self view; static fallback before the first self view |
<!-- /generated -->

### 13.3 Command host

<!-- generated: bot.13.3 -->
| ID | tag | state | container / owner | element type | key → value | written by | lifetime |
|---|---|---|---|---|---|---|---|
| KB-bot-13.3-1 | B | busy task | `busy` (`commands.ts`) | `{id,name}` | — | `dispatch` | one at a time; `TASK_TIMEOUT_MS` 180 s |
| KB-bot-13.3-2 | B | abort | `abortRequested` | boolean | — | abort command | one task |
| KB-bot-13.3-3 | B | last result | `lastResult` | `{id, ok}` | — | dispatch end | replaced per command |
| KB-bot-13.3-4 | B | status | packed body | ≤ `MAX_TEXT` 256 | — | dispatch | per command |
| KB-bot-13.3-7 | B | crossing guard | `lastDoorDone`, `pendingDoor` (`DoorDone`) | `{id, at, place}` | — | door-step done, place change | 10 s window; one shot |
| KB-bot-13.3-9 | B | live brain override | `brainPath`, `preempted` (`commands.ts`) | path + the busy task | — | `brainUpload` (`brain` command) | per live seat; the old brain on failure; `force` preempts |
| KB-bot-13.3-10 | B | hunt target/blacklist | `tgt`, `blacklist`, `huntStart` (`commands.ts`) | foe id → expiry | — | the `hunt` handler | per hunt; 15 s switch, 20 s blacklist |
| KB-bot-13.3-11 | B | arm crate choice | `tried`, `stuckCrates`, `PER_CRATE_MS` (`commands.ts`) | crate id set + the pin | — | the `arm` handler | per arm; a stuck crate is skipped |
<!-- /generated -->

### 13.4 Mailbox

<!-- generated: bot.13.4 -->
| ID | tag | state | container / owner | element type | key → value | written by | lifetime |
|---|---|---|---|---|---|---|---|
| KB-bot-13.4-1 | B | inbox offset | `offset` (`mailbox.ts`) | bytes | — | `poll` | per process; truncation resets |
| KB-bot-13.4-2 | S | recorder files | inbox/outbox/status/transcript/notes | lines | — | `openMailbox` | directory lifetime |
<!-- /generated -->

### 13.5 Lifetime rules

- A close ends the session; the drivers never retry into a restarting host.
- The welcome seeds `hp`/`dead`; every later vital is a change frame.
- `MSG_RING` and `landed` drop the oldest row, never grow.
- `TASK_TIMEOUT_MS` clamps a command's seconds; the status is trimmed to `MAX_TEXT`.

### 13.6 Navigation service

<!-- generated: bot.13.6 -->
| ID | tag | state | container / owner | element type | key → value | written by | lifetime |
|---|---|---|---|---|---|---|---|
| KB-bot-13.6-1 | B | movement target/state | `NavTarget`/`NavState` (`nav/service.ts`) | the 10 target kinds; plan/stand/resolvedStand/standYawSet/operatorId/sticky/collected | — | `Navigator.navigate`/the target setter | per target step; sticky/collected per goal |
| KB-bot-13.6-2 | B | portal reservations | `PortalQueue`/`portalQueue` (`portal-queue.ts`) | tickets/grants per door | door id → active/rows | `request`/`release`/`expire` | per crossing; the TTL frees a lost holder |
| KB-bot-13.6-3 | B | velocity history | `VelocityBook` (`nav/velocity.ts`), the per-run book in the NavContext | sorted peer/self poses; ticks/jumps | — | `observe`/`createVelocityBook` | per brain run; the fixed virtual tick |
| KB-bot-13.6-4 | B | DAG scan/cache | `createDagRangeSensor` (`nav/dag-sensor.ts`) | surface-cache cells; scan intervals; cache scope | — | `scan` | per bot world in the production follower (486/489); cache scope fixed at creation; no occupancy grid |
| KB-bot-13.6-5 | B | gap commit/hysteresis | `createGapPlanner` (`nav/gap.ts`) | commit ticks; last target | — | `plan` | per planner; across plans; production follower (486/489) |
<!-- /generated -->

### 13.7 Step runtime

The R3 typed step runtime's per-run state (the R4 split keeps `brain/runtime.ts` as
the owner of the step lifecycle).

<!-- generated: bot.13.7 -->
| ID | tag | state | container / owner | element type | key → value | written by | lifetime |
|---|---|---|---|---|---|---|---|
| KB-bot-13.7-1 | B | step entries | `StepRuntime` entries/activeKey (`brain/runtime.ts`) | action/target → {step, retries, exhausted} | `kind:arg` → entry | `resolve`/`failed`/`stuck`/`done`/`abort` | per brain run; an exhausted entry persists; a pending retry is cancelled by a target change |
| KB-bot-13.7-2 | B | committed crossing suppression | `Step.committed`, `PROTECTED_REPLANS` (`brain/runtime.ts`) | four protected replan reasons | — | `createStepRuntime`/`suppress` | while the committed crossing is live; the step keeps its state |
| KB-bot-13.7-3 | B | exhausted actions | `blockedActions` (`brain.ts`) and the runtime exhausted entry | blocked action ids | — | the second failed/stuck result; the planner filters it | for the run; the primary action is never re-created |
<!-- /generated -->

## 14. Open gaps

- The message sender (`connection.ts` `messages.say`) has no unit test: it is a
 live-session closure.
- A rejected message is silent to the sender (`stats().dropped` is operator-only);
 a msgReject frame (not yet defined) is the documented follow-up.
- **R1/R2/R3/R4** — R1 landed (POCS row 56); the R2 coder migration (351) landed
  and the R2 exit is functional (row 57); the R3 typed step runtime, committed
  suppression, shared failed/stuck one retry and alternative stand landed (355;
  the shared half is 359; row 58 and the 360 parity); the R4 brain split landed
  (361; row 59) and the 362 product-`src` parity matches the 332/360 rows
  field-for-field with the runtime check 11/11. The R3 functional exit: the 2-bot
  door and 8-bot door/cover rows at R2, corridor 15/16, room 16/16 (aggregate
  31/32 at R2); the corridor 15/16 and the 0 collisions/0.5 bot/s/stuck final
  readiness remain before R5 (333). The 346/347/339 are separate.
- **Navigation readiness (2026-12-30)** — the bot point nav is the 486-489 DAG
  (`planPointDag`/`planDagLegs`, the 412 sensor/gap production); the 496 removed
  the shared `planPath`/`planLegs`/grid/follower port; the 505/506/507/508 host
  NPC wander stack is in `src`. Open: 415/416 0-collision, 484/486/488 wall,
  505 no-target (minTargets 2), 507 target threshold, 486 hunt timing, the 508
  thin-entry (`brain.ts` 1,544 vs ~1,200), 13 pre-existing bot-scope reds and
  the 420 gene cap (52 genes). The 466/468/469/470 series is historical; the
  471 migration put the 469 guard/470 A creep floor in `src`.
- **Host NPC migration (491-508)** — 494 first-class seat, 495 launcher, 496 old
  host stack/shared port removal, 501 cleanup, 504 team places, 505 npc-default,
  506 missionForRole, 507 wander command/16-seat shell, 508 src migration; the 8
  host NPCs are external bot-client instances. 505 no-target, 508 thin-entry,
  the 495 4v4 team c and the 507 shell remain open.
- **Genome** — 52 `GENE_SPECS` vs the 420 <=50 cap; the 470 A `creepFloor` is the
  latest; the cap test remains red.
- **Cover-fire tempo** — the 312 match is a silent draw; the GA tuning and G2 gate
  remain.
- The door thread's 1.5 / 0.25 / 0.4 / 0.27 corridor still has no offline suite
  (`test/nav-gym-baseline.test.ts` is the R0/R1 characterization).
