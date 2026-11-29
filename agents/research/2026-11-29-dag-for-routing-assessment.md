# Should the DAG plan routes instead of the grid + portal graph?

| | |
|---|---|
| **Question** | Can the spatial DAG replace the current route planner (portal graph + per-place occupancy grid / region paths), and should it? |
| **Decision it informs** | Whether to invest in DAG-based routing (adjacency macro paths or BVH navmesh) or keep the grid/graph pipeline. |
| **Timebox** | 30 min (spent ~25). |
| **Builds on** | `2026-11-29-routing-grid-vs-dag.md` (what each system does today, with measurements). |

## Answer

**Can it?** Only as a coarse place sequence. The DAG's `adjacency` (182 nodes, 618 undirected edges) runs a hop-count
Dijkstra in **18.9 µs** from `outside` to the floor-1 hall — about 250× faster than `planRoute`'s 4.9 ms. But that
sequence is unusable as a route: the baked DAG has **zero door nodes** (invariant: static-only, "no door or pawn kind"),
**zero cross-floor edges**, no enter/exit points, no gate/key/cab state, and no local clearance. Its BVH is a triangle
index for ray/shape/closest-point queries, not a navmesh.

**Should it?** **No, not as a replacement.** The portal graph exists to encode exactly what the DAG omits — doors,
locks, keys, elevator stops, unusable portals — and the grid exists to answer "can a 0.5 m pawn get through here at
0.25 m resolution". The DAG is a *static geometry* index (LOS, hitscan, grenades, cover, clearance); routing through a
world whose passability changes per door and per cab is the graph's job. There is also a consistency cost: the DAG and
the scene graph already disagree about 58 door locks at load, and a second routing source of truth would drift further.

The one honest, small use: a **hop-distance heuristic** or reachability pre-check for `planRoute` — and even that is not
justified now, because route planning is 5 ms and not a measured bottleneck.

## 1. What "replace" would mean — three different claims

| Claim | Possible? | Verdict |
|---|---|---|
| Replace the **place sequence** (`planRoute`) with DAG adjacency | Technically yes (hop Dijkstra, µs) | **No**: no gates, no floors, no enter/exit points |
| Replace the **local walk** (grid A* / region paths) with DAG BVH | Requires building a navmesh from the merged static chunk | **No**: no walkable surface today; doors/props excluded from the DAG |
| Replace the **whole pipeline** | — | **No**: both gaps compound |

## 2. The gate gap (decisive)

| | Portal graph (production) | DAG adjacency |
|---|---:|---:|
| portals / edges | 321 (77 door, 180 elevator, 64 landing) | 618 undirected adjacency edges |
| door representation | 77 door portals, gate function per portal (open / closed-unlocked / locked-have-key / locked / unusable) | **0 door nodes** |
| locked state | from `doors.placements.json` (27 doors, 12 locked) + live door state | none |
| cab state | `CabState` (moving cab resolves to the shaft; stops resolve to `target`/`at`) | none (elevator stops are nodes, no cab state) |
| identity | place ids + portal ids | place ids only |

The DAG's own header states the reason: *"Static-only: a node has no door/pawn kind"* and *"chunks are immutable static
geometry; no door or pawn triangle"* (`src/shared/spatial-dag.ts:5,9-11`). A router built on it would have to add the
doors back — i.e. rebuild the portal graph — so the DAG cannot be the gate layer.

## 3. The floor gap

All 618 adjacency edges connect nodes with the **same `y`** (0 cross-floor edges measured). The 44 elevator-stop nodes
chain to each other and to halls, but floor transitions are not expressed as vertical edges; stairs nodes connect to
halls/landings at the same `y`. The portal graph, by contrast, carries `from`/`to`, `enter`/`exit` points, and the
elevator's `target`/shaft resolution. A DAG route would need new geometry semantics before it could move a pawn between
floors.

## 4. The local-clearance gap

| | Grid (production) | DAG BVH |
|---|---|---|
| data | 0.25 m occupancy raster from `navBoxes` (AABBs + live doors + cabs) | 1 merged static triangle chunk + `MeshBVH` |
| query | A* 8-way, 0.5 m pawn radius, blocked cells | `raycastFirst`, `shapecast`, `closestPointToPoint` |
| answers "can the pawn pass?" | yes | no walkable-surface notion |
| hall cost | 11,160 cells, **52 ms** build, **11.3 ms** A* | triangle queries only |

Turning the BVH into a router means generating a navmesh (walkable surface extraction), a funnel/string-pull, and a
dynamic-obstacle layer for doors/cabs/props — a project, not a refactor. The grid already does this at 0.25 m, and
region paths (108 places) already bypass it where baked.

## 5. What the DAG *can* contribute (small, optional)

- **Hop-distance heuristic for `planRoute`**: turn its Dijkstra into A* with `hops × min_edge_cost`. The heuristic is
  optimistic (adjacency ignores gates), so it stays admissible; measured `macroPath` is 18.9 µs. But `planRoute` is
  4.9 ms and route planning is not a measured bottleneck — no win to bank yet.
- **Reachability pre-check**: "is the goal place in the same connected component?" before a full route; same caveat.
- **Place-sequence sanity check** for diagnostics, not for movement.
- The DAG's real strengths stay where they are: LOS, hitscan, grenade sweeps, cover candidate corners, spawn clearance.

## 6. Consistency risk

Two routing graphs would be two sources of truth. The bake already warns that **58 door locks disagree** with the
scene-graph portals ("the doors file wins"), and the DAG has no door notion at all. Today the graph and the grid are
built from the same live view (`doors`, `cabs`, `navBoxes`); adding a DAG route would reintroduce the bake/live mismatch
the door logic exists to avoid.

## 7. Recommendation

1. **Keep the portal graph + region paths + occupancy grid.** They are the right layers: gates (graph), clearance (grid),
   baked corridors (regions).
2. **Remove or explicitly tag `planDagPath`** — it is reachable only through `opts.dag`, which no caller sets, and as
   written it returns straight lines through node bounds centres (unsafe).
3. **Only if route planning becomes hot**, add the DAG hop heuristic to `planRoute` (A*) or cache routes; do not build a
   DAG navmesh unless free-space navigation becomes a real requirement.
4. If a DAG router is ever wanted for real, the preconditions are: doors baked as nodes with live state, vertical edges
   with enter/exit points, and a navmesh or a clearance index. None of that exists today.

## 8. What would change the answer

- Doors/props baked into the DAG **with state** and enter/exit points (then a DAG route becomes plausible).
- A navmesh generator over the merged chunk plus dynamic-obstacle handling.
- Route latency becoming a measured bottleneck (then the 18.9 µs macro heuristic is worth wiring).
- A requirement for routing that ignores doors entirely (e.g., a fly-through camera) — then the DAG's macro path is
  already close.

## 9. Confidence

`verified locally` — node/edge counts, edge kinds, zero cross-floor edges, zero door nodes, portal kinds, the 18.9 µs
`macroPath` timing, the 52 ms/11.3 ms grid numbers (from the routing review). `inferred` — the A* heuristic's practical
benefit (not measured because `planRoute` is not hot) and the navmesh effort estimate. `documented externally` — none.
