# Client knowledge base — flow (§1–§10)

The browser frame of the arena client: boot, the RAF loop, snapshot intake,
scene construction, input, HUD, audio, effect pools, and diagnostics. This is
the layer above `agents/codemap.md`: the map, not the index. Every claim names
the file and symbol; the codemap owns `:line`. Kernel-owned work is named, not
described. The client's state model (§13) is the model half,
`agents/client-model.md`; `agents/client-kb.md` is the index.

Baseline (`984e20a`, 2026-11-14): 1,618 boxes, 98 doors, 4 cabs, 156 pickups,
16 agents (`loadArena()`); 630 tests at that commit; 757 on 2026-11-21 (755 pass, 2 skipped). Target frame is 16.7 ms at 60 Hz.

*Last verified: 2026-12-05 @ a5d6c6b.*

## 1. Boot and composition

**Owns:** page entry, manifest fetch, scene load, socket, and the one RAF loop.

`src/client/main.ts` fetches `/arena.json`, resolves the ws URL, and calls
`boot` (`src/client/boot.ts`); `solo-main.ts` does the same through
`startSolo` (`src/client/solo.ts`). `boot` fetches the game files, builds the
renderer/scene (`createArenaScene`), loads visuals (`loadArenaVisuals`), then
constructs input, HUD, scene map, audio, the net link, and the frame closure.
Construction order matters: HUD and audio must exist before the first snapshot
can call `onStatus`/`play`; the scene must exist before `renderSnapshot()` sizes
the pawn layer. The entry points run once per page; there is no re-boot path. The containers
this boot creates, with their keys and lifetimes, are §13.

**State: boot to ready (`client §1`).**

```mermaid
stateDiagram-v2
  [*] --> Boot: page entry
  Boot --> Loading: /arena.json
  Loading --> Scene: manifest + game files
  Scene --> Ready: input, HUD, audio, net
  Ready --> Ready: RAF frame (60 Hz)
  Ready --> Fault: drawFrame throws
  Fault --> Ready: report + resync
```

## 2. The frame loop

**Owns:** the 60 Hz presentation loop and its fault path.

`frame(now)` (`boot.ts`) calls `drawFrame`, then `hitMarker.tick`, the 98-rig door-swing pass, the info probe, and
schedules the next RAF. A throw anywhere in `drawFrame` enters the
catch: it reports the fault, writes the console hint, clears every
effect pool and both echo dedupes, stops audio, renders once, and continues the
RAF. There is no backoff; the next frame runs the same body.

`drawFrame(now)`: dt clamp to 50 ms; prop mixers unless frozen; input
menu gate + `input.update` + `sample`; `client.renderSnapshot()`
(kernel); owned-pawn lookup; fire/grenade clocks and sends; use/cab
input; predicted trace and camera presentation; laser/grenade queue drain;
effect pool updates; listener update; character FX; pawn layer apply; bot
labels; input send at `INPUT_HZ`; elevator-room tick; HUD status/profile/pad;
scene map; `renderer.render`; stats overlay when visible. The order is a
contract: input is sampled before clocks, clocks before sends, snapshot render
before all per-frame consumers.

## 3. Snapshot intake and resync

**Owns:** applying host snapshots without stalling the frame.

`net.ts` handles a `snapshot` message by `applySnapshot` (kernel), acking the
seq, then calling `client.renderSnapshot()` **again** (`net.ts`) to count
entities for the status line; a delta that renders zero entities requests a
resync. Seq gaps request a resync. Status is delivered to
`onStatus`, which is `hud.setStatus` via `boot` (`boot.ts`). The two
`renderSnapshot()` calls per snapshot+frame are kernel-owned (`EngineClient`,
`conveyor-engine-client`).

## 4. Interpolation and presentation

**Owns:** turning 20 Hz snapshots into a 60 Hz picture.

`renderSnapshot()` returns the interpolated entity list; `presentation.ts`
(`PawnLayer`) owns cloned/billboard characters and applies the list each frame
(`boot.ts`); `pawn-feet.ts` adjusts root/foot offsets; `viewmodel.ts` keeps
the weapon on the camera. `presentShot` (`shot-view.ts`) positions the camera
at the owned eye and draws an optional segment. Snapshots are the truth;
nothing here integrates gameplay state except the camera and predicted laser.

