# Navigation without the AABB/grid — a DAG range-finder and the alternatives

| | |
|---|---|
| **Question** | The host AABB/occupancy-grid scheme keeps producing bot navigation failures (retries, loops, wall/bot collisions) and blocks tactics work. Is the grid/AABB collision model suitable? What other "machine vision" methods exist, and can the reliable DAG hitscan become a hierarchical laser range finder for pathways? |
| **Decision it informs** | Whether to drop the grid/AABB as the primary navigation representation, and which sensor + local planner (DAG raycast, navmesh, ESDF, visibility graph) to prototype first. |
| **Timebox** | 70 min (spent ~60). |
| **Window** | 2026-12-24 11:32 → 12:45 America/New_York. |
| **Read** | `src/shared/spatial-dag.ts`, `src/shared/nav/{route,legs,grid,path,follow}.ts`, `src/shared/hitscan.ts`, `packages/bot-client/proto/brain.ts`, `web/game/scene-graph.json` / `spatial-dag.json`, prior reports (routing, portal queue, brain refactor). |

## Answer

**The AABB/occupancy grid is a coarse approximation and is the wrong primary representation for this geometry.** The
static world is already in the DAG as an exact triangle mesh (7,080 triangles, one chunk, one `three-mesh-bvh` per chunk);
the AABBs are a second, conservative abstraction of the same world, and the grid rasterises them at 0.25 m (0.1 m on door
routes). A 1.073 m doorway with a 0.9 m pawn leaves a **0.17 m** strip — the raster either blocks it or grants a
one-cell-wide path that the follower cannot track. Every failure is downstream of that mismatch: A* finds nothing, the
brain falls back to another stand, a different target, a reroute, a yield; the host's collision is the authority and the
bot retries.

**The DAG is the right ground truth for local sensing.** `raycastFirst` costs **~22 µs**, `shapecast` ~51 µs,
`closestPointToPoint` ~60 µs on the current 7,080-triangle chunk (measured). A 32-ray, 10 Hz forward fan is ~0.7 ms per
scan (~7 ms/s per bot); that is affordable for **a laser range finder built on the DAG**. The hierarchical DAG gives the
scan its context: `nodeAt` says which room/hall/floor the bot is in; node bounds and adjacency say which exits exist;
ray scans find the actual free sectors (doorways, corridors) and the walls; the portal graph/queue still owns gating and
capacity-1 order.

**What to build first:** a **DAG range sensor + a cheap reactive local planner** — a 2D fan of rays at floor/chest height
(plus capsule checks for tight gaps), a VFH+/follow-the-gap sector chooser toward the current subgoal, ORCA for
bot-bot separation, and the existing portal token for doors. Global routing stays on the place/portal graph. If that
passes the navigation gym, keep it; if not, **bake a navmesh from the same DAG mesh** (Recast/Detour-style, funnel
string-pulling) — the robust production answer — or an ESDF, rather than growing the AABB grid.

`grid + AABB` remains useful only as a **coarse index/fallback** (a quick reject or a hidden-behind-wall test), not as the
planner's collision model.

## 1. Why the AABB/grid scheme fails here

| Cause | Evidence |
|---|---|
| Two coarse abstractions of one world | 1,634 AABBs + a 0.25 grid alongside 7,080 exact triangles; the AABB is conservative in one direction and blind in another (diagonals, ramps, stairs, door frames) |
| Resolution vs clearance | 1.073 m door, 0.9 m pawn → 0.17 m strip; grid cells 0.25 m (0.1 m door routes); the raster cannot represent the opening reliably |
| Dynamic geometry | doors and lifts are excluded from the DAG and added as AABBs/state; a door that opens/closes invalidates the grid and the plan |
| Fallback-driven planning | `chooseStand` (396 lines), `beginDoor` (381), reroute-to-alternate-target, yield/hold — each failure tries another path instead of reporting a typed failure |
| No exact clearance | `buildGrid` tests cell centres against boxes, not the pawn capsule against triangles; the follower then "avoids" what the planner could not see |
| Bot-bot | grid has no notion of a moving neighbor; the follower probes/yields; the host resolves contact and the bot retries |

The DAG's hitscan is reliable because it tests the real triangle mesh, not an abstraction of it. The same argument applies
to movement.

## 2. The DAG as a range finder — measured and viable

| Query | Cost (current chunk) | Use |
|---|---:|---|
| `raycastFirst` | **22.1 µs** | lidar fan, visibility checks, gap detection |
| `shapecast` | **51.4 µs** | capsule clearance at a candidate point / sweep |
| `closestPointToPoint` | **59.8 µs** | distance-to-wall, local ESDF sampling |
| geometry | **7,080 triangles**, 1 chunk, 182 hierarchy nodes | static-only; doors/pawns are dynamic and must be added to the sensor |

