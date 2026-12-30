# Host knowledge base — model (§11–§15)

The host's state: the hot-path table, the invariant index, the per-container
state model (§13), the known quirks, and the layer map. The runtime flow
(§1–§10) is in `agents/host-flow.md`; the section numbers are the pre-split
ones, so a task that names `host-kb` §13 still means this §13.
`agents/host-kb.md` is the index.

*Last verified: 2026-12-30 @ 4be44fa.*

## 11. Hot-path table

**Owns:** the measured hot-path costs — operation, N, µs/call, share of the 50 ms tick — and the verdict each one earns.

Measured on `984e20a` (1,618 AABBs), Node v24.0.2, single process, median of
three runs; calibration values in the wave-3 review are ~1.7–3× lower on the
author's machine, so percentages are the portable number. The current tree has
1,654 AABBs and no host NPC AI loop (496); the `doorHost`/allocation rows below
are historical, not current per-tick work.

| Operation | N | µs/call | Calls/tick | % of 50 ms | Verdict |
|---|---:|---:|---:|---:|---|
| `listObstacles().find` | 1,618 | 27.3 | 4 (elevator door sync) | 0.22% | linear |
| `DoorBlockers.sync` | 1,618 | 33.3 | 4 | 0.27% | linear find |
| `sweepSegment` (grenade) | 1,618 | 753.0 | 1–64 bodies | 1.5–96% | linear, uncapped |
| `traceIndexed` (hitscan) | 1,618 | 9.4 | per shot | <0.05% | grid-indexed |
| `traceHitscan` (reference) | 1,618 | 398.8 | not hot | 0.80% | linear |
| `hasLineOfSight` | 1,618 | 3.8 | per LOS query | <0.01% | grid-indexed |
| `doorHost.snapshot()` | 98 | 27.8 | per door query (no unowned loop since 496) | 0.89% | allocation + sort; historical |
| `buildFloorIndex` | 1,618 | 890 | per pickup event | 1.78% / event | linear rebuild |
| boot `DoorBlockers` seed | 98 doors | 14,200 total | boot | 0.03% one tick | linear boot |

Allocations per tick (historical 984e20a): `new Set` for timeouts and owned
(`game.ts`), `noclipIds`, `[...noclipIds,...riders]`, `health.frames` and
`audit.frame` arrays, `snapped` array. The old `followOthers`/98-row
`liveDoors()` per unowned agent (16 × 98) are gone with the 496 host bot loop;
`riders.includes` is over ≤4 ids and is noise.

## 12. Invariant index

**Owns:** the host-side `@invariant` entries and, for each, the existing test that consumes it.

Existing `@invariant`s that protect this layer (from the codemap):

