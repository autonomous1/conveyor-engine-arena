# Shared knowledge base — flow (§1–§10)

`src/shared/` is the contract both halves run: the host's tick and the
client's frame execute the same movement, doors, hitscan, and scene-graph
code, and the bot runs the same planner. This is the layer map above
`agents/codemap.md`: who owns each behaviour, what is duplicated, and what a
call costs at the consumer. Every claim names the file and symbol; the codemap
owns `:line`.
The shared state and the cross-layer contract are §11–§13, in
`agents/shared-model.md`. A task's **Knowledge base** slot names the half it
needs; `agents/shared-kb.md` is the index.

Baseline (`984e20a`, 2026-11-14): 1,618 boxes, 98 doors, 4 cabs, 156 pickups,
16 agents; 630 tests at that commit; 757 on 2026-11-21 (755 pass, 2 skipped). Task 19's host numbers (`sweepSegment` 753 µs,
`floorIndexFor` rebuild 0.89 ms, `DoorBlockers.sync` 33 µs, `hasLineOfSight`
3.8 µs, F1–F10/H1–H11) are cited, not re-derived. Current (`4be44fa`, 2026-12-30):
1,654 AABBs, 98 doors, 4 cabs, 192 pickups; 8 host NPCs + 9 player agents.

*Last verified: 2026-12-30 @ 4be44fa.*

## 1. Layer map

| Group | Files | Host consumer | Client consumer | Cadence |
|---|---|---|---|---|
| wire/protocol | `wire.ts`, `bot-protocol.ts`, `fire-debug.ts`, `spawn-frame.ts` | frames out | frames in | per snapshot/frame |
| data model | `arena-view.ts`, `scene-graph.ts`, `pickups.ts`, `health.ts`, `audit.ts` | boot + tick | boot + snapshot | boot, tick, event |
| geometry | `doors.ts`, `elevators.ts`, `building-profile.ts`, `svg-bounds.ts`, `map-frame.ts` | doors/elevators | scene build, use prompt | tick, frame, boot |
| movement/collision | `movements.ts`, `hitscan.ts`, `look.ts`, `gamepad-map.ts` | owned step, fire, LOS | predicted step, shot, input | tick/frame |
| nav | `nav/nav-boxes.ts`, `funnel.ts`, `regions.ts`, `route.ts`, `path.ts`, `legs.ts`, `follow.ts` | team patrol places/route/region helpers | not used | per query/plan |
| bots | `bots/*` | the shared robot core (no host bot brain) | bot-client | per tick/plan |

The host is the authority for movement, doors, health, and pickups; the client
predicts only the camera and its own visual step; the bot-client (including the
host NPC instances) imports the frozen planner `goap.ts`
(`src/shared/bots/goap.ts`, kernel-independent). The host no longer runs a
separate bot brain/sense stack (496); its NPCs are the 495 launcher's bot-client
instances.

## 2. Wire and protocol

**Owns:** the bytes both sides accept and the trust boundary between them.

Client→host frames (`bot-protocol.ts` parsers) are **untrusted** and mostly
finite-checked; host→client snapshots are **trusted but not validated** — the
client's only gate is `asSnapshot` (`wire.ts`). `revive` (`wire.ts`)
rebuilds `$i` BigInts and allocates a fresh tree; `asSnapshot` then converts the
tick with `BigInt(Number(tick))`. A non-finite tick throws `RangeError` from the
snapshot path (report S2); the client's catch is `net.ts`, which reports the
fault and resyncs but loses the frame. `NaN` seq passes through.

The `msg` signal frame is fire-and-forget: client rows are queued per sender and
one batch (≤4 rows/s) goes out per tick; a rejected row is counted, not acked
(`messages.ts`).

