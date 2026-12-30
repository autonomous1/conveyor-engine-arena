# Shared knowledge base — model (§11–§13)

The shared invariants and test pins (§11), the layer-map pointer (§12), and the
shared state model plus the cross-layer contract (§13). The flow (§1–§10) is in
`agents/shared-flow.md`; the section numbers are the pre-split ones, so a task
that names `shared-kb` §13 still means this §13.
`agents/shared-kb.md` is the index.

*Last verified: 2026-12-30 @ 4be44fa.*

## 11. Invariant index

**Owns:** the shared `@invariant` entries, the consumer that relies on each, and the single-source test-pin table with its gaps.

Existing `@invariant`s and the consumer that relies on each:

<!-- generated: shared.11 -->
| ID | symbol | statement | test | tag | D# | verified |
|---|---|---|---|---|---|---|
| KB-shared-11-1 | `buildWorldState` | a held key sets both `hasKey` and `holding`; absent facts are omitted | test/bots-nav-invariants.test.ts::world_state_key_sets_both_facts | @invariant | — | 2026-12-05 @ ef07fea |
| KB-shared-11-2 | `judge` | Escape latched until outside; Evade latched the same way | test/bots-nav-invariants.test.ts::escape_stays_latched_until_outside | @invariant | — | 2026-12-05 @ ef07fea |
| KB-shared-11-3 | `createRoadCache` | one net per gate signature | test/bots-nav-invariants.test.ts::road_cache_one_net_per_signature | @invariant | — | 2026-12-05 @ ef07fea |
| KB-shared-11-4 | `PawnHealth` | hp in range; dead pawn unchanged by wound/heal | test/shared-invariants.test.ts::health_stays_in_range | @invariant | — | 2026-12-05 @ ef07fea |
| KB-shared-11-5 | `pickDoorForUse` | equal distance keeps the smaller id | test/shared-invariants.test.ts::door_pick_breaks_ties_by_id | @invariant | — | 2026-12-05 @ ef07fea |
| KB-shared-11-6 | `canonicalJson` | keys sorted, arrays kept, undefined omitted | test/shared-invariants.test.ts::canonical_json_is_stable | @invariant | — | 2026-12-05 @ ef07fea |
| KB-shared-11-7 | `DoorBlockers` | one obstacle per door | test/server-invariants.test.ts::door_blockers_one_obstacle_per_door | @invariant | — | 2026-12-05 @ ef07fea |
| KB-shared-11-8 | `SpatialNode` | static-only: a node has no door/pawn kind | test/spatial-dag.test.ts::dag_nodes_are_places_not_dynamic_objects | @invariant | — | 2026-12-05 @ ef07fea |
| KB-shared-11-9 | `unlock` | the key stays held; one key opens every leaf that names it | test/invariants.test.ts::unlock_keeps_key | @invariant | — | 2026-12-05 @ ef07fea |
| KB-shared-11-10 | `hasLineOfSightDag` | the static DAG holds no door, lift or pawn geometry; a shut door (doorLeafBox), lift boxes (elevatorDynamicBoxes), prop or pawn must be in `dynamic` to block | test/spatial-dag.test.ts::dag_los_agrees_with_the_flat_boxes_and_keeps_dynamic | @invariant | — | 2026-12-27 @ 428f6d6 |
| KB-shared-11-11 | `sweepIndexed` | the same closest hit as `sweepSegment` | test/grenade-sweep.test.ts::grenade_sweep_indexed_matches_linear | @invariant | — | 2026-12-05 @ ef07fea |
| KB-shared-11-12 | `portalAllowed` | a hall↔outside step excludes the interior-room door and the far-leaf side; the legal set is per plan | test/nav-route.test.ts::choose_portal_excludes_the_interior_and_far_leaf | @invariant | — | 2026-12-16 @ ec92bc1 |
| KB-shared-11-13 | `choosePortal` | the chosen portal is the legal pad-side leaf nearest the target then the pad; a portal with no legal side keeps all candidates | test/nav-route.test.ts::choose_portal_prefers_the_pad_side_leaf | @invariant | — | 2026-12-16 @ ec92bc1 |
| KB-shared-11-14 | `shouldYield` | the lower id leads, both directions | test/nav-follow.test.ts::shouldYield_is_the_lower_id_rule | @invariant | — | 2026-12-16 @ ec92bc1 |
| KB-shared-11-15 | `groundActions` | a stand goal grounds the primary standAt plus the R3d standAlt alternative; the host's reach goals get no alternative | test/goap-stand.test.ts::shared_stand_goal_grounds_the_alternative_stand_action | — | — | 2026-12-18 @ 3870b9f |
| KB-shared-11-16 | `alternativeStandAction` | the alternative is a distinct standAlt:<key> action with the primary's STAND effect; the penalty keeps the primary cheaper | test/goap-stand.test.ts::shared_alternative_stand_action_adds_the_penalty | @invariant | — | 2026-12-18 @ 3870b9f |
| KB-shared-11-17 | `alternativeStandPoint` | the nearest clear point in the stand's place, 0.4–1.0 m from the resolved stand | test/goap-stand.test.ts::shared_alternative_stand_point_is_the_clear_ring | @invariant | — | 2026-12-18 @ 3870b9f |
| KB-shared-11-18 | `shutDoorBoxes` | every shut leaf's dynamic box is the host `doorLeafBox` (yaw/hinge/sill y), so DAG LOS/cover and the host collision agree | test/bot-cover.test.ts::shutDoorBoxes_matches_doorLeafBox_for_yaw_hinge_and_floor | @invariant | — | 2026-12-27 @ 428f6d6 |
| KB-shared-11-19 | `elevatorDynamicBoxes` | the lift landing/door-frame AABBs contained within the elevator bounds ±0.25 m are the dynamic overlay; the raw static DAG and the 1,654 collision AABBs are unchanged | test/spatial-dag.test.ts::elevator_dynamic_overlay_composes_the_a_hall_elevator | @invariant | — | 2026-12-27 @ 428f6d6 |
| KB-shared-11-20 | `planWedge` | the bounded contiguous escape from the actual pose to a same-place clear start at pawnRadius + clearance; the bot's planPointDag refuses a blocked start as start-blocked and uses planWedge; the shared planPath/planLegs/grid/follower were removed by 496 | test/nav-path.test.ts::plan_wedge_returns_a_contiguous_escape_from_the_host_face | @invariant | — | 2026-12-30 @ 4be44fa |
| KB-shared-11-21 | `doorInReach` | true when the pawn capsule overlaps the door's use volume; the conservative squared-distance reject never rejects a real overlap; the 464 align/press gate uses it | test/door-reach.test.ts::door_reach_matches_pick | — | — | 2026-12-27 @ 428f6d6 |
| KB-shared-11-22 | `resolveDagNode` | the shared DAG node resolver retained after 496; the bot point nav has its own resolver in move.ts; the shared route helpers remain | — | — | — | 2026-12-30 @ 4be44fa |
| KB-shared-11-23 | `dagMacroPath` | the shared DAG adjacency macro retained after 496; the bot point nav has its own macro; the shared route helpers remain | — | — | — | 2026-12-30 @ 4be44fa |
<!-- /generated -->


