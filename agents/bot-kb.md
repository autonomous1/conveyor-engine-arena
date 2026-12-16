# Bot-client knowledge base

The headless bot lane in `packages/bot-client/`: connect, the world model, the
brain, the mailbox and command surface, and the live drivers. This is the layer
above `agents/codemap.md`: the map, not the index. Every claim names the file and
symbol; the codemap owns `:line`.

The codemap owns the module/line counts; the unit tests are `test/bot-*.test.ts`
and the nav/gym tests, not the drivers under `tests/`.

The lane's state — containers, keys, lifetimes — is §13.

*Last verified: 2026-12-16 @ ec92bc1.*

## 1. Boot and connect

**Owns:** one bot seat over the host's WebSocket.

`connectBot` (`connection.ts`) fetches `/arena.json` (`ArenaHelloView`), builds
the world with `createBotWorld`, optionally loads a preloaded scene graph or
regions, opens a `SocketLike` (`socket.ts`; `node-socket.ts` wraps `ws`), and
sends `helloFrame` — the fields of the browser's `connectLive` (`src/client/net.ts`)
plus `name`. The welcome is parsed by `parseWelcomeExtras` (`src/shared/bot-protocol.ts`)
and applied to the world; `WELCOME_MS` bounds the wait.

Failures are typed: `BotAuthRejected` (4401/4403) and `BotRejected` (a non-auth
refusal such as `SERVER_FULL`). A mid-sequence close is an abort, not a retry:
`reconnect` defaults to `"abort"`; `BACKOFF_START_MS`/`BACKOFF_MAX_MS` exist only
for the retry mode. The welcome seeds the owner's `hp`/`dead`, because the health
frame is change-driven — a pawn that never takes damage would have no vital.

`createBotInput` (`input.ts`) sends player-equivalent frames at
`INPUT_INTERVAL_MS`; the sequence starts at 1 and `resetSeq` restarts it on a new
welcome. Buttons carry the noclip/ascend bits.

## 2. The world model

**Owns:** the mutable arena model the brain reads each tick.

`createBotWorld` (`world.ts`) builds `BotWorld` from `WorldView` (aabbs, doors,
pickups, player spawns, pawn radius/height). The welcome fills pickups, doors,
keys, role, scope, elevators, claims, the `messages` flag, and the vital. Frames
then apply rows: spawn/update/despawn (`PoseSnapshot`), health, players, doors,
pickups, claims, `msg` batches, and grenade poses.

The accessors are the brain's whole surface: `self`, `others`, `healthOf`,
`door`/`doors`, `cabs`, `grenades`/`landed`, `claims`, `messages`, `playerIds`,
`weapon`/`ammo`, `placeOf`, `summary`, `sceneGraph`/`sceneGraphHash`, `regions`, `teamOf`.

Two rings bound memory: `MSG_RING` keeps the last 64 signal rows and `messages()`
returns a copy; `landed` keeps the last 16 stop poses. `pickupPlacements()`
deliberately keeps taken ids, so a plan can still name them. The host roster is the team truth: `teamOf` classifies a pawn; the 302 friend/foe
targets only the opposite team, an unknown team (a wander NPC) is neutral, and
the operator is never a foe.

## 3. The brain

**Owns:** the mission loop — plan, step, replan, fight — and the JSON tuning it
reads.

`runBrain`/`runMission`/`runAttack` (`brain.ts`) drive the frozen shared planner
(`src/shared/bots/goap.ts`) with the shared actions, goals, cover and state. The
brain reads the **resolved JSON brain** (`brain-json.ts`: `resolveBrainFile`/
`loadBrain`, `DEFAULT_DOCTRINE`, the policy; `--brain`/role+risk/`extends`);
`D.*` and `policy.params` are the tuning layer, not code constants. The plan
budgets (`D.plan.*`: safety 600 ms, threat 1 500 ms, cold 4 000 ms, replan 5 s),
the settle (`D.attack.faceSettleMs`), the fire band (`D.attack.fireMinM`/
`fireMaxM`), the retreat (`D.attack.retreatHp`/`retreatThreats`/`retreatThreatM`)
and the movement windows are the doctrine's. `brain-genome.ts` (`GENE_SPECS`)
and `brains/brain-search.json` are the bounded GA whitelist; `getGene`/`setGene`
never mutate the input.

### The navigation seam (R1)