Parser shape: each arena frame is JSON-parsed once, then a per-`t` parser
(`parseArenaFrame`, `bot-protocol.ts`). The finite checks are not uniform
(see the report's parser matrix): health hp, QA `waitFrames`, snapshot
vectors/follow numbers, and scene/regions hashes are checked; `welcome.ammo`
silently coerces `1e999` to 0 (`parseWelcomeExtras`). Unknown `t`,
kernel messages, and bad JSON return `undefined`.

**State: a grenade body (`shared §2`; the body lives at most 4 s).**

```mermaid
stateDiagram-v2
  [*] --> Flight: throw
  Flight --> Land: stepGrenade hit
  Land --> Blast: fuse
  Blast --> [*]
```

**Sequence: fire and hit (`shared §2`).**

```mermaid
sequenceDiagram
  participant C as client
  participant H as host
  participant G as fire gate
  participant T as traceIndexed
  C->>H: fire {seq, dir}
  H->>G: admitFire
  G->>T: trace
  T-->>H: hit pawn / miss
  H-->>C: health / fire-debug
```

**Sequence: throw and sweep (`shared §2`).**

```mermaid
sequenceDiagram
  participant C as client
  participant H as host
  participant G as grenade gate
  participant B as bodies
  C->>H: grenade {seq, dir}
  H->>G: admitGrenade
  G->>B: throwAs
  B->>B: stepGrenade (sweepSegment)
  B-->>H: blast row
  H-->>C: grenade pose / effect
```

## 3. Data model

**Owns:** the manifest view, the scene graph, pickup ids, health, and audit.

`arena-view.ts` is the manifest projection the client renders and the host
uses; its validation lives in `server/game-manifest.ts` (out of this layer).
`parseSceneGraph` (`scene-graph.ts`) is the data-model validator: it
requires an object, `formatVersion: 1`, `units: "meters"`, exactly one
`outside` place, arrays of places/portals, known door ids, increasing elevator
stops, matching landings/joins, a room for each shaft, and known stair joins.
A door-lock/key disagreement is **not** an error: it is a warning and the
portal is rewritten from the compiled door row — the graph's locks
are advisory (task 19 F10). Unknown extra fields are ignored.

Pickup ids are strings; `pickupBoxSource` (`pickups.ts`) is the one encoding
the host uses for the AABB source. `createPawnHealth` (`health.ts`) takes an
injected `now`; `audit.ts` is a pure counter set.
The cross-layer state model — who owns each value and what crosses the boundary —
is §12.

## 4. Geometry

**Owns:** the door quarter-turn, the use volume, leaf boxes, elevator
stops/landings, building profiles, SVG bounds, and the map frame.

`doorYawRadians` (`doors.ts`) wraps degrees to quarter turns; the client
re-implements the same body as `yawToRadians` (`client/arena-scene.ts`) —
see §9. `doorUseVolume` (`doors.ts`) builds the overlap box from the leaf
frame; the host adds it to the obstacle list never, only the use test
(`@why` in source). `doorLeafBox` is the shut blocker the host adds.
`elevators.ts` models stops/landings and the cab ride; the client renders the
same rows (`client/elevator-room.ts`). Building profiles and SVG bounds are
boot/bake-only; `map-frame` is the shared XZ↔panel mapping.

## 5. Movement and collision

**Owns:** the floor index, the three trace implementations, capsule overlap,
input intent, and the pad maps.

`movements.ts` owns the CSR floor grid: `floorIndexFor` caches by
array identity + length + last + `dynamicEpoch`; `buildFloorIndex` is
the rebuild; `floorAlongMoveIndexed` is the client/server step query.
Task 19 owns its rebuild cost (F5) and the indexed-vs-linear traces:
`traceIndexed` (`hitscan.ts`) is the hot path, `traceHitscan` is
the reference, `sweepSegment` is grenade-only and linear (F1).
`capsuleOverlapsAabb` (`pickups.ts`) is the one overlap test; `moveIntent`
(`look.ts`) and `EYE_HEIGHT` are the shared frame conventions.
`gamepad-map.ts` is input-only.

## 6. Nav

**Owns:** the exact static DAG and its dynamic blocker overlay, the region
graphs, the shared route/portal rule, the bounded start wedge (`planWedge`), the
retained AABB/spec helpers (`navBoxes`/`spec*`) and the retained shared
stand/follow helpers. The occupancy grid, `planPath`/`planLegs` and the shared
follower were removed by 496; the production bot point/place nav is
`packages/bot-client/src/nav/{move,follow,dag-sensor,gap,wander}.ts` (486-489,
505-508). The host uses `planRoute`/regions for `npcPatrolPlaces` and `navBoxes`
for nav helpers.

`navBoxes` (`nav/nav-boxes.ts`, re-exported by `grid.ts`) flattens the view
AABBs + door leaves; `overlayShutDoors` (`regions.ts`) drops shut portals;
`createRoadCache`/`planRoute`/`portalAllowed`/`choosePortal`/`portalCandidates`
(`route.ts`) are the shared route/portal rule. The 490 `resolveDagNode`/
`dagMacroPath` remain in `route.ts`; `planPath`/`planLegs`/`grid`/`follow` are
removed. `legs.ts` keeps only the minimal `NavCache`; `follow.ts` keeps
`shouldYield`/`wishTo`/`doorPassage`/`doorStand`/`Pose`/`Follow*`; `stand.ts`
keeps the stand/R3d alternative helpers. The bot's `nav/move.ts` owns
`planPointDag`/`planDagLegs` and the `planWedge` start escape; `nav/follow.ts`
is the ORCA follower plus the 412 DAG sensor/gap local and exact capsule/AABB
probes (no occupancy grid); `nav/wander.ts` is the 505 old host wander
judge/sampler. The 402/403 start escape is `planWedge`; the 464 align/press gate
is the shared `doorInReach` use-volume test.

**The exact static DAG and the dynamic overlay (413/421/422/429).**
`world-loader.ts` serves the raw `web/game/spatial-dag.json` as the static DAG
(7,080 triangles, 182 nodes, hash `e9499bc4`); `withDagAabbs` is gone. The 1,654
`ArenaView` AABBs remain the separate host collision set. The dynamic half is
composed at query time: `shutDoorBoxes` (`bots/cover.ts`) returns the host
`doorLeafBox` (yaw/hinge/sill y) for every shut leaf, `elevatorDynamicBoxes`
(`spatial-dag.ts`) selects the lift landing/door-frame AABBs contained within
each elevator bounds ±0.25 m, and the 412 sensor adds mesh props and pawns per
scan. `hasLineOfSightDag`/`traceHitscanDag`/`sweepDag` take these boxes as
`dynamic`; the static DAG never carries a door, lift or pawn. The 486-489 bot
point nav and follower are the production route; the 496 removed the shared
`planPath`/`planLegs`/grid/follower port. The 490 shared DAG route was added and
then removed by 496; the shared route keeps `planRoute`/portal/region and the
DAG node/macro helpers.

## 7. Bots

**Owns:** the planner, the state record, action/goal factories, the arbiter
latches, sensing, flee scoring, and aim.

`goap.ts` is the frozen planner (`@why` string keys, deterministic ties).
`state.ts` builds the flat fact record; a held key sets both `hasKey` and
`holding` (invariant). `actions.ts`/`goals.ts` are the grounded action and
priority factories (task 11 tags); the R3d `standAlt:<key>` alternative
(`alternativeStandAction`, 359) and the clear-ring point (`alternativeStandPoint`
in `nav/stand.ts`) are shared, so the bot and host ground the same stand actions.
`arbiter.ts` latches Escape until outside
and Evade under fire; the bot-client's brain/`nav/wander.ts` (npcJudge) calls
`judge`/the old priorities (505). The host's old `bot-brain.ts`/`bot-sense.ts`
were removed by 496; the shared robot core remains for the bot-client. `sense.ts`
keeps the shared sensor types; `flee.ts` scores region centres; `aim.ts` is the
pure RNG-driven shot solve. All take the RNG/clock from the caller.

## 8. Determinism and injection

**Owns:** where time and randomness enter shared code.

No algorithm reads `Math.random`; no algorithm reads the wall clock except the
two injected defaults: `createPawnHealth(now = Date.now())` (`health.ts`) and
`losGate(clock = Date.now())` (`hitscan.ts`). The bot-client brain/follower
inject a clock and `splitMix` RNG; the host's old bot brain/sense are gone (496).
`goap.ts` and `aim.ts` state their determinism in their headers. A new hidden
clock in shared would break bot replays and both hashes; the defaults are the
only boundary.

## 9. Single-source table

| Convention | Shared | Consumer copy |
|---|---|---|
| Door yaw quarter-turn | `doors.ts doorYawRadians` | **Yes**: `client/arena-scene.ts yawToRadians` (identical body) |
| Door use volume | `doors.ts doorUseVolume` | No copy; host `server/doors.ts` and `pickDoorForUse` use it |
| Capsule overlap | `pickups.ts capsuleOverlapsAabb` | No copy; host `server/game.ts`, pickups use it |
| Movement intent | `look.ts moveIntent` | No copy; client `boot.ts`, host `game.ts` |
| Eye height | `look.ts EYE_HEIGHT` | No copy; client/server/bot import it |
| Pickup id encoding | `pickups.ts pickupBoxSource` | No copy; host `server/pickups.ts` |
| Snapshot revival | `wire.ts revive` | No copy; client `net.ts` |
| Door leaf box | `doors.ts doorLeafBox` | No copy; host `DoorBlockers` uses it |

The one real duplicate is door yaw; the two bodies are byte-identical today, and nothing fails if one drifts. The test pins for these pairs are in §11; the `X` rows in §13 carry the boundary contracts these single sources feed.

## 10. Hot-path table

Historical measurements on the 2026-11-14 baseline, Node v24.0.2, median of
three runs unless noted; the 486/496 nav rows below name the current consumer.
The task's calibration numbers are in parentheses where they differ by >2×.

| Shared call | Consumer / cadence | µs/call | Calls/s | Cost | Budget share |
|---|---|---:|---:|---|---|
| `pickDoorForUse` over 98 rows | client `overlapsDoor`, per frame | **26.6** (body 21.7 + build 4.9) | 60 | **1.60 ms/s** | 0.16% of 16.7 ms |
| `doorUseVolume` ×98 | inside the pick | **14.7** | 60 | 0.88 ms/s | 68% of the pick |
| `pickDoorForUse` over `view.doors` | host press, per event | **49.0** (cal. 126.4) | event | — | per press |
| `judge` | bot-client NPC/team brains (the host's old brain is gone, 496) | **0.38** (cal. 3.9) | bot ticks | 0.12 ms/s | 0.012% of 50 ms/tick |
| `placeAt` | bot-client/host nav helpers | **1.5** (cal. 5.8) | per query | 0.96 ms/s | 0.096% of tick |
| `navBoxes` | bot nav point/place planner / host team-place helper (no `planLegs` memo) | **460** (cal. 1,218) | per query/plan | — | per plan, not tick |
| `revive` (16 entities) | client, per snapshot | **55** | 20 | 1.10 ms/s | 0.11% of the second |
| `parseArenaFrame` | both, per frame | **0.9** (cal. 9.96) | 20–60 | ~0.05 ms/s | negligible |
| `canonicalJson` (full graph) | host boot hash | **3,415** | once | 3.4 ms boot | boot-only |
| `asSnapshot` hostile tick | client snapshot | **throws** | — | frame lost | robustness |

