# Client knowledge base — model (§11–§14)

The frame budget table (§11), the invariant index (§12), the client state model
(§13), and the layer map plus single-source pointer (§14). The frame flow
(§1–§10) is in `agents/client-flow.md`; the section numbers are the pre-split
ones, so a task that names `client-kb` §13 still means this §13.
`agents/client-kb.md` is the index.

*Last verified: 2026-12-30 @ 4be44fa.*

## 11. Frame budget table

**Owns:** the per-frame operations, their measured or static basis, and the share of the 16.7 ms frame each costs.

| Operation | Per frame | Basis | % of 16.7 ms | Verdict |
|---|---|---:|---:|---|
| Door-swing search (`getObjectByName` × 98) | **50.2 µs** | measured, median of 3 | 0.30% | cache the hinge |
| Door-swing cached hinge | **24.2 µs** | measured, median of 3 | 0.15% | the fix's floor |
| `renderSnapshot()` (frame) | not measured | kernel-owned | — | static |
| `renderSnapshot()` (snapshot path) | 20/s extra | counted | — | kernel-owned |
| `cameraAim` | 0.76 µs | measured | <0.01% | gated by `wantInfo` |
| Info `paint`/`paintInfo` | 1 DOM+`cssText` write | static count | — | runs even when hidden |
| HUD status/profile/pad writes | 3 DOM writes + strings | static count | — | gate on change |
| `probeCabs` | 4 objects + array | static count | — | called unconditionally |
| `render.entities.find` | O(16) | counted | <0.01% | trivial |
| Info raycast (`refresh`) | 0 (guard) | source | 0% | refuted |
| Audio voice churn | amortised | source | — | capped/disconnected |
| Scene-map repaint | gated | source | — | only when moved |
| `formatOverlay` | only when stats visible | source | — | gated |

## 12. Invariant index

**Owns:** the client `@invariant` entries and the invariants this review found missing (report findings, not tags).

Existing `@invariant`s touching this layer:

<!-- generated: client.12 -->
| ID | symbol | statement | test | tag | D# | verified |
|---|---|---|---|---|---|---|
| KB-client-12-1 | `EchoDedupe` | one waiting local play covers exactly one echo inside the window | test/client-invariants.test.ts::echo_dedupe_consumes_once | @invariant | — | 2026-12-05 @ ef07fea |
| KB-client-12-2 | `RateWindow` | no snapshot in a window leaves `tickPerSec` unset | test/client-invariants.test.ts::rate_window_tick_unset_without_snapshot | @invariant | — | 2026-12-05 @ ef07fea |
| KB-client-12-3 | `floorLabel` | floor 1 is the lowest stop; away from a lift it falls back to `y <m>m` | test/client-invariants.test.ts::floor_label_uses_lowest_stop | @invariant | — | 2026-12-05 @ ef07fea |
<!-- /generated -->

Missing, found by this review (report findings, not tags): the door rig has no
hinge cache; the info probe paints even when nothing is shown; HUD writes are
not gated on text change; the frame fault path has no backoff; no scene
teardown is called on the page path.

## 13. Client state model

**Owns:** the map of the client's state — which container holds which record, its
key, who writes it, and how long it lives. The frame flow is §1–§10; the sub-system
internals are the linked sections and the codemap. `S`/`B`/`X`: see
`agents/AGENTS.md` "KB row classifications".

### 13.1 Boot-time and read-only

<!-- generated: client.13.1 -->
| ID | tag | state | container / owner | element type | key → value | written by | lifetime |
|---|---|---|---|---|---|---|---|
| KB-client-13.1-1 | S | page inputs | `view`, `opts` (`boot.ts`) | `ArenaView`, opts | — | main/solo | boot-only |
| KB-client-13.1-2 | S | DOM layers and overlays | `hud`, `hitMarker`, `sceneMap`, `options` | §7 factories | — | boot | page-lifetime |
| KB-client-13.1-3 | S | renderer, scene, debug overlays | `arena`, `collisionDebug`, `cabDebug` | three scene + aabb/cab groups | cab id → debug mesh | boot, `options` | page-lifetime |
| KB-client-13.1-4 | S | loaded visuals | `visuals` | placements/doors/templates/mixers | placement id → model, door id → rig | boot | boot-only; visibility mutates |
| KB-client-13.1-5 | S | page subsystems | `viewmodel`, `pawns`, `input`, `probe` | §5–§7 | — | boot | page-lifetime |
| KB-client-13.1-6 | S | effect pools | `lasers`, `grenades`, `explosions`, `laserImpacts`, `surfaceExplosions`, `beamSheets`, `characterFx` | §9 pools, bounded | slot/pose → active effect | `drawFrame` plays | bounded; cleared on fault |
| KB-client-13.1-7 | S | sound system | `sfx`, `pickupSounds`, `doorSounds`, `elevatorSounds` | §8 | effect name → voices | boot, host frames | page-lifetime; unlock listeners removed |
| KB-client-13.1-8 | S | elevator rooms | `elevatorRooms` | `createElevatorRooms` | cab id → room | `applyCab` | page-lifetime |
| KB-client-13.1-9 | X | kernel client | `client` | `EngineClient` | entity id → interpolated pose; owned id | `link` | per session, kernel-owned (§3–§4) |
| KB-client-13.1-10 | S | diagnostics and debug hooks | `diag`, `fireDebug`, `botLabels`, `pushModel` | §10; the `botLabels` option is host-unused after the 496/501 host label removal (the protocol/render stay) | — | boot | page-lifetime |
| KB-client-13.1-11 | S | QA surface | `installQaApi` | `QaApi` | — | boot when `qa` | only with `qa` |
<!-- /generated -->