`nav/` is the one movement source: `nav/service.ts` (`NavTarget` — goTo,
goToDoor, crossPortal, standAt, ride, rideTo, unlock, pickup, walkPoint —
`Navigator.navigate`, and the typed `NavState`: plan/stand/resolvedStand/
standYawSet/operatorId/sticky/collected/resolveStand/worldState), `nav/move.ts`
(the constants, geometry helpers, `createWalker`, `LowLevelNav`,
`pursuitStalled`/`approachStalled`), `nav/navigate.ts` (`navigateCrossPortal`/
`pressDoor`), `nav/failures.ts` (`NavFailureReason`, the six typed reasons),
`nav/types.ts` and `portal-queue.ts` (`PortalQueue`: FIFO within a priority, one
granted bot per door, release grants the next, TTL). A plan step maps to a
`NavTarget`; the brain calls `navigator.navigate`. The old `beginDoor`/
`chooseStand`/`walkToPlace` fallbacks (rank chain, `shut-near-side`, `landing`,
`dewedge`, door reroute, `queue-unreachable`) are deleted (344); the 325 team-door
pin/step is one source (`TEAMDOOR` is the hall→outside leaf nearest the team
centroid; no far-side door → no step), and the 325b queue holds (`QUEUE wait`/
`stand-wait`, bounded by `queueHoldMs`) remain.

A crossing is the 327 `crossPortal` macro (request the token, stable keep-right
slot, wait, align, press, the 267 passage, clear ≥1.5 m, release). The follower's
`arrived` is the arrival contract (the 336 fix removed the second 0.35 m gate);
the token releases on goal/abort/failure/clear. No alternate-target reroute
remains (`alternateTargets=0`; the 344 rows are the 337/340 baseline).

### The hunt, cover and arm

`enemiesFor` (`commands.ts`) marks **only the opposite team** as a target: an
unknown team (a wander NPC) is neutral and the operator is never a foe (302).
The 306 hunt with `foes:true` is foes-only; it switches a stalled/unplannable foe
after 15 s (1.5 m progress), blacklists it for 20 s, and `--match-until destroy`
ends on a wipe. The 307 `pursuitStalled` (path > 3 m, net < 0.5 × path over 6 s)
and 308 `approachStalled` (distance closure < 0.5 m over 6 s) feed the switch;
the 310 sample type `{x, z, at}` and 7 s prune fix the race. The 312 cover fire is
`policy.params.coverFire` (HOLD/PEEK/BURST; `burstMs`/`peekOutM`/`coverHoldMs`);
`inCover` is a real fact from the cover point and the hostile LOS. The arm keeps
a seat in its hall while local crates exist, bounds each crate (`PER_CRATE_MS`)
and blacklists a crate that reported `stuck: avoid` (313/314); weapon ids are
opaque.

Exit codes: 0 met; 2 no plan, refused, lost, `no_ammo`, died, or retreat; 3
timeout; 4 auth/seat.

## 4. Missions

**Owns:** the text order into the planner's goal.

`parseMission` (`missions.ts`) is the only text surface: `reach:<place>`,
`retrieve:<pickup>@<place>`, `patrol:<place,place,…>`, `stand:<x>,<y>,<z>[,yaw]`,
`stand:door:<id>[:in|:out]`, and `idle`. It returns a `Mission` — one goal, a
patrol loop, or a stand target; execution is `brain.ts`.

## 5. Mailbox and the command surface

**Owns:** the operator's commands in and the bot's events out.

`openMailbox` (`mailbox.ts`) creates the directory and exposes `poll`, `send`,
`writeStatus`, and notes over `inbox.ndjson`, `outbox.ndjson`, `status.json`,
`transcript.ndjson`, and `notes.md`. A row is returned at most once until the
inbox is truncated; `NOTE_MAX` bounds the note text.

`createCommandHost` (`commands.ts`) is the production interface: **22 typed
handlers** (`arm`, `goto`, `stand`, `path`, `gotoAt`, `walk`, `reload`, `hunt`,
`patrol`, `retrieve`, `getkey`, `projectile`, `seekHealth`, `takeCover`,
`returnFire`, `retreat`, `rearm`, `survive`, `defend`, `assault`, `regroup`,
`brain`), `dispatch`, `status`, `abort`, and the `CommandResult`/`CommandArtifact`/
`CommandStatus` shapes. One dispatch at a time; `TASK_TIMEOUT_MS` (180 s) clamps
a task; the packed status is trimmed to `MAX_TEXT` (256) for the host's text
frame. The `brain` command validates a JSON brain under `brains/` (≤64 KiB, the
closed schema, `force` preempts a busy task) and swaps the live seat's brain; the
old brain stays on failure. The `hunt ... foes` flag is foes-only (302/306); the
`arm` is hall-locked with a per-crate budget and a stuck-crate blacklist
(313/314); the `returnFire`/`coverFire` policy drives the 312 cover cycle.