<!-- generated: host.12 -->
| ID | symbol | statement | test | tag | D# | verified |
|---|---|---|---|---|---|---|
| KB-host-12-1 | `DoorBlockers` | one live obstacle per door; opening parks it | test/server-invariants.test.ts::door_blockers_one_obstacle_per_door | @invariant | — | 2026-12-05 @ ef07fea |
| KB-host-12-2 | `SnapshotStore` | `byRequester` and `byId` hold the same jobs | test/snapshot-store.test.ts::snapshot_store_mutual_membership | @invariant | D3 | 2026-12-05 @ ef07fea |
| KB-host-12-3 | `RateLimitedLog` | one log per client per window | test/rate-limited-log.test.ts::rate_limited_log_throttle | @invariant | D9 | 2026-12-05 @ ef07fea |
| KB-host-12-4 | `createArenaHost` | a hello `seat` naming an existing agent owns it; an NPC seat (role != player) keeps its id and place, never takes a player pad, and its roster team is the host team; sceneGraphHash/regionsHash set once in sceneGraphReady and stable | test/host-npc-seat.test.ts::hello_seat_claims_an_npc_at_its_own_place | @invariant | — | 2026-12-30 @ 4be44fa |
| KB-host-12-5 | `judge` | Escape latched until outside | test/bots-nav-invariants.test.ts::escape_stays_latched_until_outside | @invariant | — | 2026-12-05 @ ef07fea |
| KB-host-12-6 | `buildWorldState` | a held key sets both `hasKey` and `holding`; absent facts are omitted | test/bots-nav-invariants.test.ts::world_state_key_sets_both_facts | @invariant | — | 2026-12-05 @ ef07fea |
| KB-host-12-7 | `createRoadCache` | one net per gate signature | test/bots-nav-invariants.test.ts::road_cache_one_net_per_signature | @invariant | — | 2026-12-05 @ ef07fea |
| KB-host-12-8 | `resolvedScopes` | extras never remove a default scope | test/server-invariants.test.ts::resolved_scopes_keep_defaults | @invariant | — | 2026-12-05 @ ef07fea |
| KB-host-12-9 | `createArenaMessages` | one `seq` per sender, monotonic; a row leaves the queue only by `tick` or `drop` | test/messages.test.ts::msg_batches_and_stamps_the_sender | @invariant | D12 | 2026-12-05 @ ef07fea |
| KB-host-12-10 | `createMatchTelemetry` | the per-match sink counts fire/hit/wound/death/health and its snapshot() is pure; the GA reads the row, not an internal array | test/fire-telemetry.test.ts::the_sink_counts_the_sequence | — | — | 2026-12-16 @ ec92bc1 |
| KB-host-12-11 | `blockedByFor` | the kernel's lastBlocker maps to the named BlockedBy (elevator from lift:, pickups/props, door/pawn/bounds, plain aabb); the 1,654 AABBs, exact DAG and collision are unchanged | test/collision-telemetry.test.ts::collision_telemetry_names_the_elevator_blocker | @invariant | — | 2026-12-27 @ 428f6d6 |
| KB-host-12-12 | `liveBlockedBy` | the owned pawn's live blocker is attached to the SnapshotEnvelope for each tick and absent when free; the welcome's connect-time blockedBy stays distinct | test/live-blockedby.test.ts::live_blockedby_names_the_elevator_in_the_snapshot | @invariant | — | 2026-12-27 @ 428f6d6 |
| KB-host-12-13 | `ownedForClient` | a client's owned pawn is the replicator's ownedEntity with the gateway fallback; the QA seats resolve through it for the live blocker and held input | test/live-blockedby-qa.test.ts::live_blockedby_qa_seat_resolves_through_the_replicator | @invariant | — | 2026-12-27 @ 428f6d6 |
| KB-host-12-14 | `startHostLoop` | the host loop is plant-only: owned pawn input, elevators, commit, roster/claim/msg/pickup/grenade hooks; no unowned NPC wander or host bot brain; the 494 seat and 495 launcher run the host NPCs as bot-client instances | test/host-stack-retirement.test.ts::the_host_has_no_old_sense_or_wander | — | — | 2026-12-30 @ 4be44fa |
| KB-host-12-15 | `npcPatrolPlaces` | the team's base building reachable places from its player pad with locked doors closed; team a 10, team b 10, union 20; no team returns the union; unknown/empty data returns [] | test/host-npc-launcher-plan.test.ts::npc_patrol_places_are_the_teams_reachable_base_places | — | — | 2026-12-30 @ 4be44fa |
| KB-host-12-16 | `npcLaunchSpecs` | one ce-bot spec per host NPC: the 498 CLI seat/team/name/patrol args, the 504 team places rotated by seat, and the 505/506/507 npc stack; the launcher passes the patrol goal but the npc role selects wander | test/host-npc-launcher-plan.test.ts::npc_launcher_plan_uses_the_ce_bot_contract | — | — | 2026-12-30 @ 4be44fa |
| KB-host-12-17 | `npcLauncherRequested` | `--no-npcs` or `ARENA_NO_NPCS=1\|true` disables the launcher; the host remains up and the NPC seats stay idle; the default is to start the host's external NPC instances | test/host-npc-launcher-plan.test.ts::the_no_npcs_flag_and_env_disable_the_launcher | — | — | 2026-12-30 @ 4be44fa |
| KB-host-12-18 | `NpcLaunchSpec` | the per-host-NPC launcher spec: the 498 CLI seat/team/name, the 504 team patrol places, the 505/506/507 npc stack and the launcher arguments; one spec per host NPC | test/host-npc-launcher-plan.test.ts::npc_launcher_plan_uses_the_ce_bot_contract | — | — | 2026-12-30 @ 4be44fa |
<!-- /generated -->

