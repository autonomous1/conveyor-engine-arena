# Dynamic doors in the static DAG — the missing/wrong blocker layer

| | |
|---|---|
| **Question** | Bot portal traversal is stalled under the DAG range-finder navigation. The DAG is static-only; the old AABB scheme had wall openings carved out of AABB blocks and a removable dynamic door. How should a door create an opening in the DAG that can block or be removed? |
| **Decision it informs** | The fix: a dynamic door-leaf blocker layer composed with the static DAG (not a DAG edit), and the specific bug in the current blocker helper that makes rotated/upper-floor doors wrong. |
| **Timebox** | 55 min (spent ~50). |
| **Window** | 2026-12-25 14:02 → 14:55 America/New_York. |
| **Read** | `src/shared/spatial-dag.ts`, `src/shared/hitscan.ts`, `src/shared/doors.ts`, `src/shared/bots/cover.ts`, `src/server/arena-host.ts`, `src/server/game.ts`, `packages/bot-client/proto/{brain-json.ts,nav/move.ts,brain/steps.ts}`, `test/spatial-dag.test.ts`, `test/bot-cover.test.ts`. |

## Answer

**The DAG is static by design and should stay static; the missing piece is a dynamic door-leaf blocker layer, and that
layer already exists — but its helper is wrong.** `spatial-dag.ts` states the invariant: *"dynamic doors, elevators,
props, and pawns stay out"* (`:1-6`); the wall openings are already carved in the static wall triangles. The hosts's
hitscan API is built to compose the static DAG with dynamic boxes: `traceHitscanDag(origin, dir, dag, aabbs, capsules)`,
`sweepDag(from, to, dag, dynamic, capsules)` and `hasLineOfSightDag(dag, from, to, dynamic)` all take `dynamic`
AABBs/capsules and return the nearest static-or-dynamic hit (`hitscan.ts:302-381`). The host passes
`shutDoorBoxes(...)` for the shut doors into LOS/cover/sweeps (`arena-host.ts:286,396,411,455,463`).

**The bug:** `shutDoorBoxes` in `src/shared/bots/cover.ts:41-50` builds an axis-aligned box from `position` and `size` and
**ignores `yaw`, `hinge`, and `position[1]`**:

```ts
minX = x - sx/2, maxX = x + sx/2, minY = 0, maxY = sy, minZ = z - sz/2, maxZ = z + sz/2
```

Doors are rotated (`yaw` 0/90/180/270, `hinge` left/right) and sit on raised floors (the sample door is at `y = 6`).
The correct box already exists: **`doorLeafBox(door)`** (`src/shared/doors.ts:120-164`) rotates the leaf corners by
`yaw`/`hinge` and sets `minY = position[1]`, `maxY = position[1] + height`. The host's AABB collision uses `doorLeafBox`
(`game.ts:620,858`); the bot-side `shutDoorBoxes` (a duplicate in `proto/brain-json.ts:964-979`, cached by
`doorSignature`) uses the naive box, and the proto's new navigation/LOS/cover steps use it (`proto/nav/move.ts:806`,
`proto/brain/steps.ts:155,229,353,486,547`). So the bot's door model and the host's collision disagree:

- a **90°/180° door** is blocked on the wrong footprint (width on X instead of Z); a ray through the actual opening passes
  the dynamic box → the bot sees an open gap through a closed door; where the box lands on empty space it blocks the wrong
  route;
- an **upper-floor door** (`y = 6`) is at `minY 0`, so LOS/sensor at floor 6 ignores the closed leaf and floor 0 gets a
  phantom block;
- the host collision (`doorLeafBox`) blocks the real leaf → the bot walks into it, collides, retries, and the portal
  traversal stalls.

**This is the most likely cause of the stalled portal traversal** — not the absence of a mechanism. The mechanism is the
dynamic box layer; fix the box.

## 1. The two halves of a door

| Half | Where it lives | State |
|---|---|---|
| **Opening** (wall gap) | static DAG wall triangles (the gap is already carved) | never changes |
| **Leaf** (blocking panel) | dynamic: `doorLeafBox(door)`; position/yaw/hinge/size/y; `open` boolean | closed/locked = present; open = absent |
| Door state | host doors → bot `world.doors()` (`open`, `locked`, `key`) | frame updates; `doorSignature` cache key |

The DAG does not need a "door capability": it needs the **dynamic leaf box** to be composed into every DAG query.
This mirrors the AABB scheme: the wall boxes had the gap; the door leaf was a removable dynamic AABB. With the DAG, the
wall gap is in the static mesh; the leaf must be a removable dynamic AABB (or a per-door BVH chunk) — same semantics,
better static geometry.

## 2. The fix

1. **Single correct helper.** Make `shutDoorBoxes` use `doorLeafBox`, not a hand-built box:
   - Change the input type to include `yaw`, `hinge`, `position[0..1..2]`, `size` (the runtime door shape already has
     them in `world.doors()`/`view.doors`).
   - Return `doorLeafBox(door)` for `!open` doors; `doorLeafBox` is already the host-collision shape, so the bot model
     matches the host exactly.
   - Remove the duplicate in `proto/brain-json.ts` (import the shared helper) or fix both; one source of truth.
2. **Tests that would have caught it:**
   - `shutDoorBoxes` vs `doorLeafBox` for yaw 0/90/180/270, hinge left/right, and floors y=0/6 equal box-for-box.
   - a closed door blocks `hasLineOfSightDag`/`traceHitscanDag`/`sweepDag` through the aperture; an open door does not.
   - a bot's `shutDoorBoxes` and the host's `doorLeafBox` agree (the model/collision invariant).
   - the door-signature cache invalidates on open/close; a door opened by another seat updates the boxes.