The **team JSON** (`teams/team-a.json`/`team-b.json`; `team-json.ts` `TeamFile`/
`TeamMember`/`loadTeam`/`memberAt`/`resolveMemberBrain`) is the closed per-seat
spec: unique seats, a model in the view's choices, a brain path or role+risk that
resolves, `spawn`/`friends`/`foes`/`objective`; the loader never mutates the
view. The team brains (`brains/team-*.json`) are the members' `--brain` variants.
`ce-bot connect --team <file> --seat <n>` (and `--dry-run`) resolves the member;
an explicit `--model`/`--brain`/`--role` wins; the probe shell uses the same
member map. The team files are data, not code (301).

`tests/command-host.ts` is the driver over both: CLI, token, socket, mailbox,
recorder, trace, and the `start`→`done`/`fail` envelope. It no longer holds the
handlers — those are `commands.ts`.

## 6. The driver lane

`tests/*.ts` are live drivers: git-tracked, but not tracked in this model — no
count, no per-driver list. A driver that imports the behaviour under test
(`createCommandHost`, `runMission` from `src/`) is a **production probe**: it
verifies the port, it is not a prototype. The rapid loop's workspace is
`packages/bot-client/proto/` — a tracked fork of `src/` that the probe runner
reaches with `--tree proto` (the probes keep their canonical `../src/…` imports);
the published artifact is the diff against `src/` (D18). The
command-suite harness lives in `packages/bot-client/probe/` (the suite, its trial
table and the prototype surface); `tests/` keeps the older drivers. `tests/scenarios/*.ndjson` replay command
chains over the `msg` loopback; `tests/POCS.md` is the ledger of proven
behaviours.

## 7. Determinism

The brain and the command host take an injected clock: `BrainOptions.now` and
`CreateCommandHostOptions.now` (default `Date.now`; the 291/299). The GA harness
passes a controllable `now`; the seven wall-clock sites (the claim deadlines,
`waitForGraph`, the grid trace, `sleepRest`) stay wall-clock. The brain and the
sensor take the `splitMix` RNG from the caller; the shared planner and `aim`
state their determinism; `predict` is a pure per-`dt` model. A new hidden clock in
this lane would break replays.

## 8. Single sources

The bot imports, never copies: `bot-protocol.ts`, `wire.ts`, `arena-view.ts`,
`health.ts`, `hitscan.ts`, `look.ts`, `pickups.ts`, `nav/follow.ts`, and
`bots/goap.ts` live in `src/shared/`, one file each, shared with the host and the
browser.

The bot's own movement seam is one source: `nav/service.ts` (`Navigator`/
`NavState`/`LowLevelNav`), `nav/navigate.ts` (`navigateCrossPortal`/`pressDoor`),
`nav/move.ts` (the low-level helpers and `pursuitStalled`/`approachStalled`),
`nav/types.ts`, `nav/failures.ts`, and `portal-queue.ts`; `brain.ts` imports it.
The resolved brain is one source: `brain-json.ts` (`DEFAULT_DOCTRINE`,
`resolveBrainFile`/`loadBrain`) and `brain-genome.ts` (`GENE_SPECS`); the GA
whitelist is `brains/brain-search.json`; the team files are `teams/*.json` read by
`team-json.ts`. The shared `src/shared/nav/{route,legs,grid,path,follow}.ts`
remain the geometry/follower.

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
<!-- /generated -->

## 14. Open gaps

- The message sender (`connection.ts` `messages.say`) has no unit test: it is a
 live-session closure.
- A rejected message is silent to the sender (`stats().dropped` is operator-only);
 a msgReject frame (not yet defined) is the documented follow-up.
- **R1 gate / POCS row 56** — the 344 fallback deletion, the 345 post-unlock
  caller and the 2-bot/8-bot/16-bot rows are in; the full R1 gate/POCS row 56 and
  the 334 arm/safety/elevator and 339 live-host/load known-fails remain open.
- **R2–R4** — ORCA avoidance, the typed step runtime and the brain split remain
  the research's next phases; `brain.ts` still owns the attack/high-level loop.
- **Cover-fire tempo** — the 312 match is a silent draw; the GA tuning and G2 gate
  remain.
- The door thread's 1.5 / 0.25 / 0.4 / 0.27 corridor still has no offline suite
  (`test/nav-gym-baseline.test.ts` is the R0/R1 characterization).
