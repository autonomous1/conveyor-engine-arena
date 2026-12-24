# Navmesh, Recast/Detour, the funnel, and off-mesh door links — explained for this arena

| | |
|---|---|
| **Question** | What is a navmesh, what do Recast/Detour and funnel string-pulling do, how do off-mesh links handle doors, and what does "exact agent radius" mean? |
| **Purpose** | Explain the production-standard navigation representation so the DAG-range-finder vs navmesh decision is informed. |
| **Read** | Recast/Detour README and docs, funnel algorithm, prior navigation reports (`2026-12-24-dag-range-finder-navigation.md`). |

## The short version

A **navmesh** is a polygonal map of *walkable* floor, with each polygon connected to its neighbours. It is not a grid: it
is a mesh whose edges have already been **shrunk by the agent's radius**, so any point inside a polygon is guaranteed to
be clear of walls for that agent. Pathfinding is **A\* over the polygons**, and the resulting portal corridor is
**string-pulled by the funnel algorithm** into a short straight-line path. **Recast** is the offline generator (triangle
mesh → voxels → walkable regions → navmesh polygons); **Detour** is the runtime (A\*, funnel, queries, crowd/local
avoidance, dynamic obstacles). **Off-mesh links** connect polygons that are not physically adjacent — jumps, ladders,
elevators, and **doors**: the link carries the door id and is enabled only when the door is open.

## 1. What the navmesh is (and why it is not a grid)

- The world is baked once into **convex polygons** covering all walkable area; each polygon is a node in a graph; shared
  edges are the portals between them.
- The walkable area is **eroded by the agent radius** (and filtered by height, slope and step height). For a 0.45 m radius
  pawn, a 1.073 m doorway leaves a valid **0.17 m** corridor; a door narrower than 0.9 m would simply not be baked as
  walkable. There is no 0.25 m raster quantisation at runtime — the polygon edge is the clearance boundary.
- Path queries: A\* over polygons (edge cost ≈ distance), then the funnel produces a polyline through the portal
  sequence; a local steering layer follows it and handles moving neighbours.
- Dynamic objects (doors, props, pawns) are not part of the static navmesh: doors become gated links, pawns are local
  avoidance (DetourCrowd / ORCA), and small dynamic obstacles can be handled by the tile cache.

## 2. Recast — the bake (offline)