Single-source test pins (from §9):

<!-- generated: shared.11.pins -->
| ID | Convention | Test pins the pair | verified |
|---|---|---|---|
| KB-shared-11-pin-1 | Door yaw quarter-turn | **No** — `interior-door-use.test.ts` tests only the shared one; the client copy is private | 2026-12-05 @ ef07fea |
| KB-shared-11-pin-2 | Door use volume | Yes — door tests (`door-block`, `interior-door-use`, `door-lock`, `nav-follow`) | 2026-12-05 @ ef07fea |
| KB-shared-11-pin-3 | Capsule overlap | Yes — `pickup.test.ts`, `nav-follow.test.ts` | 2026-12-05 @ ef07fea |
| KB-shared-11-pin-4 | Movement intent | Yes — `look.test.ts`, `gamepad-profile.test.ts`, bot tests | 2026-12-05 @ ef07fea |
| KB-shared-11-pin-5 | Eye height | Yes — `look.test.ts`, `pawn-feet.test.ts` | 2026-12-05 @ ef07fea |
| KB-shared-11-pin-6 | Pickup id encoding | **No behavior test** (only the coverage manifest names it) | 2026-12-05 @ ef07fea |
| KB-shared-11-pin-7 | Snapshot revival | **No** — no `revive` test | 2026-12-05 @ ef07fea |
| KB-shared-11-pin-8 | Door leaf box | Yes — `door-block.test.ts` | 2026-12-05 @ ef07fea |
<!-- /generated -->