### 13.2 Per-entity containers

<!-- generated: client.13.2 -->
| ID | tag | state | container / owner | element type | key → value | written by | lifetime |
|---|---|---|---|---|---|---|---|
| KB-client-13.2-1 | S | players seen | `playerIds` | Set<number> | entity id | `onPlayers` | replaced per `players` frame |
| KB-client-13.2-2 | S | player teams | `playerTeams` | Map | entity id → team | `onPlayers` | replaced per `players` frame |
| KB-client-13.2-3 | S | door open state | `doorOpen` | Map | door id → open | welcome, `swingDoor` | per session; last host frame wins |
| KB-client-13.2-4 | B | cab state and local pick | `cabState`, `cabPick` | Maps | cab id → `ElevatorState` / stop | `applyCab`, ship input, open/closed | per session |
| KB-client-13.2-5 | B | pickups remaining | `pickupIds` + `visuals.placements` | Set + placement visibility | placement id | `onPickupSet`/`onPickup` | until taken |
| KB-client-13.2-6 | B | predicted-shot boxes | `shotBoxes` | ray list (`createRayBoxList`) | — | rebuilt per shot | per shot |
| KB-client-13.2-7 | X | pawn vitals | `pawnVital` | Map | entity id → `{hp, dead}` | health frames | per session |
| KB-client-13.2-8 | S | pawn renders | `pawns` | `PawnLayer` map (`presentation.ts`) | entity id → clone | `apply` | per entity lifetime |
| KB-client-13.2-9 | B | scene-map markers | `sceneMap` (`scene-map.ts`) | layer → samples map, `selfLabel`, `dirty` | layer → samples | `setSelf`/`setPlayers` | repaint when dirty |
| KB-client-13.2-10 | B | echo dedupes | `ownLaserEcho`, `ownGrenadeEcho` | `EchoDedupe` (`audio.ts`) | one waiting local play | `noteLocal`/`echo` | window; cleared on fault |
<!-- /generated -->

### 13.3 Per-frame and per-input