Missing, found by this review (report findings, not tags): the grenade body
count has no invariant/limit; `releasePickupObstacle` relies on the length
change to invalidate the floor index; `doorHost.snapshot()` is allocation-shaped
but not documented as a per-tick call. See
`plan/dsh-tasks/reports/19-host-review.md`.

## 13. Host state model

**Owns:** the map of the host's state — which container holds which record, its key,
who writes it, and how long it lives. The flows are §1–§10; the sub-host internals
stay in the sections linked below and in the codemap. `S`/`B`/`X`: see
`agents/AGENTS.md` "KB row classifications".

### 13.1 Read-only inputs (boot-only)

<!-- generated: host.13.1 -->
| ID | tag | state | container / owner | element type | key → value | written by | lifetime |
|---|---|---|---|---|---|---|---|
| KB-host-13.1-1 | S | arena data | `loaded` | `LoadedArena` (`world-loader.ts`) | world, agents, view, playerSpawns, sceneGraph?, regions?, spatialDag? | `loadArena()` before the host | boot-only |
| KB-host-13.1-2 | S | canonical privileged JSON | `sceneGraphJson`, `regionsJson` (`arena-host.ts`) | strings | — | host construction | boot-only |
| KB-host-13.1-3 | S | page view | `arenaJson`, `propClips` (`arena-host.ts`) | strings | — | `startPropAnimation` | boot-only |
| KB-host-13.1-4 | B | content hashes | `sceneGraphHash`, `regionsHash` (`arena-host.ts`) | `let` string | — | `sha256Hex` in `sceneGraphReady` | one-shot; stable after |
| KB-host-13.1-5 | B | privileged arrivals before the hash | `privilegedWaiters` | `HostConn[]` | — | `pushPrivileged` | until `sceneGraphReady` splices |
<!-- /generated -->

### 13.2 Sub-hosts (constructed here, internals linked)

<!-- generated: host.13.2 -->
| ID | tag | state | container / owner | element type | key → value | written by | lifetime |
|---|---|---|---|---|---|---|---|
| KB-host-13.2-1 | X | kernel server | `engine` | `EngineWsServer` | clientId → gateway/replicator/session | kernel + `onHello` | per session |
| KB-host-13.2-2 | S | door leaves + blockers | `doorHost` | §5, `doors.ts` `state` Map | door id → `DoorRuntime` | `sync`/`press` | boot-only; leaves mutate per press |
| KB-host-13.2-3 | B | claims (goal and door) | `claimHost` | `claims.ts` `table` | `<goal id>:<self>` or `door:<team>:<door id>` → `{owner, expires}` | `onFrame`, `tick` | TTL 5–120 s, default 30 (`claims.ts`) |
| KB-host-13.2-4 | B | signal queue | `msgHost` | `messages.ts` `pending` + `seqBySender` | sender pawn → `MsgRow`; per-sender seq | `onFrame`, `tick`, `drop` | drained by `tick` (≤4 rows/s), queue ≤64, dropped on close |
| KB-host-13.2-5 | S | cabs + riders | `elevatorHost` | §6, `elevators.ts` cabs | cab id → `Cab` (`riders`) | `step` | boot-only; riders per tick |
| KB-host-13.2-6 | B | fire seq gates | `fire` | `fire.ts` `gates` | clientId → gate | `onFrame` | per session |
| KB-host-13.2-7 | B | grenade bodies + gates | `grenades` | `grenade.ts` | gates per client; `bodies` array | `throwAs`, `tick` | body ≤ `GRENADE_LIFE_S` 4 s (`grenade.ts`); gates per session |
| KB-host-13.2-9 | S | hp, loadout, inventory, audit | `health`, `kit`, `pickupHost`, `audit` | §9, `health.ts`, `pickups.ts`, `audit.ts` | pawn id → vital / ammo+weapon / keys | tick + frames | per session |
| KB-host-13.2-10 | S | snapshot jobs | `snapStore` | §10, `snapshot-store.ts` | requesterId/id → `SnapJob` | `begin`/`take` | TTL 3 s (`arena-host.ts`) or `take` |
| KB-host-13.2-11 | B | tick metrics | `metrics` (`game.ts`) | `TickMetrics` (`tick-metrics.ts`) | phase → ms samples (window 200); totals, lag, last report | `beginTick`/`endPhase`/`endTick` | rolling window; reset by `beginTick` |
| KB-host-13.2-12 | B | token revocation | `createRevocationList` (`auth/tokens.ts`) | `Set<string>` + mtime | jti → revoked | `has` → `reload` | 5 s mtime throttle (`REVOCATION_RELOAD_MS`); missing file = empty |
| KB-host-13.2-13 | B | named collision blocker | `ArenaSession.blockedBy` / welcome `blockedBy` (`arena-host.ts`) | `BlockedBy \| undefined` | — | `blockedByFor` over the kernel `lastBlocker` | the query is per call; the welcome field is connect-time |
<!-- /generated -->