Missing, found here (report findings, not tags): door yaw has no cross-test
between shared and client; `parseWelcomeExtras.ammo` has no finite rejection;
`asSnapshot` has no non-finite tick guard.

## 12. Layer map and single sources

**Owns:** the pointer from the model half to §1, §9 and §11 and on to the state model §13; no table of its own.

The canonical layer map is §1 (the groups and their host/client consumers); the
single-source table is §9; its test pins are §11. The state model follows in
§13, the cross-layer contract the host/client §13 rows link.

## 13. Shared state model

**Owns:** the map of the state that lives in `src/shared/` and the **cross-layer
contract** — which side owns each value, which side predicts, and what crosses the
boundary. The types are §3, the wire is §2, the duplicates are §9, the invariants are
§11; the layer state itself is `agents/host-model.md` §13 and `agents/client-kb.md` §13,
linked from the `X` rows rather than restated here.

`S`/`B`/`X`: see `agents/AGENTS.md` "KB row classifications".

### 13.1 Wire and protocol

<!-- generated: shared.13.1 -->
| ID | tag | state | container / owner | element type | key → value | written by | lifetime |
|---|---|---|---|---|---|---|---|
| KB-shared-13.1-1 | X | snapshot envelope | `revive` (`wire.ts`), `asSnapshot`; kernel `IncomingSnapshot` | revived tree → client snapshot | — | client `net.ts` per frame → client §13 | per snapshot; **trusted but unvalidated** |
| KB-shared-13.1-2 | X | inbound arena frames | `parseArenaFrame` (`bot-protocol.ts`); `ArenaFrame` union | frames | `t` → frame | client/host per frame → host §13 | **untrusted**; finite checks non-uniform |
| KB-shared-13.1-3 | X | welcome extras | `parseWelcomeExtras`; `WelcomeExtras` | object | ammo/keys/scope/claims/messages/hp/dead | host welcome | once per connection; `hp`/`dead` seed the change-driven health frame |
| KB-shared-13.1-4 | X | spawn row | `spawnFrame` (`spawn-frame.ts`), `parseSpawn`; `SpawnFrame` | row | entity id → pose | host frame / client parse | per spawn |
| KB-shared-13.1-5 | X | QA result frames | `parseSnapshotResult` (`bot-protocol.ts`), `parseQaCapture` | frames | request id | client reply | per request |
| KB-shared-13.1-6 | X | fire / grenade input | `parseFire` (`hitscan.ts`), `parseGrenade` (`grenade.ts`) | frames | seq → shot | client input → host §13 gates | per frame, seq-gated |
| KB-shared-13.1-7 | X | bot signals in | `parseMsg` (`bot-protocol.ts`), `MsgRow`; `ArenaMessages.onFrame` (`server/messages.ts`) | rows | sender pawn → text/to | client `msg` frame → host §13.2 queue | untrusted; `chat` scope, text 1–256, `from` never read from the client |
| KB-shared-13.1-8 | X | bot signals out | `MsgFrame` (`bot-protocol.ts`), `MAX_MSG_ROWS` 64; `parseMsg` | rows | one `msg` batch per tick, host-stamped `from`/`seq`/`at` | host `tick` → `sendAll` | ≤4 rows/s, ≤64 rows/frame; 64-row client ring |
<!-- /generated -->

### 13.2 Baked and manifest inputs