## 5. Scene construction

**Owns:** what the renderer draws and what it clones.

`loadArenaVisuals` (`arena-scene.ts`) loads GLBs and builds the `doors` rig
map (98), placements, and lights. Static meshes go through
`placeStaticInstances`: one `InstancedMesh` per non-skinned mesh.
Door frames are instanced by `placeStaticDoorFrames`; the moving **leaf** is a
clone per opening (`placeDoorModel`), because each hinges independently.
Pawns are cloned per agent by `PawnLayer` (`presentation.ts`); a missing asset
falls back to a capsule. `tickDoorSwing` eases the hinge by
`group.getObjectByName("hinge")` each frame. `placeRoomLights` adds
point/rect lights; lights have no draw call.

## 6. Input

**Owns:** keyboard, mouse, pointer lock, and the one gamepad.

`attachPlayInput` installs 9 window/document listeners once (`input.ts`);
`update(dt)` polls the pad and `sample` returns the frame's
`PlaySample`. Menu-open and pointer-lock gates live in `sample`; fire/use/
grenade bits are consumed by `boot`'s clocks. Listeners are page-lifetime; the
options dialog adds its own 8 (`options.ts`), HUD 5 (`hud.ts`), scene map 2
(`scene-map.ts`), arena resize 1 (`arena-scene.ts`), audio unlock 3
(`boot.ts`, removed on unlock), auth landing 4, net visibility 1
(`net.ts`, removed on close).

## 7. HUD, overlay, scene map

**Owns:** the DOM the player reads, and its write gates.

`createHud` builds status/profile/pad/stats/info (`hud.ts`). `setStatus`
 writes `textContent`; `setPad` rewrites a label and colour;
`paintInfo` rewrites `textContent` **and the whole `cssText`**;
`setStats` is gated by `statsVisible`. `drawFrame` calls
`setStatus`/`setProfile`/`setPad` every frame (`boot.ts`) and
`probe.refresh` → `paint("")` every frame via the info probe (`createInfoProbe`, `info-probe.ts`). The scene map
repaints only when `selfMoved`/`playersMoved`/dirty (`scene-map.ts`), and the
other players are drawn in their team's color (yellow when the map assigns none).

## 8. Audio

**Owns:** one `AudioContext`, decoded samples, positional voices, and dedupe.

`createSfx` fetches and decodes once; `unlock` runs on the first gesture
(`boot.ts`). Each effect has `maxVoices`; `pickVoice` (`audio.ts`)
reuses a free/ended slot, then allocates up to the cap, then evicts the oldest.
`stopVoice` calls `stop` and `disconnect`; `stopAll` walks every
effect. `EchoDedupe` gates the local play/host echo pair (three uses in
`boot`). No per-shot node leak found.

## 9. Effect pools

**Owns:** explosions, surface blasts, lasers, grenades, hit marker, character
FX, and beam overlays.

Each pool is bounded and cleared on a frame fault (`boot.ts`):
`explosions.clear()`, `laserImpacts.clear()`, `surfaceExplosions.clear()`,
`pickupSounds.clear()`, `doorSounds.clear()`, `elevatorSounds.clear()`,
`characterFx.clear()`, both beam `fx.clear()`, plus `lasers.drop()` and
`grenades.drop()`. Per-frame drains reuse arrays (`laserQueue`,
`grenadeQueue`) and call `expire`/`update` with the clamped dt. Pool objects
expose `dispose` (`explosion.ts`, `presentation.ts`,
`aabb-debug.ts`) but no caller runs them at page scale.

## 10. Diagnostics and QA

**Owns:** fault capture and the `qa=1` hooks.

`createClientDiag` (`diag.ts`) keys faults and suppresses repeats, emitting
a summary every `SUMMARY_EVERY`; `reportFrameFault` bounds labels and
never prints raw credentials. `boot`'s catch reports the frame fault, writes
`presentFaultHud`, and clears pools. QA installs only for `qa=1`
(`qa.ts`, `boot.ts`); `takeHashToken` moves the fragment token into
session storage once.