3. **Then the range sensor uses the same composition**:
   `traceHitscanDag(origin, dir, dag, dynamic, capsules)` / `hasLineOfSightDag(dag, from, to, dynamic)` where
   `dynamic = shutDoorBoxes(world.doors()) + prop boxes + pawn capsules` (props that are not in the static DAG; pawns as
   capsules if the sensor should see them). Closed/locked doors block; open doors do not; the DAG opening is what the
   rays see when the leaf is absent.
4. **Door state transition**: rebuild/invalidate the dynamic list when `doorSignature` changes; during an opening
   animation, mirror the host's collision state (`open` flag); the portal queue/token gates the crossing; the sensor's
   gap follower sees the opening only when the leaf is removed. A closed door should be a **wall** to the fan, not a
   passable gap.
5. **Props/cabs/pawns**: the DAG excludes props, cabs, pawns; if the range sensor should see them, add them to the
   dynamic list (AABBs/capsules); if not, they remain avoidance/LOS-only. Doors are the mandatory dynamic blockers;
   `view.aabbs` walls should not be duplicated (the DAG already has the static walls).
6. **Performance**: ~98 door boxes + ~265 prop boxes + pawns; a per-ray linear dynamic sweep is small, but a **dynamic
   AABB tree/BVH** (or the existing hitscan dynamic sweep, if measured) is the scalable option; the static BVH stays
   one chunk. Measure the dynamic list traversal at the scan budget (32 rays × 10 Hz).
7. **Alternative if exact leaf meshes are wanted**: per-door BVH chunks (or a dynamic BVH of the leaf mesh), enabled when
   closed; the AABB leaf is the host's own collision shape and is enough for consistency. Do not carve/re-bake the DAG at
   runtime; the static gap is correct.

## 3. The navmesh parallel

A navmesh solves the same problem with **off-mesh links** whose gate switches with the door state: closed = link
disabled, open = link enabled. The range-finder equivalent is exactly this dynamic blocker layer: unblocked rays through
the static gap when open, blocked when closed. Both need the door state; neither needs to re-bake the static world on
every door. This is a **semantic dynamic layer**, not a static-geometry change.

## 4. Why "door openings carved out of AABB blocks" does not translate directly

- In the AABB scheme, the wall was a set of boxes with a gap; the door was a dynamic box at the gap. The DAG wall mesh
  already has the gap, so the only dynamic part is the leaf.
- The host's `navBoxes` (AABB/grid) adds `doorLeafBox` for shut doors (`grid.ts:204-207`); the host's collision uses
  `doorLeafBox` (`game.ts`); the host's LOS needs the dynamic list (`shutDoorBoxes`), which is the buggy one. The
  DAG-based bot must mirror the **host's collision leaf**, not a new door model.
- If the DAG's door opening is not carved in the static mesh (a bake issue), that is separate: verify a closed-door ray
  through the aperture hits the leaf (with the corrected box) and an open-door ray passes; if the static mesh has a wall
  across the opening, the bake must carve it (the static wall gap), not the runtime.

## 5. Verification checklist

- [ ] `shutDoorBoxes` uses `doorLeafBox` (yaw/hinge/y); the duplicate in `proto/brain-json.ts` is removed or fixed.
- [ ] `hasLineOfSightDag`/`traceHitscanDag`/`sweepDag` block through a closed door at yaw 0/90/180/270 and floor y=6;
      pass through an open door.
- [ ] Bot `shutDoorBoxes` ≡ host `doorLeafBox` for the same door state (the model/collision agreement).
- [ ] Door open/close event invalidates the dynamic boxes; a door opened by another bot is seen as open on the next
      frame; a locked door stays blocked.
- [ ] The portal queue/token crosses only when `open`; the range sensor's gap follower does not choose a closed door.
- [ ] Scan cost with the dynamic list measured at 32 rays × 10 Hz; dynamic BVH if needed.
- [ ] Nav-gym door scenario: 8 bots, 1.073 m door, closed→open, no collisions/retries/stuck; throughput ≥ 0.5 bot/s.

## 6. Sources

- `src/shared/spatial-dag.ts` (static-only invariant; 7,080 triangles, 1 chunk).
- `src/shared/hitscan.ts:302-381` (`traceHitscanDag`/`sweepDag`/`hasLineOfSightDag` dynamic AABBs/capsules).
- `src/shared/doors.ts:120-164` (`doorLeafBox` — yaw/hinge/y).
- `src/shared/bots/cover.ts:41-50` (`shutDoorBoxes` — the buggy naive box).
- `src/server/arena-host.ts:286,396,411,455,463` (host dynamic door boxes); `src/server/game.ts:620,858` (host collision
  uses `doorLeafBox`).
- `packages/bot-client/proto/brain-json.ts:964-979` (duplicate naive box), `proto/nav/move.ts:806`,
  `proto/brain/steps.ts:155,229,353,486,547` (proto uses it for LOS/cover/movement).
- Recast/Detour off-mesh links as the navmesh parallel (`https://recastnav.com/`).
- three-mesh-bvh dynamic/refit options for a moving blocker BVH (`https://github.com/gkjohnson/three-mesh-bvh`); a
  dynamic AABB tree is the classic broad-phase equivalent.

`verified locally` — the static-only invariant, the dynamic query signatures, `doorLeafBox` vs `shutDoorBoxes`
implementations, the call sites, the sample door at y=6 and rotated doors. `documented externally` — Recast/Detour
off-mesh links, three-mesh-bvh dynamic options. `inferred` — that the wrong box explains the current portal stalls (the
tests in §5 should confirm it directly).