<!-- generated: shared.13.2 -->
| ID | tag | state | container / owner | element type | key → value | written by | lifetime |
|---|---|---|---|---|---|---|---|
| KB-shared-13.2-1 | S | manifest view | `ArenaView` (`arena-view.ts`) | type | placements, bounds, spawn points, doors, aabbs, pickups, elevators, sounds | `game-manifest.ts` | boot-only |
| KB-shared-13.2-2 | S | scene graph | `SceneGraph` (`scene-graph.ts`), `parseSceneGraph` | places/portals maps | id → place / portal | manifest load | boot-only |
| KB-shared-13.2-3 | B | door locks (advisory) | `locksMatch`, `applyDoorLock` | portal fields | door id → `locked`/`key` | `parseSceneGraph`, rewritten from the compiled door | boot-only; **the door wins** |
| KB-shared-13.2-4 | S | spatial DAG | `SpatialDAG` (`spatial-dag.ts`), `loadSpatialDAG` | chunks/nodes; the raw exact bake (7,080 tris, hash e9499bc4) | node id → bounds; the 1,654 AABBs are the separate host collision set | manifest load; `withDagAabbs` is gone (413) | boot-only |
| KB-shared-13.2-5 | B | canonical hashes | `canonicalJson` (`scene-graph.ts`), `sha256Hex` | strings | — | host boot | one-shot |
| KB-shared-13.2-6 | S | place lookups | `indexGraph`, `stopOf`, `placeAt`, `isElevatorShaft` | maps | id → place; point → place | boot + per query | boot maps; queries stateless |
| KB-shared-13.2-7 | S | player capsule | `player.radius`/`player.height` (`web/game/arena.game.json`) → `ArenaView.pawnRadius`/`pawnHeight` | numbers; the static `ArenaView.pawnRadius` is 0.40; the owned player's snapshot `view.radius` is 0.45 (423) | — | `compileGame` (`game-manifest.ts`); per-pawn `view.radius` in the snapshot | boot-only; the 0.40 m radius sets the door strip (270); the 0.45 owned player is the bot's collision radius (423) |
| KB-shared-13.2-8 | X | named collision blocker | `BlockedBy` (`arena-view.ts`) | kind/component/id/source/axis/push/moved/x/y/z | — | host `blockedByFor` over the kernel `lastBlocker` | per entity/tick |
| KB-shared-13.2-9 | X | snapshot blocker field | `SnapshotBlockedBy` (`arena-view.ts`), `asSnapshot` (`wire.ts`) | `{ blockedBy?: BlockedBy }` | — | host `liveBlockedBy`; the wire pass-through | per snapshot; absent when free |
<!-- /generated -->

### 13.3 Authority containers (host-owned; shared factories)

<!-- generated: shared.13.3 -->
| ID | tag | state | container / owner | element type | key → value | written by | lifetime |
|---|---|---|---|---|---|---|---|
| KB-shared-13.3-1 | X | health rows | `PawnHealth` (`health.ts` factory, `PawnHealthState`) | Map | pawn id → hp/dead | host tick | per session → host §13 |
| KB-shared-13.3-2 | X | pickup inventory | `createPickupHost` (`pickups.ts`) | Set + Map + bags | placement id → placement; pawn → keys | host tick | per session → host §13 |
| KB-shared-13.3-3 | X | loadout | `createPawnKit` | two Maps | pawn id → ammo/weapon | host tick | per session → host §13 |
| KB-shared-13.3-4 | X | audit counters | `createAudit` (`audit.ts`), `AuditCounters` | counters | field → count | host tick | per session, monotonic → host §13 |
| KB-shared-13.3-5 | X | door rows | `DoorRuntime` (`doors.ts`), `pickDoorForUse` | rows | door id → leaf state | host | per session → host §13 |
| KB-shared-13.3-6 | X | elevator rows | `ElevatorRuntime` (`elevators.ts`), `ElevatorState` | rows | cab id → state | host | per session → host §13 |
<!-- /generated -->

### 13.4 Nav and bot derived