### 13.3 Per-client

<!-- generated: host.13.3 -->
| ID | tag | state | container / owner | element type | key → value | written by | lifetime |
|---|---|---|---|---|---|---|---|
| KB-host-13.3-1 | X | connected clients | `engine.connected` | Set | — | kernel | per session |
| KB-host-13.3-2 | X | seat record | `engine.gateway`/`replicator` | kernel record | clientId → `connected`, `ownedEntity`, `sessionId`, `interestRadius` | kernel + `onHello` | per session |
| KB-host-13.3-3 | B | refused hellos | `refused` | Set<number> | clientId | `onHello` | until the welcome passes |
| KB-host-13.3-4 | B | snapshot id counter | `snapSeq` | `let` number | — | `nextSnapId` | monotonic |
| KB-host-13.3-5 | B | roster signature | `lastRoster` | `let` string | — | tick callback | replaced on change |
| KB-host-13.3-6 | B | deny throttles | `teleportDenyLog`, `qaSnapshotDenyLog` | `RateLimitedLog` (`rate-limited-log.ts`) | clientId → last ms | `shouldLog` | 60 s window; cleared on stop |
| KB-host-13.3-7 | B | per-connection handlers | `socketFromConn` | arrays + `self` | — | `attach` | per connection |
<!-- /generated -->

The roster frame is `playerRoster` (`players.ts`), a pure function over
`engine.connected` and the owned pawn; `lastRoster` holds its signature.

### 13.4 Per-pawn/entity

<!-- generated: host.13.4 -->
| ID | tag | state | container / owner | element type | key → value | written by | lifetime |
|---|---|---|---|---|---|---|---|
| KB-host-13.4-1 | X | kernel entities | `loaded.world` store | kernel | entity id → pose/radius/scale/render | `placePawn`, frame commit | until restart |
| KB-host-13.4-2 | B | health rows | `health.rows` (`health.ts`) | Map | pawn id → `Vital` | `take`, respawn, `note` | per session; `forget` on close |
| KB-host-13.4-3 | B | loadout | `kit` (`pickups.ts`) | two Maps | pawn id → ammo, weapon | `take` | per session; `forget` on reuse and close |
| KB-host-13.4-4 | B | inventory | `pickupHost` (`pickups.ts`) | Set + Map + bags | placement id → placement; pawn → key set | `take`, `consumeKey` | until taken; `forget` on reuse |
| KB-host-13.4-5 | B | latest input | `held` | Map (`game.ts`) | pawn id → `HeldInput` | `admit` | per tick; dropped on death/teleport/reuse/close |
| KB-host-13.4-6 | S | agent records | `agents` (`world-loader.ts`) | `WanderAgent[]` (legacy type name) | id → role, team, place/loadout; the old goal/path/override fields are dead (496) | host construction + 494 seat | boot-created; seat identity per session |
| KB-host-13.4-8 | S | player/NPC groups | `npcIds`, `padIds` | Sets | — | host construction | boot-only |
| KB-host-13.4-10 | B | pads reserved since the last commit | `reservedPads` | Map | pawn id → `SpawnPick` | hello | cleared every tick |
| KB-host-13.4-11 | S | seat render handles | `seatRender` | Map | player pad id → kernel render | host construction | boot-only; `role === "player"` only |
<!-- /generated -->

**State: a pawn (`host §13.4`).**

```mermaid
stateDiagram-v2
  [*] --> Alive: spawn / seat
  Alive --> Dead: hp 0
  Dead --> Alive: respawn timer
  Alive --> Gone: close / despawn
  Dead --> Gone: close / despawn
```

### 13.5 Tick-owned and lifetime rules

