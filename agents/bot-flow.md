# Bot-client knowledge base — flow (§1–§8)

The runtime flow of the bot client: connect, the world model, the brain, the
missions, the mailbox and command surface, the driver lane, determinism and the
single sources. The lane's state — containers, keys, writers, lifetimes — is
`bot-model.md` §13. `agents/bot-kb.md` is the index; the codemap owns the module
and line counts.

*Last verified: 2026-12-27 @ 38d5b62.*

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
entry; the 56-name public export surface is preserved. The frozen shared planner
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
`brains/brain-search.json` are the bounded GA whitelist (43 → 45 genes with the
two R3 plan keys); `getGene`/`setGene` never mutate the input.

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

### The navigation seam (R1)

`nav/` is the one movement source: `nav/service.ts` (`NavTarget` — goTo,
goToDoor, crossPortal, standAt, standAlt, ride, rideTo, unlock, pickup, walkPoint —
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

A crossing is the 327/405 `crossPortal` macro: request the 405 token, obey the
419 rank gate (the lead rank 0 first; followers wait on the previous rank's done
claim), follow the live queue-head slot, align, press, cross, write the done
claim, clear ≥1.5 m and release. The follower's `arrived` remains the arrival
contract (336), and the 464 press also accepts `doorInReach` (the pawn capsule
already in the host's use volume) when the follower's 0.2 m arrival stops short.
The token releases on goal/abort/failure/clear; the R3 runtime owns the one retry;
no alternate-target reroute remains (`alternateTargets=0`; the 344 rows are the
337/340 baseline). The 466 proto POC removed the 447/451 `standTarget` narrow for
an outside `stand:point`; the 467 migration is in `src/brain.ts`, and the 468
test rescope dropped the two over-specified `code=0` assertions (39 tests,
35/4). The 469 proto POC adds the `beginStand` wedge-arrival guard (the false
`done` now retries/fails) but is not migrated; its witness still ends `code=2`
at the arm wall. The 469 reach blocker is the 409 terminal brake's 0.70 m dead
zone at rest, not the follower's arrival radius; 470 is the bounded follower
spike.

### The 412 DAG range-finder (partial, gym/probe)

`nav/dag-sensor.ts` (`createDagRangeSensor`) is the 412 DAG range-finder: the
full/sliding/attention fan (sliding/attention within a 12-ray budget), a
world-space surface cache and a fresh dynamic overlay for shut doors, lifts, mesh
props and pawns. `nav/gap.ts` (`createGapPlanner`) is the follow-the-gap local
planner: goal-in-gap steering, commit/hysteresis, final approach, the 392
terminal braking and the 416 `escapeNow` shared wedge; it reports the 405
token-wait and never opens a door. The DAG nav is **partial**: only the 412 gym
(`tests/dag-gym.ts`, `--tree proto`) consumes these two modules today; the
production brain still uses the shared `planPath`/`planWedge` route/grid seam and
the R2 follower. The 413 exact static DAG and the dynamic overlays (421/422
`doorLeafBox`, 429 lift boxes) are in the shared/host layer; the 460/463/465/467
proto→src migrations are in `src`; the 469 proto POC adds the beginStand guard
and is not migrated. The 412 gate is not met: 2-bot hall/reverse/door cells still
have wall/peer/door failures, the 415 arm/416 safety/outside tests are red, and
the 466 4/4 code=0/2-bot gate and the 469 witness reach are not achieved (the
469 reach blocker is the 409 terminal-brake dead zone; 470 is the follower
spike). The 468 rescope passes the outside/inside rewrite proof; the four known
reds remain.

### The R2 follower (351)

The R2d bot-local follower (`nav/follow.ts`: `createBotFollower`/`BotFollower`;
`nav/velocity.ts`: `VelocityBook`/`createVelocityBook`) replaces both R1
`makeFollow` sites inside the seam. It is a strategy behind `Navigate`, not a
new planner: the preferred velocity comes from the path lookahead, ORCA
half-planes/`linearProgram2` adjust it, the full `linearProgram3` is the
fallback; the shared safety (`shouldYield`, the side push/slide, the probes, the
contact-hold) is re-expressed alongside. The shared `src/shared/nav/follow.ts`
is unchanged. The tunables are `doctrine.nav.*` (`neighborDistM` 3.0,
`timeHorizonS` 2.0, `portalZoneM` 2.5, `portalSpeedScale` 0.7, `stuckTicks` 40)
and the five new `doctrine.nav` genes (38 → 43) in `brain-genome.ts`/
`brains/brain-search.json`; the two R3 `doctrine.plan` genes take the whitelist
to 45. The 348 removed the 315/322 target-machine
avoidance and the `walkToPoint` pawn cost; the 330/348/349/350 are the POCs and
351 is the coder migration. The R2 exit is functional (2-bot 2/2; 8-bot door
6/8; 16-bot 30 s 16/16, 25 s 15/16), with the R2d contacts/wall still above the
R1 final; the 0 collisions/0.5 bot/s/stuck readiness remains before R5.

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

The R2 `VelocityBook` is fixed-tick: the delta is the virtual clock's step, the
peer ids are sorted, a pose jump over `TELEPORT_M` (1.0) is rejected, and the
book reads no wall clock/random; the follower's tick is the host tick. The R3
step runtime reads no wall clock/random; its entries are per brain run and the
`STEP` log lines are its only instrumentation.

## 8. Single sources

The bot imports, never copies: `bot-protocol.ts`, `wire.ts`, `arena-view.ts`,
`health.ts`, `hitscan.ts`, `look.ts`, `pickups.ts`, `nav/follow.ts`, `nav/stand.ts`
(the R3d `alternativeStandPoint`), `bots/actions.ts` (the R3d
`alternativeStandAction`) and `bots/goap.ts` live in `src/shared/`, one file each,
shared with the host and the browser.

The bot's own movement seam is one source: `nav/service.ts` (`Navigator`/
`NavState`/`LowLevelNav`), `nav/navigate.ts` (`navigateCrossPortal`/`pressDoor`),
`nav/move.ts` (the low-level helpers and `pursuitStalled`/`approachStalled`),
`nav/types.ts`, `nav/failures.ts`, `portal-queue.ts`, and the R2 `nav/follow.ts`
(`createBotFollower`/`BotFollower`)/`nav/velocity.ts` (`VelocityBook`/
`createVelocityBook`); the brain modules import it. The R2 tunables are
`doctrine.nav.*` (`DEFAULT_DOCTRINE.nav`); the R3 plan keys are
`doctrine.plan.exhaustedWaitMs`/`altStandPenaltyM`; the whitelist is 45 genes.
The resolved brain is one source: `brain-json.ts` (`DEFAULT_DOCTRINE`,
`resolveBrainFile`/`loadBrain`) and `brain-genome.ts` (`GENE_SPECS`); the GA
whitelist is `brains/brain-search.json`; the team files are `teams/*.json` read by
`team-json.ts`. The shared `src/shared/nav/{route,legs,grid,path,follow,stand}.ts`
remain the geometry/follower/stand sources. The 412 `nav/dag-sensor.ts`/
`nav/gap.ts` are the DAG gym/probe sources; they are not wired into the
production brain.