Budget: 32 rays × 10 Hz = **7 ms/s per bot**; 64 rays × 20 Hz = **28 ms/s per bot** (16 bots ≈ 0.45 core). Feasible for a
sensor, but **not** for a DWA that runs dozens of shapecast rollouts per tick (100 shapecasts = 5 ms per tick = 100 ms/s
per bot). That is the design constraint: the cheap loop is a **ray fan + vector math**; shapecast is for validating a
choice once, not for every candidate every tick.

## 3. Machine-vision options

| Method | How it senses/plans | Strengths | Costs / limits | Fit here |
|---|---|---|---|---|
| **DAG range finder** (this proposal) | 2D ray fan at pawn height against the static BVH + dynamic boxes; free intervals → gap steering; ORCA for peers; portal token for doors | exact mesh, no new bake, tight doorways in principle, cheap per scan, deterministic, uses the reliable DAG | reactive/local minima; needs good global route; multi-height (stairs/ramps) needs 2 pans; dynamic doors/props must be added | **best first prototype** |
| **VFH+ / follow-the-gap** | polar histogram of the fan; choose the free gap nearest the goal; steer to its centre | very cheap, proven in cluttered indoor spaces, naturally handles "narrow gap" | can oscillate; needs hysteresis; no guarantee of global reachability | **local planner for the DAG fan** |
| **DWA** (Fox et al.) | sample velocity pairs, roll out, score with obstacles/clearance/goal | handles dynamics, smooth; standard ROS base | needs many collision checks; with shapecast too expensive per tick unless the obstacle query is cheap (navmesh/ESDF) | second choice, or with ESDF/navmesh |
| **Navmesh** (Recast/Detour, <https://github.com/recastnavigation/recastnavigation>) + funnel (<https://digestingduck.blogspot.com/2010/03/simple-stupid-funnel-algorithm.html>) | bake walkable convex polygons from the mesh; A* on polygons + string-pull; off-mesh links for doors; ORCA local | robust production standard; exact agent radius by shrinking the mesh; hierarchical with place graph; handles tight doors correctly | needs a bake pipeline; dynamic doors/lifts as off-mesh links/gates; mesh must be walkable-extracted (floors, stairs) | **production target if the prototype is not enough** |
| **ESDF / TSDF** (Voxblox, <https://github.com/ethz-asl/voxblox>) | continuous distance field; gradient for steering/cost; build from the DAG/scan | continuous clearance, good for tight spaces and DWA; no raster aliasing | memory/time; 3D/floors/stairs; needs updates for doors; still a grid underneath | good local cost field after a navmesh or for DWA |
| **Visibility graph / roadmap** | nodes at portal corners/waypoints/place samples; edges validated by DAG raycasts; A* + funnel | exact, sparse, near-optimal in polygonal interiors; aligns with portals | dynamic edges need gating; sample density; still needs local steering | viable global/local graph; overlaps the place graph |
| **HPA*/hierarchical A*** | route over the DAG hierarchy, then local | fast long routes | needs a good local layer | the place/portal graph already is this |
| **Rendering vision** (depth/segmentation from three.js) | capture pixels/depth, segment, infer free space | "true" camera vision | slow, noisy, needs a renderer (bots are Node), hard to make deterministic; the DAG raycast is already exact | not for a 20 Hz server bot |
| **Learning (RL/VLM)** | policy from training/vision | style/adaptation | non-deterministic, needs training/validation, safety and latency; no data here | research only, not the fix |

## 4. The hierarchical DAG range finder — design

1. **Global**: keep the scene-graph portal route (`planRoute`/`legs` as the gate-aware place sequence) and the portal
   token/queue for capacity-1 doors. The DAG hierarchy supplies the floor/room context (`nodeAt`, node bounds,
   adjacency) and the exact mesh for sensing.
2. **Sensor** (`DagRangeSensor`): a horizontal fan (e.g., 32 rays over the forward 200–270°) at floor/chest height,
   range 6–10 m; optionally a second height for stairs/ramps. Compose static hits from `raycastFirst` with dynamic hits
   (doors, props, pawns as circles/AABBs). Output: free intervals around the bot, the nearest obstacle in each direction,
   and the goal bearing.
3. **Local planner**: follow-the-gap/VFH+ over the free intervals, preferring the gap whose centre is closest to the
   subgoal bearing; hysteresis (remember the chosen gap), speed cap in narrow gaps, stop if no gap; ORCA for bot-bot
   separation; the portal token for doors (the gap is the aperture; the token says when to enter).
4. **Commitment**: scan at 10–20 Hz, choose a gap, commit for a short window (no per-tick flip), re-scan; report typed
   failures (no-gap, blocked, token-wait) to the planner.
5. **Doorways**: the fan sees the opening (1.07 m with 0.9 m pawn is a real gap at the sensor's resolution); the portal
   token serializes entry; the crossing is a straight corridor along the aperture centreline (previous report).
6. **Hierarchy scan**: at a room/hall node, cast rays through the known portal directions and toward the goal; use the
   node adjacency to enumerate candidate exits; choose the free one; when a ray passes a portal, the next node becomes
   the context. This is the "pathway scan through the hierarchical DAG".

## 5. Nav gym and gates (what proves it)

Scenarios: 2/4/8/16 bots in a hall, a corridor, a doorway (1.073 m), a stair/ramp, an elevator; 20 s each; fixed seeds.
Metrics: collisions per 100 m (bot-bot and bot-wall), retries, stuck > 5 s, time-to-goal vs ideal, scan cost, local-minima
count, door throughput, determinism. Gate before tactics: **0 collisions/100 m, 0 stuck, no local minima in the gym,
≥ 0.5 bot/s through the door** — the same movement-first gate as the brain refactor.

## 6. Recommendation

1. **Stop growing the AABB/grid as the planner's collision model.** Keep it only as a coarse index/fallback.
2. **Build the DAG range-finder prototype** (fan + follow-the-gap/VFH+ + ORCA + portal token), with the place/portal
   graph for global routing. This is the smallest change that removes the grid from the critical path and uses the
   reliable DAG.
3. **If the prototype misses the gate**, bake a **navmesh from the DAG mesh** (Recast/Detour + funnel + off-mesh door
   links); use the same gym and portal token. ESDF is the alternative if DWA-style local control is wanted.
4. **Never** fall back to per-step alternate stands/reroutes as the error handler; typed failures go to the planner, one
   retry, committed crossing.
5. Treat the DAG raycast as a privileged sensor: it is god's-eye and instant; if visual fairness matters, limit the FOV
   and range and ignore unseen geometry, but keep it as the collision/clearance ground truth.

## 7. Risks / open questions

1. **Cost at 16 bots**: 32 rays at 20 Hz ≈ 0.8 core total; budget the scan and maybe share a coarse scan among bots.
2. **Multi-height**: stairs/ramps need a 2-level fan or a 3D query; the DAG has floors (`y`) and stairs nodes.
3. **Dynamic geometry**: doors, lifts, props, pawns must be in the sensor; the DAG is static-only by invariant.
4. **Local minima**: gap-following is reactive; the global route and portal queue must supply good subgoals and
   hysteresis.
5. **Navmesh bake** cost and walkable-surface extraction from 7,080 triangles; doors as off-mesh links; lifts/stairs.
6. **Determinism**: fixed scan cadence, id tie-breaks, no wall-clock in steering; host collision remains authoritative.
7. **Fairness**: the DAG raycast sees through darkness/smoke; if that matters, cap the sensor or add occlusion.

## 8. Sources

- Recast/Detour navmesh toolset: <https://github.com/recastnavigation/recastnavigation>
- Simple Stupid Funnel (string pulling on portal corridors):
  <https://digestingduck.blogspot.com/2010/03/simple-stupid-funnel-algorithm.html>
- ORCA / RVO2 reciprocal collision avoidance: <https://gamma.cs.unc.edu/ORCA/>
- Voxblox (TSDF/ESDF): <https://github.com/ethz-asl/voxblox>
- Helbing, *Traffic and Related Self-Driven Many-Particle Systems* — pedestrian flow and the faster-is-slower effect:
  <https://ar5iv.labs.arxiv.org/html/cond-mat/0012229v1>
- Kimera / 3D dynamic scene graphs (hierarchical places + semantic path planning):
  <https://arxiv.org/abs/2101.06894>
- VFH+/follow-the-gap/DWA are the standard local planners (Borenstein & Koren 1991; Sezer & Gokasan 2012; Fox et al.
  1997); the gap-follower is the cheapest match to the DAG fan.

`verified locally` — DAG triangle/chunk/node counts, raycast/shapecast/closest-point timings, the 1,073 m door/0.9 m
pawn, the AABB/grid use and the 396/381-line stand/door code. `documented externally` — Recast/Detour, funnel, ORCA,
Voxblox, Helbing, Kimera; VFH/DWA/follow-the-gap as named standard methods. `inferred` — the gym costs and the
prototype-vs-navmesh threshold.