- Per tick the host mutates: `claimHost.tick(now)` and `msgHost.tick(now)`
 (`arena-host.ts`, one `Date.now()`),
 `reservedPads.clear()`, the pickup `take`, and
 `grenades.tick()` (`arena-host.ts`); the host no longer runs bot sense/brain/
 labels (496/501). The tick's order is §2. `held` is replaced by `admit` per
 input frame and dropped for unowned entities by the loop (`game.ts`).
- On close (`arena-host.ts`): `despawnSeat`, `held.drop`, `fire.forgetBot`,
 `claimHost.drop`, `msgHost.drop(pawnId)`, `health.forget`, `kit.forget`, `grenades.drop`,
 `reservedPads.delete`; `doorHost.drop(clientId)`.
- On seat reuse in hello: `held.drop`, `kit.forget`, `pickupHost.forget`,
 `fire.forgetBot`. On teleport: `held.drop`.
- On `stop`: the snapshot jobs and their timers, both deny
 logs, then `stopLoop()`.
- TTLs: snapshot job 3 s, claim row 5–120 s (`claims.ts`), deny log
 60 s (`rate-limited-log.ts`), grenade body 4 s (`grenade.ts`); the msg queue
 drains per tick (≤4 rows/s, ≤64 queued, `messages.ts`).
- A restart loses every container here; only `loaded` is rebuilt (`world-loader.ts`).

### Ownership graph

```text
clientId ──engine.gateway/replicator──▶ ownedEntity (pawn id)
 │ ├─ health.rows[id] hp
 │ ├─ kit{ammo,weapon}[id] loadout
 │ ├─ pickupHost.heldKeys[id] keys
 │ ├─ held[id] latest input
 │ └─ claimHost.table[*].owner claims
 ├─ snapStore.byRequester[clientId] one job
 ├─ snapSeq / lastRoster / refused per-client scalars
 └─ socketFromConn(messages, closes, self) per-connection handlers

pawn id (role === "player") ──▶ seatRender[id] ──▶ agent record
npc id (role !== "player") ──▶ npcIds ──▶ 494 host NPC seat / 495 launcher (bot-client instances; no host botSense/botBrain/botLabels since 496/501)
reservedPads[pawn id] ──▶ the next hello's claimClearSpawn `pending`
SnapJob: requesterId → byRequester; id → byId
```

### Trust boundary

Inbound frames are untrusted and enter through the `attach` handler
(`arena-host.ts`); the state above is the authority, and client predictions
are never stored here. Scopes gate the privileged paths: `teleport`, `qa`
snapshots, `scene-graph` delivery. The `X` rows mark the
containers shared with the kernel (`engine.*`, the world store), the client
(`propClips`, the frames built from `view`), or the shared contract — their
contracts live in `agents/shared-model.md` or the model repo, not here.

### Candidate invariants

Checkable from the model; none is in §12 yet. One moves to §12 only when a test or
`@invariant` confirms it.

- `sceneGraphHash` / `regionsHash` are written once inside `sceneGraphReady` and never again — `arena-host.ts`.
- `reservedPads` is emptied on every tick, so a pad reserved by a hello reads as occupied only until the next tick's commit — `arena-host.ts`.
- `npcIds` / `padIds` are fixed at boot from `loaded.agents` — `arena-host.ts`.
- `seatRender` holds `role === "player"` ids only — `arena-host.ts`.
- `refused` loses a client exactly when its welcome passes — `arena-host.ts`.
- A snapshot job leaves the store by `take` or the 3 s timer, and both maps are cleared together — `snapshot-store.ts`, `arena-host.ts`.
- `claimHost.table` rows are expired by `tick` and dropped for a disconnected owner — `claims.ts`, `arena-host.ts`.


## 14. Known quirks / open gaps

**Owns:** the dated quirks and open gaps, their evidence line, and the workaround or fix in force.

Dated 2026-11-19, "as of the current fixes". The live runs rediscovered these the
hard way; see `plan/dsh-tasks/reports/53-attack-fix-list.md`. A run that hits one
records it as evidence, not a new discovery.

Read `plan/dsh-tasks/reports/53-attack-fix-list.md` before a fresh session; the
recent runs rediscovered these the hard way:

- **Spawn collision on a fresh join** — a pawn can come back boxed; step off/away
  and re-plan.