<!-- generated: client.13.3 -->
| ID | tag | state | container / owner | element type | key → value | written by | lifetime |
|---|---|---|---|---|---|---|---|
| KB-client-13.3-1 | B | aimed owned id | `aimedPawn` | `let` number | — | `drawFrame` | replaced when the owned id changes |
| KB-client-13.3-2 | B | send sequences | `fireSeq`, `grenadeSeq`, `useSeq` | `let` number | — | sends | monotonic per page |
| KB-client-13.3-3 | B | send clocks | `nextFireAt`, `nextGrenadeAt` | `let` ms | — | `advance*Clock` | per fire/grenade |
| KB-client-13.3-4 | B | fire-debug trace | `pendingFireLog`, `awaitFireReply`, `loggedFireSnap` | `let`s | — | send/reply | per shot; cleared in `frame` |
| KB-client-13.3-5 | B | inbound queues | `laserQueue`, `grenadeQueue` | arrays | push per frame | `onLaser`/`onGrenade` | drains per frame; cleared on fault |
| KB-client-13.3-6 | B | QA capture reply | `snapshotSend` | `{ current }` | — | `link` wiring | per page; used by `answerQaCapture` |
| KB-client-13.3-7 | B | first snapshot | `sawSnap`, `resolveSnap`, `firstSnapshot` | `let` + Promise | — | `onApplied` | one-shot |
| KB-client-13.3-8 | B | QA freeze/follow | `frozen`, `followId`, `followBack`, `followUp` | `let`s | — | QA API | until cleared |
| KB-client-13.3-9 | B | frame clock and input accumulator | `last`, `sendAcc`, `sendDt` | `let` / const | — | `drawFrame` | per frame |
| KB-client-13.3-10 | B | counters and rate window | `seenSnaps`, `resyncs`, `rates` | numbers + `RateWindow` (`rates.ts`) | — | frame + `onStatus` | per session / rolling window |
| KB-client-13.3-11 | B | door-swing clock | `lastDoorTick` | `let` ms | — | `frame` | per frame |
| KB-client-13.3-12 | B | info-probe inputs | `wantInfo`, `probeOwn`, `probeOwnedId`, `probePawns` | `let`s | — | `drawFrame`, reset | per frame |
| KB-client-13.3-13 | B | status and hint | `statusText`, `consoleHint` | `let`s | — | `onStatus`/faults | replaced; hint latches |
| KB-client-13.3-14 | B | fire-debug watch | `debugPawn`, `debugPawnWatch`, `sawFiniteCamera` | `let`s | — | sends, frame | per shot / per frame |
| KB-client-13.3-15 | B | effect clock | `fxNow` | `let` ms | — | `drawFrame` | per frame |
| KB-client-13.3-16 | S | input state | `input` (`input.ts`) | `keys` Set + yaw/pitch/locked/fire | key → down | listeners, `update` (§6) | per page |
| KB-client-13.3-17 | S | HUD state | `hud` (`hud.ts`) | strings + flags | — | `setStatus`/`setStats` (§7) | page-lifetime |
| KB-client-13.3-18 | S | net intake state | `net.ts` | `lastSeq`, `lastSnapAt`, `recovering`, `inputSeq`, `resyncs`, `closed` | — | frames (§3) | per session |
| KB-client-13.3-19 | S | subsystem containers | `diag.seen` (`diag.ts`), `characterFx.states` (`character-fx.ts`), `grenades.props` (`grenade.ts`), `viewmodel.ticket` (`viewmodel.ts`) | maps / counters | id → row/prop | per effect (§9–§10) | per session |
<!-- /generated -->

### Ownership graph

```text
page ──▶ boot closure (everything below)
snapshot ──▶ client.renderSnapshot ──▶ pawns / pawnVital / status / scene map
local input ──▶ fireSeq/grenadeSeq/useSeq ──▶ link.send* ──▶ prediction (owned pawn only)
local play ──▶ EchoDedupe.noteLocal ──▶ host echo ──▶ EchoDedupe.echo (drop the duplicate)
QA capture ──▶ answerQaCapture ──▶ snapshotSend ──▶ link.sendQaSnapshotData
scene ──▶ HUD text / scene-map markers / info probe
host frames ──▶ doorOpen / cabState / pickupIds / playerIds ──▶ per-frame consumers
```

### Trust boundary

Host snapshots are authoritative: `pawnVital`, `doorOpen`, `cabState`,
`pickupIds`, and the rendered entities all come from host frames, and
`client.renderSnapshot()` is the kernel's interpolation of them (`boot.ts`,
§3–§4). The client predicts only the owned pawn (`predictOwned`,
`EngineClient` ); its local fire/grenade play is deduped against the host
echo. The QA/diag paths are gated by `qa`.
The `X` rows name the boundary only — the contract lives in
`agents/shared-model.md` or the model repo.

### Candidate invariants

Checkable from the model; none is in §12 yet. One moves to §12 only when a test or
`@invariant` confirms it.

- `firstSnapshot` resolves exactly once, on the first applied snapshot — `boot.ts`.
- The frame fault clears every effect pool, both queues, and both echo dedupes — `boot.ts`.
- `fireSeq` / `grenadeSeq` / `useSeq` only advance on a successful send and never decrease in a page — `boot.ts`.
- The owned-pawn prediction never overwrites authoritative state (kernel contract, not written here) — the client only calls `renderSnapshot()`/`authoritative`, `boot.ts`.
- The QA capture and probe paths run only with `qa` — `boot.ts`.
- `laserQueue` / `grenadeQueue` are emptied every frame, including after a fault — `boot.ts`.
- `wantInfo` is reset at the top of every frame and set from the frame's input sample — `boot.ts`.
- The audio unlock listeners are removed on the first running resume — `boot.ts`.


## 14. Layer map and single sources

**Owns:** the pointer to the shared layer map, single-source table and test pins, plus the client-only authority note; it holds no copy.

The group table is `agents/shared-flow.md` §1; the single-source table is §9;
the test pins are `agents/shared-model.md` §11. Do not replicate either here —
a second copy is the drift hazard the single-source table exists to prevent.

The client predicts only the camera and its own visual step; every other value
comes from a host frame (§13).
