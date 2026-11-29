# Routing in the static world — the occupancy grid is the router; the DAG is not

| | |
|---|---|
| **Question** | Where does `src/` use an occupancy "grid" for route planning, and is the spatial DAG (the baked hierarchy) used to plan routes through the static world? |
| **Decision it informs** | Whether a route-planning refactor should use the DAG's place adjacency, and whether `planDagPath` is live code. |
| **Timebox** | 45 min (spent ~40). |
| **Window** | 2026-11-29 14:17 → 15:00 America/New_York. |
| **Read** | `src/shared/nav/{grid,route,legs,path}.ts`, `src/shared/spatial-dag.ts`, `src/shared/hitscan.ts`, `src/shared/grenade.ts`, `src/server/{game,arena-host,world-loader}.ts`, `src/shared/bots/cover.ts`. |

## Answer

**No — the DAG is not used to plan routes in production.** Routes are planned in two layers, neither of which touches the
DAG:

1. **Portal graph** (`src/shared/nav/route.ts`): a Dijkstra (`route.ts:156`) over the **scene-graph portals** between places — doors,
   open/unlocked/locked gates, elevator stops. That is what makes a door or a closed gate change a route.
2. **Per-place walk** (`src/shared/nav/legs.ts`): each portal leg is walked with a **baked region path** (string-pulled,
   `findRegionPath` — 108 places have one in `web/game/regions.json`) or, when the place has no regions,
   an **occupancy grid + A\*** (`buildGrid` / `findLocalPath`, 0.25 m cells).

The DAG has a **route-shaped branch that is dead code**: `planPath` returns `planDagPath(dag, …)` when `opts.dag` is set
(`path.ts:44`), and `planDagPath` runs a hop-count Dijkstra over the DAG's `adjacency` (`macroPath`, `path.ts:99`) and
returns straight lines through **node bounds centers** (`path.ts:131-145`). **No caller in `src/`, `packages/` or
`tests/` passes `dag`** — every call site passes `view`/`cache`/`regions` only. The branch is unreachable, and as written
it would be unsafe (centres can be inside walls or on another floor; adjacency carries no door/elevator gating and no
local clearance).

The DAG's production job is **static-geometry queries**, not routing: ray casts for hitscan/fire, capsule sweeps for
grenades, LOS, cover-point evaluation, spawn clearance, and `nodeAt` point→node lookup.

## 1. The occupancy grid (measured)

`buildGrid(area, boxes, opts)` rasterises one place's floor AABBs/doors at **0.25 m** into a `Grid` (w×h, blocked
codes); `findLocalPath` runs 8-way A* with diagonal cost `cell·√2`. Measured on the floor-1 hall of arena-1:

| Metric | Value |
|---|---:|
| grid | 120 × 93 = **11,160 cells** (0.25 m) |
| free cells | 8,608 |
| build time | **52 ms** (first build; cached afterwards per place in `NavCache`) |
| A* between two free cells | **11.3 ms**, 3-point polyline |
| region overlays in `web/game/regions.json` | **108 places** (of 174) |

Grid consumers in the tree: `nav/legs.ts` (per-place walk when no region path), `nav/path.ts` (destination grid +
`freeCellNear`), `server/game.ts:664/671` (host wander local approach) and `:940` (`gridFor`), `packages/bot-client/src/brain.ts:2339`
(`gridFor` → follower collision), plus the bot drivers under `tests/` (`probe-hall-grid`, `door-stand`, `through-doors`).
`shared/bots/sense.ts` has an unrelated "grid" for pickups, not navigation.

## 2. The route pipeline (what actually happens)

```
planRoute(graph, from, to, gate)        portal graph: place sequence + enter/exit points   (~5 ms)
   → planLegs(graph, view, route, …)    per leg: region path OR buildGrid + findLocalPath   (grid 52 ms/place, amortised)
      → follower (wishTo)               collision slide on the grid / region corridors
         → planPath final approach      buildGrid(specForPlace(target)) + findLocalPath + freeCellNear
```