- **Kit/pose reuse on a fresh join** — a new client can inherit the previous pawn's
  weapon/pose; the operator once joined holding the alien weapon. Check
  `weapon`/`ammo` and the pose at the start, not only at the end.
- **Despawn does not release the seat** (task 49 fixed the close path; a stale
  tab/old bot can still hold a seat) — check the seat count.
- **Door-replan livelock** — the same `goTo` re-begun ~600 times with no pose
  change; the macro fix is 53 #5; until then, step off and re-plan.
- **Weapon consumed on session close** — the alien weapon does not survive the
  session; a run needs a fresh map or an armed bot, and the arm-up is two
  pickups (weapon + an outside ammo crate).
- **Ammo accounting** — the 30-round pickup + 154+ shots; `ammo` may not be the
  budget the controller assumes; check before trusting the gate.
- **The kit survives death** — a respawn keeps the weapon/rounds; 53 #9 decided
  later.
- **Door handling:** check `door.locked`/`doorBody(id).key` before pressing; a
  locked door needs its key (the operator may hold it) — log
  `door <id> is LOCKED (key=…)` and skip the target. Press `use` **once**, then
  wait for the door frame; spamming `use` toggles the leaf open/closed. An
  already-open door needs no press.
- **Elevator room door is a prop** — `…elevator-1-1.door-1-1-9-22` is in
  `world.doors` but not a scene-graph `door` portal, so `goTo:e1@0` never
  presses `use` and wedges on the room's north-east corner; the west landing is
  `(-34.914772, 0, 26.86411)`. Task 81 is the product fix. The only working
  approach is `packages/bot-client/tests/elevator-ride.ts` (north
  `(-32.20, 28.80)` → west `(-35.30, 28.80)` → south `(-35.30, 26.60)`, press
  the door, then the landing `(-33.564772, 26.86411)`); it is the spec, not a
  workaround to paste into `dag-live.ts`.
- **Seats before and after:** check the seat count before the run and, after
  `close`, confirm the seat is free; a stale session is what produces the next
  run's `SERVER_FULL`.
- **Host NPCs are external bot-client instances (495/508).** The host starts one
  `ce-bot` per host NPC with `npcLaunchSpecs`; a missing `ARENA_NPC_TOKEN_FILE`
  halts the launcher with the host up, `--no-npcs`/`ARENA_NO_NPCS` leaves the
  seats idle, and a stale `dist/ce-bot.mjs` leaves the seats on their pads. The
  launcher passes the 504 team `patrol` goal; the 506 `missionForRole` makes the
  `npc` role run the 505 wander mission; team/soldier seats keep the patrol.
- **The 4v4 roster may be 3a+4b+1c.** The 495 team files are 4a+4b; the
  operator's player pads can include a team-c soldier; `team a`/`team b` do not
  cover it (486/495 finding). The 504 team patrol places are the team player
  patrol, not the NPC wander.
- **The 508 bot entry is over the 355 thin-entry budget.** `brain.ts` is 1,544
  lines vs ~1,200; the bot-scope test is red; the designer decides raise vs
  split. The host's 508 parity shows the 8 `npcInstances` NPCs moving.

These are known; when a run hits one, record it as evidence, not a new
discovery.

- **Alien weapon / `no_ammo` (host environment).** A long-running host has usually
  lost the alien weapon and key to wander-bot pickups; the operator restarts the
  host to protect them. A bot that joins a long-running host logs
  `alien-weapon-1 present=false` and the attack mission exits `no_ammo`; ask for a
  fresh map, do not chase it. A restart closes the bot with `session abort`; wait
  for the operator's ready.

## 15. Layer map and single sources

**Owns:** the pointers to the canonical layer map, single-source table and test pins; it holds no copy.

The group table is `agents/shared-flow.md` §1; the single-source table is §9;
the test pins are `agents/shared-model.md` §11. Do not replicate either here —
a second copy is the drift hazard the single-source table exists to prevent.

The host is the authority for movement, doors, health, and pickups; the client
predicts only the camera and its own visual step; the bot-client (including the
host NPC instances) imports the frozen planner `goap.ts`
(`src/shared/bots/goap.ts`, kernel-independent). The host no longer runs a bot
brain/sense stack (496).