<!-- generated: shared.13.4 -->
| ID | tag | state | container / owner | element type | key → value | written by | lifetime |
|---|---|---|---|---|---|---|---|
| KB-shared-13.4-1 | S | floor index | `FloorIndex` (`movements.ts`), `floorIndexFor`, `buildFloorIndex` | CSR grid | cell → boxes | both halves | cached by array identity + length + epoch |
| KB-shared-13.4-2 | S | nav boxes | `navBoxes` (`nav/nav-boxes.ts`, re-exported by `grid.ts`) | `FloorBox[]` | — | bot planPointDag / host nav helper; no planLegs | per query/plan |
| KB-shared-13.4-4 | S | region graphs | `parseBakedRegions` (`regions.ts`), `indexRegions`, `overlayShutDoors` | maps | place id → graph | boot + per plan | boot file; overlay per plan |
| KB-shared-13.4-5 | S | route nets | `createRoadCache` (`route.ts`) | cache | gate signature → net | per plan | cached by signature |
| KB-shared-13.4-6 | S | plans | `planRoute` (`route.ts`), `planWedge` (`path.ts`), `resolveDagNode`/`dagMacroPath` (`route.ts`) | results | — | per plan | per plan, stateless; planLegs/planPath removed (496) |
| KB-shared-13.4-7 | S | bot fact record | `buildWorldState` (`state.ts`) | flat record | fact key → value | per sense tick | per tick |
| KB-shared-13.4-8 | S | arbiter latches | `judge` (`arbiter.ts`) | `Mind` | — | per bot per tick | per session latch |
| KB-shared-13.4-9 | S | sense rows | `SENSE_TICK_HZ` (`sense.ts`), `SensePawn`, `BotSense` | types | bot id → row | shared robot core; the host's old sense adapter removed (496) | per bot tick; no host producer |
| KB-shared-13.4-10 | S | action set and plan | `createBotContext` (`actions.ts`), `groundActions`, `alternativeStandAction` (`actions.ts`), `alternativeStandPoint` (`nav/stand.ts`), `estimateSeconds`, `chooseGoal` (`goap.ts`) | pure | — | per plan | per plan, stateless |
| KB-shared-13.4-11 | S | cover / aim solves | `evaluateCover` (`cover.ts`), `nearestCover`, `sampleAim` (`aim.ts`) | pure | — | per bot | per plan |
| KB-shared-13.4-12 | S | traces and sweeps | `traceHitscan` (`hitscan.ts`), `traceIndexed`, `sweepSegment`, `sweepIndexed`, `sweepDag` | pure | — | both | stateless; `MIN_HIT_DISTANCE` is shooter-only |
| KB-shared-13.4-13 | B | fire / grenade gates | `FireGate`, `GrenadeGate` (`grenade.ts`), `admitFire`/`admitGrenade` | per client | seq → accepted | host `onFrame` | per session |
| KB-shared-13.4-14 | B | grenade body | `GrenadeBody` (`grenade.ts`), `stepGrenade` | per body | id → body | host tick | ≤ `GRENADE_LIFE_S` 4 s |
| KB-shared-13.4-15 | B | LOS gate | `losGate` (`hitscan.ts`) | closure | — | per bot | injected clock |
| KB-shared-13.4-16 | S | door passage | `doorPassage` (`nav/follow.ts`), `Passage` | strip | — | `nav/move.ts`/the R1 seam, per walk | per walk; exact wall gap − 5 mm inset, never wider than the gap |
| KB-shared-13.4-17 | S | portal preference | `portalAllowed`/`choosePortal`/`portalCandidates` (`nav/route.ts`), `PortalPreference` | candidate set | — | per plan (the 319) | per plan; the stand/target and the team centroid |
| KB-shared-13.4-18 | S | follower yield | `shouldYield` (`nav/follow.ts`) | lower id | — | per step (the 324) | per step; both directions |
<!-- /generated -->

### 13.5 Single sources

<!-- generated: shared.13.5 -->
| ID | tag | state | container / owner | element type | key → value | written by | lifetime |
|---|---|---|---|---|---|---|---|
| KB-shared-13.5-1 | S | door yaw | `doorYawRadians` (`doors.ts`) + client copy `yawToRadians` (`client/arena-scene.ts`) | two bodies | — | — | **no cross test** |
| KB-shared-13.5-2 | S | pickup id encoding | `pickupBoxSource` (`pickups.ts`) | one encoding | — | host | **no behavior test** |
| KB-shared-13.5-3 | S | snapshot revival | `revive` (`wire.ts`) | one body | — | client | **no `revive` test** |
| KB-shared-13.5-4 | S | door use / leaf | `doorUseVolume` (`doors.ts`), `doorLeafBox` | two builders | — | host/client | tested (door suites) |
| KB-shared-13.5-5 | S | capsule overlap | `capsuleOverlapsAabb` (`pickups.ts`) | one test | — | host/client | tested (`pickup`, `nav-follow`) |
| KB-shared-13.5-6 | S | eye height | `EYE_HEIGHT` (`look.ts`) | one constant | — | all | tested (`look`, `pawn-feet`) |
<!-- /generated -->

### 13.6 Domain entities

One row per entity; the containers are the §13.1–§13.5 rows and the layer KBs.

