# Bot-client knowledge base — flow (§1–§8)

The runtime flow of the bot client: connect, the world model, the brain, the
missions, the mailbox and command surface, the driver lane, determinism and the
single sources. The lane's state — containers, keys, writers, lifetimes — is
`bot-model.md` §13. `agents/bot-kb.md` is the index; the codemap owns the module
and line counts.

*Last verified: 2026-12-30 @ 4be44fa.*

## 1. Boot and connect

**Owns:** one bot seat over the host's WebSocket.

`connectBot` (`connection.ts`) fetches `/arena.json` (`ArenaHelloView`), builds
the world with `createBotWorld`, optionally loads a preloaded scene graph or
regions, opens a `SocketLike` (`socket.ts`; `node-socket.ts` wraps `ws`), and
sends `helloFrame` — the fields of the browser's `connectLive` (`src/client/net.ts`)
plus `name`; the 492/498 hello also carries `seat`/`team`/`role`, which the 494
host NPC seat reads. The welcome is parsed by `parseWelcomeExtras`
(`src/shared/bot-protocol.ts`) and applied to the world; `WELCOME_MS` bounds the
wait. The 495 launcher passes `--seat`/`--team`; the `npc` role selects the 505
wander mission (506).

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
`weapon`/`ammo`, `placeOf`, `summary`, `sceneGraph`/`sceneGraphHash`, `regions`,
`spatialDAG` (the arena-1 `e9499bc4` DAG), `teamOf`.

Two rings bound memory: `MSG_RING` keeps the last 64 signal rows and `messages()`
returns a copy; `landed` keeps the last 16 stop poses. `pickupPlacements()`
deliberately keeps taken ids, so a plan can still name them. The host roster is the team truth: `teamOf` classifies a pawn; the 302 friend/foe
targets only the opposite team, a host NPC (team `npc`) is neutral, and
the operator is never a foe.

## 3. The brain

**Owns:** the mission loop — plan, step, replan, fight — and the JSON tuning it
reads.

The R4 split (332 POC, 361 coder migration; the 362 product-`src` parity matches
the POC rows field-for-field) keeps `brain.ts` as the thin mission entry/wiring
and frames the rest: `brain/sense.ts` (the session observations, the
policy observation, the door/pickup watches, the team centroid, the graph wait),
`brain/policy.ts` (the policy → GOAP adapter: facts/actions/goals, the combat goal
choice, the heuristic, the grounding), `brain/planner.ts` (the plan choice:
budgets, the per-goal heuristic/action set, the `chooseCombatGoal` call, the safety cold
retry and the 246 `replanWithout`), `brain/steps.ts` (the action-id step binders,
`STEP_BINDERS`, the attack/pursuit helpers and `runAttack`) and the R3
`brain/runtime.ts` (the typed step runtime). `runBrain`/`runMission` stay the
entry; the 50-name public export surface is preserved. The frozen shared planner
(`src/shared/bots/goap.ts`) with the shared actions, goals, cover and state is
unchanged.

The brain reads the **resolved JSON brain** (`brain-json.ts`: `resolveBrainFile`/
`loadBrain`, `DEFAULT_DOCTRINE`, the policy; `--brain`/role+risk/`extends`);
`D.*` and `policy.params` are the tuning layer, not code constants. The plan
budgets (`D.plan.*`: safety 600 ms, threat 1 500 ms, cold 4 000 ms, replan 5 s),
the bounded exhausted wait (`doctrine.plan.exhaustedWaitMs` 1 500) and the
alternative-stand penalty (`doctrine.plan.altStandPenaltyM` 1.0), the settle
(`D.attack.faceSettleMs`), the fire band (`D.attack.fireMinM`/`fireMaxM`), the
retreat (`D.attack.retreatHp`/`retreatThreats`/`retreatThreatM`) and the movement
windows are the doctrine's. `brain-genome.ts` (`GENE_SPECS`) and
`brains/brain-search.json` are the bounded GA whitelist (52 genes; the 470 A
`creepFloor` is the latest; the 420 <=50 cap test remains red); `getGene`/
`setGene` never mutate the input. The 508 migration puts the 505/506 mission in
`brain.ts`, which is 1,544 lines vs the 355 thin-entry budget (test red).

### The R3 step runtime (355)

