# Bot-client knowledge base — model (§11–§14)

The bot's state: the invariant index (§11), the layer map (§12), the per-container
state model (§13.1–§13.6) and the open gaps (§14). The runtime flow (§1–§8) is
in `agents/bot-flow.md`; the section numbers are the pre-split ones, so a task
that names `bot-kb` §13 still means this §13. `agents/bot-kb.md` is the index.

*Last verified: 2026-12-17 @ 2dfba8d.*

## 11. Invariant index

<!-- generated: bot.11 -->
| ID | symbol | statement | test | tag | D# | verified |
|---|---|---|---|---|---|---|
| KB-bot-11-1 | `createCommandHost` | one dispatch at a time; a second dispatch while busy rejects with `code:1,why:"busy"` | test/bot-commands.test.ts::dispatch_rejects_while_busy | — | — | 2026-12-05 @ ef07fea |
| KB-bot-11-2 | `openMailbox.poll` | a row at most once until the inbox is truncated; a truncated inbox restarts at zero | test/bot-mailbox.test.ts::mailbox_polls_only_new_rows_and_restarts_after_truncation | — | — | 2026-12-05 @ ef07fea |
| KB-bot-11-3 | `PortalQueue` | FIFO within a priority; one granted bot per door; release grants the next head; a TTL frees a lost holder | test/bot-portal-queue.test.ts::portal_queue_grants_one_at_a_time | @invariant | — | 2026-12-16 @ ec92bc1 |
| KB-bot-11-4 | `navigateCrossPortal` | request/slot/wait/align/press/thread/clear/release; the follower's arrived is the arrival contract (336); one retry; no alternate-target fallback (344) | test/bot-nav-fallback.test.ts::bot_nav_target_has_no_fallback_branches | — | — | 2026-12-16 @ ec92bc1 |
| KB-bot-11-5 | `createNavigator` | the NavTarget union (goTo/goToDoor/crossPortal/standAt/ride/rideTo/unlock/pickup/walkPoint) goes through Navigator.navigate; the typed NavState owns plan/stand/resolvedStand/standYawSet/operatorId/sticky/collected; the 325 team-door pin/step is one source | test/bot-nav-target.test.ts::bot_nav_target_accepts_every_union_kind_and_the_typed_state | — | — | 2026-12-16 @ ec92bc1 |
| KB-bot-11-6 | `createCommandHost` | the hunt's friend/foe (302) and foes-only switch/elimination (306); the arm hall-lock and crate bounds (313/314); the live brain swap (294); one dispatch at a time | test/bot-brain-arm.test.ts::arm_hall_lock_prefers_a_local_crate_over_a_nearer_other_place_one | — | — | 2026-12-16 @ ec92bc1 |
| KB-bot-11-7 | `loadTeam` | the closed team file: unique seats, a model in the view's choices, a brain path or role+risk that resolves, spawn/friends/foes/objective; the loader never mutates the view; memberAt is the per-seat member | test/bot-team-json.test.ts::team_loader_validates_the_closed_schema | @invariant | — | 2026-12-16 @ ec92bc1 |
| KB-bot-11-8 | `createBotFollower` | the R2d bot-local ORCA follower: the shared safety (shouldYield/probe/slide/contact-hold) plus linearProgram2/linearProgram3; the per-run velocity book; the doctrine.nav params; no wall-clock/random; the period-6/336 arrival | test/bot-nav-follower.test.ts::bot_follower_runs_the_orca_with_the_shared_safety_and_logs_the_params | — | — | 2026-12-17 @ 2dfba8d |
| KB-bot-11-9 | `createVelocityBook` | the fixed-tick velocity book: sorted peer ids, the 1.0 m teleport rejection, the finite-difference planar velocity; no wall-clock/random | test/bot-nav-follower.test.ts::bot_follower_velocity_book_is_fixed_tick_and_rejects_a_teleport | — | — | 2026-12-17 @ 2dfba8d |
<!-- /generated -->

## 12. Layer map

| Group | Modules | Consumer |
|---|---|---|
| connection | `connection.ts`, `socket.ts`, `node-socket.ts` | the CLI, the drivers |
| world | `world.ts` | the brain, every driver |
| brain | `brain.ts`, `missions.ts`, `predict.ts` | the CLI, the command host |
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
| KB-bot-13.2-10 | S | scene graph/regions | `graph`, `regions` | parsed | — | welcome or preload | boot-only |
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
| KB-bot-13.6-1 | B | movement target/state | `NavTarget`/`NavState` (`nav/service.ts`) | the 9 target kinds; plan/stand/resolvedStand/standYawSet/operatorId/sticky/collected | — | `Navigator.navigate`/the target setter | per target step; sticky/collected per goal |
| KB-bot-13.6-2 | B | portal reservations | `PortalQueue`/`portalQueue` (`portal-queue.ts`) | tickets/grants per door | door id → active/rows | `request`/`release`/`expire` | per crossing; the TTL frees a lost holder |
| KB-bot-13.6-3 | B | velocity history | `VelocityBook` (`nav/velocity.ts`), the per-run book in the NavContext | sorted peer/self poses; ticks/jumps | — | `observe`/`createVelocityBook` | per brain run; the fixed virtual tick |
<!-- /generated -->

## 14. Open gaps

- The message sender (`connection.ts` `messages.say`) has no unit test: it is a
 live-session closure.
- A rejected message is silent to the sender (`stats().dropped` is operator-only);
 a msgReject frame (not yet defined) is the documented follow-up.
- **R1 gate / POCS row 56** — landed: the 341/343/344/345 rows and the 330-added
  row 56; the 334 arm/safety/elevator (346/347) and 339 live-host/load are
  separate follow-ups.
- **R2 coder migration / R3** — 351 ported the R2d follower/velocity/shared
  safety/`doctrine.nav` to `src`; the R2 exit is functional (POCS row 57
  landed); the R2d contacts/wall remain above the R1 final; the 0 collisions/
  0.5 bot/s/stuck readiness remains before R5. The R3 typed step runtime is the
  next phase; the 346/347/339 are separate.
- **R3–R4** — the typed step runtime and the brain split remain the research's
  next phases; `brain.ts` still owns the attack/high-level loop.
- **Cover-fire tempo** — the 312 match is a silent draw; the GA tuning and G2 gate
  remain.
- The door thread's 1.5 / 0.25 / 0.4 / 0.27 corridor still has no offline suite
  (`test/nav-gym-baseline.test.ts` is the R0/R1 characterization).