The official pipeline (<https://recastnav.com/>; <https://github.com/recastnavigation/recastnavigation>):

1. **Rasterise** the input triangle meshes into voxels (a bake-time step, not a runtime grid).
2. **Filter** voxels where an agent could not move (wall height, slope, step height, agent height).
3. **Regions**: group the remaining walkable voxels into connected regions.
4. **Polygons**: trace contours and re-triangulate the regions into the navmesh polygons.

Recast is parameterised by **agent radius, agent height, max slope, step height, cell size and cell height**; one mesh
per agent type (the arena has one pawn type: radius 0.45, height 1.8). It can produce a single navmesh or a tiled one
(tiles enable re-baking, hierarchical queries and streaming; a 7,080-triangle static arena does not need tiles unless
doors/dynamic changes are baked into tiles). It is the industry standard — Unity, Unreal, Godot, O3DE and many AAA
engines use Recast-derived navigation.

## 3. Detour — the runtime

- **A\*** over the polygon graph, returning a corridor of polygons.
- **Funnel / string pulling** (Mikko Mononen's "Simple Stupid Funnel Algorithm",
  <https://digestingduck.blogspot.com/2010/03/simple-stupid-funnel-algorithm.html>): given the corridor's left/right
  portal edges, it finds the straight-line path that stays inside the corridor, turning only at the necessary corners.
  The result is the waypoint list; steering/locomotion is a separate layer.
- **Off-mesh links**: explicit edges between two polygons, with points and traversal cost, for connections the surface
  does not make (jumps, ladders, elevators, doors). Detour carries them as off-mesh connections the A\* can traverse.
- **DetourCrowd**: agent motion, local avoidance and crowd simulation (ORCA-style) — the layer that fixes bot-bot
  collisions.
- **DetourTileCache**: small dynamic obstacles and tile re-baking.

## 4. "Exact agent radius"

Recast's walkable-region filter and erosion are computed for a declared **agent radius**: every polygon is guaranteed to
hold a disc of that radius. That is the exactness the AABB/grid lacks:

| | AABB + occupancy grid | Navmesh (baked for radius r) |
|---|---|---|
| clearance test | cell centre vs box; raster resolution | polygon edge is the eroded walkable boundary |
| 1.073 m door, 0.45 m radius | 0.17 m strip; 0.25 m raster often blocks it / 0.1 m gives 1–2 cells | valid 0.17 m corridor (or absent if < 2r) |
| walls | conservative/approximate AABBs | true triangles at bake time |
| path output | cell path, then follower probes | funnel polyline through portal edges |
| radius changes | bake another grid/resolution | bake another navmesh (one per agent type) |
| dynamic doors | state overlay on grid/boxes | gated off-mesh link |

The radius is "exact" at the **bake geometry** level; the controller still has to track the path. A 0.17 m corridor
remains tight for any controller, so the portal token, corridor controller and speed cap are still needed — the navmesh
removes the raster/routing approximation, not the tracking problem.

## 5. Off-mesh links for doors

The static mesh has a wall opening; the door leaf is dynamic. The navmesh therefore has a corridor through the opening,
and the **door is an off-mesh link** between the near-side polygon and the far-side polygon:

```
near polygon ──[ off-mesh link: doorId, at, width, gate ]── far polygon
```

- **Closed / locked**: link disabled (or cost = ∞; locked needs a key) → A\* routes around the door; no phantom passage.
- **Open**: link enabled; the crossing is a straight corridor on the aperture centreline, and the portal queue/token
  (prior report) grants one bot at a time. The link is the door's semantic connection; the token is the capacity-1
  order.
- **Alternative bake**: include the door leaf as static geometry and use dynamic obstacles/tiles; that re-bakes on every
  door state, so the off-mesh-link + gate is simpler and more deterministic.
- **Lifts/elevators**: off-mesh links with cab state (link active when the cab is at the floor); **stairs** are not
  links — Recast bakes them as walkable slopes/steps.
- The arena already has 77 door portals with `width`, `at`, `locked`, `key`; those map naturally onto door links (and the
  portal queue's door ids).

## 6. How it maps to this tree

| Arena piece | Navmesh mapping |
|---|---|
| DAG static mesh: **7,080 triangles**, 1 chunk, 182 hierarchy nodes | the bake input (triangles only; doors, props, pawns excluded) |
| pawn: **radius 0.45, height 1.8** (0.9 m diameter) | bake parameters (one agent type); 1.073 m doors become valid corridors |
| 174 places / 321 portals, 77 doors (width/at/locked/key) | places ↔ navmesh regions; portals ↔ polygon links; doors ↔ gated off-mesh links |
| scene-graph portal route + gate | global route can stay on the place/portal graph; the navmesh supplies local corridors and exact clearance |
| `nodeAt`, DAG LOS/hitscan | keep the DAG for LOS/cover/hitscan and for a range sensor; navmesh for walkable routing |
| dynamic props, pawns | ORCA / DetourCrowd local avoidance; tile cache only if dynamic geometry must block routes |
| floors, stairs, elevator cabs | multi-level navmesh per floor/building, or one mesh with stair slopes; lifts as off-mesh links with cab state |
| bake pipeline | a new offline script (`bake:nav`) from `spatial-dag.json` (or the source scene) → `web/game/navmesh.json` (polygons, links, door links, place ids); runtime A\* + funnel in TS |

**Implementation route in this repo (TS/Node):** Recast is C++, so the bake is either (a) a Recast WASM build or (b) a
small TS bake implementing the same steps for this geometry (voxelise at ~0.1 m, compute walkable spans with radius/
height/slope/step, regions, contours, convex polygons); the **runtime** is small and worth writing directly in TS:
polygon A\*, funnel, link gating, plus ORCA/crowd. The bake is offline; the runtime query is microseconds.

## 7. What the navmesh does and does not solve

**Solves**: walkable-area correctness, agent radius at bake time, tight doorways that the grid raster loses, straight
paths through portals (funnel), gated doors/lifts (off-mesh links), no per-place grid rebuilds, no AABB approximations,
hierarchical route via the place graph.

**Does not solve**: bot-bot collisions (ORCA/crowd), the tight-corridor tracking problem (funnel + token + controller),
semantic gating beyond doors/lifts (the scene graph still owns keys/teams/cab state), dynamic props unless tile cache,
and it is not "vision" — it is exact geometry; fairness/omniscience is a separate decision.

## 8. What a spike would do

1. Bake a navmesh from `spatial-dag.json` with radius 0.45, height 1.8, slope/step sensible for the stairs; emit
   polygons, adjacency, and door off-mesh links for the 77 door portals; validate that each 1.073 m door yields a
   traversable link and that all places connect.
2. Runtime: A\* over polygons, funnel to a polyline, door-link gating; follow with ORCA (or the current follower for the
   first comparison).
3. Run the nav gym (hall/corridor/1.073 m door/8–16 bots) against the DAG range-finder prototype and the current grid;
   compare collisions, retries, time-to-goal, door throughput.

## Sources

- Recast Navigation (README, pipeline, modules, industry standard): <https://github.com/recastnavigation/recastnavigation> and
  <https://recastnav.com/>
- Simple Stupid Funnel Algorithm: <https://digestingduck.blogspot.com/2010/03/simple-stupid-funnel-algorithm.html>
- ORCA/RVO2 (local avoidance/crowd): <https://gamma.cs.unc.edu/ORCA/>
- Prior report: `agents/research/2026-12-24-dag-range-finder-navigation.md`

`documented externally` — Recast pipeline and module roles, funnel, ORCA; `verified locally` — DAG triangle count, pawn
radius, 77 door portals; `inferred` — the arena mapping (bake/link/route split) and the TS bake/runtime effort.