Host NPC wander: `game.ts:597-600` calls `planRoute` then `planLegs` with `nav.regions`. Bot `planPath` does the same
(`path.ts:44-60`), then the follower uses `gridFor`. Elevator legs are deliberately skipped in `planLegs`
(`if (step.portal.kind === "elevator") continue`) — the cab is a separate ride path.

## 3. The DAG (measured)

Loaded from `web/game/spatial-dag.json` (`world-loader.ts:99-122`): 182 hierarchy nodes — 8 buildings, 44 elevator stops,
62 rooms, 49 halls, 6 landings, 12 stairs, 1 outside — plus **618 symmetric adjacency edges** (avg 3.8/node; every edge
has its reverse, so the adjacency is an undirected place graph even though the file is called a DAG) and **1 merged static
chunk** with a `three-mesh-bvh` BVH. The hierarchy is a parent/child tree (`parentId`/`childIds`); the adjacency is the
place graph.

DAG query surface: `raycastFirst` (static BVH ray), `shapecast` (radius overlap), `closestPointToPoint`, `nodeAt`,
`hasLineOfSightDag`, `sweepDag`.

## 4. What the DAG is actually used for

| Consumer | Call | Purpose |
|---|---|---|
| `shared/hitscan.ts:317/351` | `raycastFirst` | laser/ray hit against static geometry |
| `shared/hitscan.ts:370` | `hasLineOfSightDag` | LOS checks (cover, spawn, senses) |
| `shared/grenade.ts:359` | `sweepDag` | grenade flight collision |
| `server/arena-host.ts:446` | `hasLineOfSightDag` | host-side LOS for cover/bot input |
| `server/arena-host.ts:379/394/435` | `dag`/`coverDag` | passes the DAG to bot sense/cover |
| `server/game.ts:1198` | `shapecast` | respawn/spawn point clearance |
| `server/game.ts:1158-1165` | `claimClearSpawn(..., dag)` | clear-pad check against static geometry |
| `shared/bots/cover.ts:115` | `nodeAt` | node bounds corners as cover candidates |
| `packages/bot-client/tests/dag-{cover,live}.ts` | several | DAG research drivers |

## 5. Why the DAG route branch is dead — and why it should stay that way

- **Evidence:** `path.ts:44` is the only reader of `opts.dag`; `rg` over every `planPath(` call (bot brain, commands,
  proto, drivers, tests) shows **none** passes `dag`. `planDagPath`/`macroPath` are module-local (`path.ts:99,131`).
- **It would be coarse:** the polyline is `[from, centre(node₁), …, centre(nodeₙ), to]`; `node.bounds.getCenter()` can be
  inside a wall, a stairwell, or another floor's volume, and nothing checks clearance.
- **It cannot gate:** `macroPath` treats `adjacency` as plain hops (cost 1); locked doors, cab stops and `unusable`
  portals have no representation. The portal graph exists precisely to encode those gates.
- **It has no local planner:** no grid, no region path, no funnel — just straight segments between centres.

If the DAG is ever wanted in routing, the honest role is a **macro heuristic** (which place sequence to ask `planRoute`
for, or a reachability pre-check), not a replacement for the portal route or the per-place walk.

## 6. Notes and risks

- `planDagPath` is dead code that looks live: it is reachable only through `opts.dag`, which no caller sets. Either remove it or tag it explicitly — today it is a trap for a future reader.
- 108 of 174 places have baked region overlays; the rest fall back to the 0.25 m grid, which costs ~50 ms per first
  build per place (amortised by `NavCache`).
- Scene load warns that **58 door locks disagree** with the scene-graph portals ("the doors file wins"); routes are built
  from the doors view, so the warnings do not change the route model but are worth a bake fix.
- Elevator legs are skipped by design; a route that requires a cab needs the separate ride path.

## 7. Confidence

`verified locally` — every line/call site above; the grid and DAG measurements (hall grid, A*, `planRoute` timing, DAG
counts) ran against this tree and `web/game/*.json`. `inferred` — that `planDagPath` has never been used in a shipped
run (the call-site scan proves no current caller; history could have used it). `documented externally` — none.