`brain/runtime.ts` owns the step lifecycle and step state: one typed `Step` per
action/target (`kind:arg`) across safe replans; a target change cancels the old
instance (its `onAbort` releases a crossing token); a committed crossing
(`isCrossingStep`: crossPortal/goToDoor/goTo:outside) keeps its state. While a
committed crossing is live the runtime suppresses the four protected replan
reasons (`PROTECTED_REPLANS`: safety/threat/door/pickup) before the planner runs
(`STEP hold`); `failed` and `stuck` share one retry per action/target, and the
second result exhausts the entry, which persists for the run. After the bounded
`exhaustedWaitMs` the planner filters the blocked action and chooses a different
action; the R3d alternative `standAlt:<key>` action/point lives in `src/shared`
(the shared `alternativeStandAction`/`alternativeStandPoint`, 359) and is
grounded by `groundActions` with the penalty. The R3 functional exit: the 2-bot
door and 8-bot door/cover rows at R2, corridor 15/16, room 16/16 (aggregate
31/32 at R2); the corridor 15/16 and the 0 collisions/0.5 bot/s/stuck final
readiness remain before R5. The runtime check is 11/11
(`test/bot-nav-runtime.test.ts`).

### The navigation seam and crossing

`nav/` is the one movement source: `nav/service.ts` (`NavTarget` — goTo,
goToDoor, crossPortal, standAt, standAlt, ride, rideTo, unlock, pickup, walkPoint —
`Navigator.navigate`, the typed `NavState`), `nav/move.ts` (the constants,
geometry helpers, `createWalker`, `planPointDag`/`planDagLegs`, the 402/403
`planWedge`), `nav/navigate.ts` (`navigateCrossPortal`/`pressDoor`),
`nav/failures.ts` (the typed reasons), `nav/types.ts` and `portal-queue.ts`
(`PortalQueue`). The 469 `beginStand` wedge guard and 470 A `creepFloor` are in
`src` (471); the 466/468 are history. A crossing is the 327/405 `crossPortal`
macro: 405 token, 419 rank gate (lead first; followers wait on the prior done
claim), live queue-head slot, align, press, cross, doneClaim, clear ≥1.5 m,
release. The 464 press also accepts `doorInReach`; the R3 runtime owns the one
retry; no alternate-target fallback.

### The DAG point nav and follower (486-489; 496)

The 486 removed the occupancy grid from the bot nav and added `planPointDag`;
488/489 added the 488 place/outside route (`planDagLegs`, the outside visibility
fallback, the exact segment-rect clearances). The 412 `nav/dag-sensor.ts`
(`createDagRangeSensor`) and `nav/gap.ts` (`createGapPlanner`) are the production
follower local: `nav/follow.ts` is the R2d ORCA plus exact capsule/AABB probes
and the DAG sensor/gap (no `cellBlocked`, no grid); `fitWish`/`noteProgress` hand
a blocked path or stalled progress to the gap planner. The 490 shared DAG route
was added and then removed by 496; the shared `planPath`/`planLegs`/grid/follower
port is gone. The 412/486/489 point nav is the production walk; the shared
`src/shared/nav/{path,legs,grid,follow}.ts` keep only `planWedge`, `NavCache`,
`navBoxes`/`spec*` and the stand/follow helpers. The shared grid/route port is
not the bot's nav.

### The host NPC wander stack (491-508)

491 proved the in-process bot-client could run against `createArenaHost`; 492
added the seat/team/role hello and `probePath`; 494 made the host NPC seat
first-class (id/place/team/loadout preserved, not a player pad); 495 added the
host `ce-bot` launcher (`npcLaunchSpecs`, `build:bot`, `/arena.json`, token,
restart); 496 removed the host `bot-brain`/`bot-sense`/`WanderNav` and the shared
nav port; 501 removed the dead host label/fire hooks. 505 added the standalone
`npc-default` goal set (`wander`/`escape`/`evade`/`fightback`) and `nav/wander.ts`
(old `judge`/`WanderNav` sampler); 506 `missionForRole` makes the `npc` role own
wander even when the 495/504 launcher passes `--goal patrol:<team places>`;
507 added the command-host `wander` and the 16-seat `--npc --teams` shell; 508
migrated the 505/506/507 stack into `src`. The 8 host NPCs are external bot-client
instances; the team/soldier seats keep the team patrol. The 505 no-target
(minTargets 2), the 507 target threshold, the 508 thin-entry red, the 486 hunt
timing and the 485 wall are separate.

### The R2 follower