<!-- generated: shared.13.6 -->
| ID | entity | shared factory / type | host container | client copy | test |
|---|---|---|---|---|---|
| KB-shared-13.6-1 | Pawn | `createPawnHealth`, `createPawnKit`, `createPickupHost`, `HeldInputs` | `health.rows` (hp), `kit` (ammo/weapon), `pickupHost` bags (keys), `held` (input) — host §13.4; `claimHost.table` (claim) — host §13.2 | `pawnVital`, the pawn layer, the owned prediction — client §13.2 | test/health.test.ts, test/pickup.test.ts, test/bot-client.test.ts |
| KB-shared-13.6-2 | Door | `doorLeafBox`, `doorUseVolume`, `doorInReach` (`doors.ts`); `shutDoorBoxes` (`bots/cover.ts`) | `doorHost`'s state Map + the live blockers — host §13.2 | `doorOpen` + the leaf swing — client §13.2 | test/door-block.test.ts, test/door-lock.test.ts, test/door-swing.test.ts, test/bot-cover.test.ts, test/door-reach.test.ts |
| KB-shared-13.6-3 | Cab | `ElevatorRuntime`, `stopForKey` (`elevators.ts`) | cabs + `riders` — host §13.2 | `cabState`/`cabPick` + the cab render — client §13.2 | test/bot-elevator.test.ts, test/elevator-exit.test.ts |
| KB-shared-13.6-4 | Pickup | `createPickupHost` (`pickups.ts`) | remaining/byId/bags — host §13.4 | the visual removal on the `pickup` frame — client §13.2 | test/pickup.test.ts |
| KB-shared-13.6-5 | Claim | — (host-only) | `claimHost.table` — host §13.2 | none (the welcome/`claims` frame only) | test/claims.test.ts |
<!-- /generated -->

### Ownership and authority graph

```text
host tick ──▶ health / pickupHost / kit / audit / door / elevator rows
 └──▶ welcome + frames (ArenaFrame) ──▶ client copies (visual, predicted)
host tick ──▶ snapshot ──▶ revive/asSnapshot ──▶ kernel EngineClient ──▶ client renderSnapshot
client frame ──▶ input/use/fire/grenade frames ──▶ parseArenaFrame ──▶ host gates ──▶ rows
manifest ──▶ ArenaView / SceneGraph (advisory locks) / SpatialDAG ──▶ both halves, boot-only
nav + bots ──▶ per-plan derived (navBoxes, grids, route nets, fact record) ──▶ host only
```

**Authority rule:** the host owns the rows above; the client predicts only its owned
pawn and camera and treats every host frame as truth; the bot is a host-side reader
with no state of its own outside the host §13 containers. The `X` rows point at
`agents/host-model.md` §13 / `agents/client-kb.md` §13 for the layer containers — this
section owns the contract, the layers own the containers.

### Trust boundary

- **Inbound** (client/bot → host) is untrusted: `parseArenaFrame` (`bot-protocol.ts`)
 rejects unknown `t`, bad JSON, and kernel messages, and finite-checks non-uniformly
 (`parseWelcomeExtras.ammo` coerces rather than rejects).
- **Host → client** snapshots are trusted but **not validated**: `asSnapshot`
 (`wire.ts`) is the only gate; a non-finite tick throws in the client's catch and
 the frame is lost (report S2).
- **Baked inputs** (`ArenaView`, `SceneGraph`, `SpatialDAG`) are trusted because they
 are host-built, with one deliberate exception: scene-graph door locks are advisory
 and rewritten from the compiled doors (`scene-graph.ts`).
- The kernel's `EngineClient`/`EngineWsServer` are named and linked, not modeled
 (open question 3).

### Candidate invariants

Checkable from the model; none is in §11 yet. One moves to §11 only when a test or
`@tag` confirms it.

- The host is authoritative; the client predicts only its owned pawn and camera — `client/boot.ts` (`predictOwned`), (`EngineClient`).
- Snapshots are trusted but unvalidated; `asSnapshot` is the only gate — `wire.ts`.
- Scene-graph door locks are advisory; the compiled door rewrites them — `scene-graph.ts`.
- The door-yaw duplicate has no cross-test — `doors.ts` vs `client/arena-scene.ts`.
- The pickup-id encoding has no behavior test — `pickups.ts`.
- Wall-clock time enters shared code only through the two injected defaults — `health.ts`, `hitscan.ts`.
- Audit counters never decrease — `audit.ts`.
- The inbound parser's finite checks are non-uniform — `bot-protocol.ts`
- `revive` rebuilds `$i` BigInts per snapshot — `wire.ts`.
- A fire/grenade seq is accepted once per gate — `hitscan.ts`, `grenade.ts`.
- `createRoadCache` keeps one net per gate signature — `route.ts`.
- `buildWorldState` sets both held-key facts — `state.ts`.