The R2d bot-local follower (`nav/follow.ts`: `createBotFollower`/`BotFollower`;
`nav/velocity.ts`: `VelocityBook`/`createVelocityBook`) remains the ORCA
follower: the path lookahead/preferred velocity, ORCA half-planes/`linearProgram2`
and the `linearProgram3` fallback; the shared safety (`shouldYield`, probes, slide)
is re-expressed alongside. The 486/489 changed the local avoidance from the occupancy
grid to the exact capsule/AABB probes plus the 412 DAG sensor/gap; the tunables
are `doctrine.nav.*` (`neighborDistM` 3.0, `timeHorizonS` 2.0, `portalZoneM` 2.5,
`portalSpeedScale` 0.7, `stuckTicks` 40) and the 470 A `creepFloor` (0.08).
The 488/489 path/follower is the production; the shared follower was removed by
496. The 415/416 0-collision gate, the 484/486/488 wall tables and the 505
no-target remain the readiness gaps.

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
`retrieve:<pickup>@<place>`, `patrol:<place,place,…>`, `wander`,
`stand:<x>,<y>,<z>[,yaw]`, `stand:door:<id>[:in|:out]`, and `idle`. It returns a
`Mission` — one goal, a patrol loop, a wander loop, or a stand target; execution
is `brain.ts`. `missionForRole` maps the `npc` brain role to `wander` and leaves
every other role's parsed mission (the team/soldier patrol) unchanged (506).

## 5. Mailbox and the command surface

**Owns:** the operator's commands in and the bot's events out.

`openMailbox` (`mailbox.ts`) creates the directory and exposes `poll`, `send`,
`writeStatus`, and notes over `inbox.ndjson`, `outbox.ndjson`, `status.json`,
`transcript.ndjson`, and `notes.md`. A row is returned at most once until the
inbox is truncated; `NOTE_MAX` bounds the note text.

`createCommandHost` (`commands.ts`) is the production interface: **23 command
names** (`arm`, `goto`, `stand`, `path`, `gotoAt`, `walk`, `reload`, `hunt`,
`patrol`, `wander`, `retrieve`, `getkey`, `projectile`, `seekHealth`,
`takeCover`, `returnFire`, `retreat`, `rearm`, `survive`, `defend`, `assault`,
`regroup`, `brain`), `dispatch`, `status`, `abort`, and the
`CommandResult`/`CommandArtifact`/`CommandStatus` shapes. The 507/508 `wander`
handler runs the 505 wander mission only for a policy with the `wander` goal
(the npc role); a soldier seat gets `not-npc`. One dispatch at a time; `TASK_TIMEOUT_MS` (180 s) clamps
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

The R2 `VelocityBook` is fixed-tick: the delta is the virtual clock's step, the
peer ids are sorted, a pose jump over `TELEPORT_M` (1.0) is rejected, and the
book reads no wall clock/random; the follower's tick is the host tick. The R3
step runtime reads no wall clock/random; its entries are per brain run and the
`STEP` log lines are its only instrumentation.

## 8. Single sources

The bot imports, never copies: `bot-protocol.ts`, `wire.ts`, `arena-view.ts`,
`health.ts`, `hitscan.ts`, `look.ts`, `pickups.ts`, `nav/route.ts`,
`nav/regions.ts`, `nav/stand.ts`, `nav/follow.ts` (the retained helpers), and the
shared robot core (`bots/actions.ts`, `bots/goap.ts`, `bots/arbiter.ts`,
`bots/state.ts`) live in `src/shared/`. The old host bot brain/sense was removed
by 496; the shared core is the bot-client's robot core, including the host NPC
instances.

The bot's own movement seam is one source: `nav/service.ts` (`Navigator`/
`NavState`/`LowLevelNav`), `nav/navigate.ts` (`navigateCrossPortal`/`pressDoor`),
`nav/move.ts` (`planPointDag`/`planDagLegs`/`planWedge`, the low-level helpers),
`nav/types.ts`, `nav/failures.ts`, `portal-queue.ts`, `nav/dag-sensor.ts`,
`nav/gap.ts`, `nav/wander.ts`, and the R2 `nav/follow.ts` (`createBotFollower`/
`BotFollower`)/`nav/velocity.ts` (`VelocityBook`/`createVelocityBook`); the brain
modules import it. The R2 tunables are `doctrine.nav.*`; the 470 A `creepFloor` is
`doctrine.nav.creepFloor`; the R3 plan keys are `doctrine.plan.*`; the whitelist is
52 genes (420 cap red).
The resolved brain is one source: `brain-json.ts` (`DEFAULT_DOCTRINE`,
`resolveBrainFile`/`loadBrain`) and `brain-genome.ts` (`GENE_SPECS`); the GA
whitelist is `brains/brain-search.json`; the team files are `teams/*.json` read by
`team-json.ts`. The shared `src/shared/nav/{route,regions,path,legs,grid,follow,stand}.ts`
remain the route/region/stand/AABB helper sources; the 496 removed the shared
grid/follower/planPath/planLegs port. The 412 `nav/dag-sensor.ts`/`nav/gap.ts` are
the production bot follower sources; the 505 `nav/wander.ts`/`brains/npc-default`
are the host NPC wander stack; the 508 migration put the 505/506/507 stack in
`src`.
