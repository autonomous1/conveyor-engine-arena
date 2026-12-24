# Scene memory and the cache — perception memory vs a navmesh

| | |
|---|---|
| **Question** | Could the DAG range-finder's cache become a simplified navmesh? And how should "scene memory" work — remembering where the bot has been, and not re-processing a view when returning to it? |
| **Decision it informs** | The memory model for the range-finder prototype: what is cached (view-independent), what is forgotten/aged, whether a map-like artifact is built from the cache, and the per-bot vs shared knowledge policy. |
| **Timebox** | 55 min (spent ~45). |
| **Window** | 2026-12-24 12:26 → 13:20 America/New_York. |
| **Builds on** | `2026-12-24-incremental-dag-range-finder.md`, `2026-12-24-dag-range-finder-navigation.md`. |

## Answer

**Yes, the cache can become a simplified map — but it should become a belief map (observed free space / surfaces), not a
baked navmesh.** The two are built differently:

- A **navmesh** is an *offline, complete, agent-radius-eroded* polygon graph over all static geometry; it is the ground
  truth of where an agent of radius r can stand.
- The **cache** is an *online, partial, view-dependent-collected* set of observed surfaces; projected into 2.5D it gives
  an **occupancy / ESDF / visibility graph of what the bot has seen**. That is navmesh-like in purpose (connectivity,
  free space), not in construction: it is partial, per-agent (if fairness matters), and must be updated for dynamic
  objects. Turning it into a true navmesh would reintroduce the navmesh pipeline (erosion, polygonisation, bake) and a
  partial/online version of it would be worse than either pure approach.

**The right relationship is complementary, not competing:** the **static DAG is the complete prior map** (places, floors,
exact surfaces) and the **cache is the perception memory** built on top of it. If the operator wants perception-limited
bots, the cache becomes their **belief map** — a simplified, incomplete map that grows with exploration, exactly what a
SLAM map is to a robot. If not, keep the cache as a sensor memory and the DAG as the map.

**Scene memory is the key idea:** memory must be **view-independent**. Store the world, not the last image. Turning the
head (or the bot) does not delete anything; returning to a direction re-projects the remembered surfaces and casts only a
few verification rays for **stale/dynamic** things. That is precisely how humans avoid re-processing a room when they look
back — the scene is remembered in world coordinates, with gist/landmarks and a quick re-check.

## 1. What a "simplified navmesh" from the cache would look like

| Stage | Representation | Built from | Properties |
|---|---|---|---|
| raw sensor | fan of hits | `raycastFirst` DAG + dynamic boxes | per-tick, view-dependent |
| **surface memory** | world-space points/normals, sparse | projected hits; keyed by place/cell | view-independent, static, permanent |
| **belief map** | 2.5D occupancy / ESDF at 0.1–0.25 m; or observed-free cells | surface memory + known prior; add agent radius | partial, fair, updatable; **not** a polygon navmesh |
| **observed visibility graph** | nodes at observed corners/apertures; edges raycast-validated | belief map + DAG | sparse; good for local routes; partial |
| **navmesh (baked)** | convex polygons, erased by radius, links | full static mesh (DAG), offline | complete, exact; separate artifact |

So the cache's natural map-like form is **occupancy/ESDF or a visibility graph of observed space** — the "simplified
navmesh" the question imagines. It is a *belief map*: if bots share it (or it is pre-baked), it becomes the full map; if
per-bot, it is the honest perception model. The static DAG is already the complete map, so the belief map is useful only
for **fairness/partial knowledge or dynamic changes**, not for static navigation correctness.

## 2. Scene memory: the four layers

| Layer | Contents | Lifetime | View-independent? |
|---|---|---|---|
| **Working sensor** | current fan, gaps, nearest obstacles, goal bearing | per tick / few ticks | no (per view) |
| **Spatial memory** | static surfaces (points/normals), free-space cells/ESDF, place topology (DAG/scene graph), known doors/portals | session (static); keyed by place/cell | **yes** — world-space; survives heading changes |
| **Object memory** | doors state, pickups, props, pawns: last seen position, time, confidence; "last known position" | TTL; refresh on scan | yes, with **age/TTL** |
| **Episodic memory** | visited places, routes taken, door/key outcomes, contacts, deaths, mission progress | per-bot; decays or persists | yes, semantically |
| **Semantic memory** | brains/doctrine/policy, map rules, place semantics (office, hall, exit) | static/session | yes (not a cache) |

- **Returning to a view**: the current fan re-projects the spatial memory; the sensor casts only rays into bins that are
  **unobserved** or **stale** (dynamic objects) — no re-processing of the whole scene.
- **Looking away**: spatial memory does not change; the working sensor is replaced; object memory ages.
- **Forgetting**: static surfaces never expire while the world is static; dynamic objects expire (TTL) and must be
  **re-verified**; episodic memory can decay (e.g., "I was here 30 s ago, door was locked").
- **Belief**: the planner reads memory + the current working sensor; a stale object is a probabilistic handle, not a fact.

## 3. Why this is the human (driving) model

- **View dependence vs memory**: the retina sees a view; the scene is represented in world coordinates (scene memory,
  boundary extension, gist). Returning to a familiar view costs a fraction of the first look.
- **Attention/saccades**: humans scan continuously in the direction of travel, sample mirrors/periphery, and make extra
  saccades for a lane change or turn — the attention schedule in the prior report.
- **Episodic memory**: where I have been, which door was locked, where the key was — the "scene memory" the operator
  names.
- **Forgetting/change detection**: humans do not trust memory blindly; a quick re-fixation confirms dynamic changes.
  For a bot, static geometry is trusted (the DAG is exact); dynamic clients (doors, pawns) are the re-verified part.

The key design consequence is the same as in the prior report: **cache world-space state, not view images**; the view is a
temporary index into the memory.

## 4. How it maps to the DAG + place graph

- **Topological memory** = the DAG/scene-graph hierarchy (182 nodes, 174 places, 321 portals): rooms/floors/buildings,
  adjacency, portal `at`/width; this is the long-term place memory (Kimera-style DSG).
- **Metric memory** = the surface cache per place/door: exact DAG hits; known walls, apertures, and (optionally) a
  per-place 2.5D occupancy/ESDF.
- **Object memory** = doors/props/pawns with TTL; the scene graph's doors/cabs are already semantic objects; the cache
  adds last-seen time and confidence.
- **Episodic memory** = visited places, door outcomes, key/door facts, contacts; per bot; useful for patrol/search and
  for the squad coordinator later.
- **Semantic memory** = `brains/` policy/doctrine, role definitions, place semantics.

This is the **metric-semantic scene graph** idea in practice: metric mesh/surfaces + places + objects + memory, with the
DAG/DSG as the prior and the range-finder cache as the incremental metric layer.

## 5. Practical rules for the prototype

1. **Store surfaces in world space** keyed by place/cell; never store the last scan image as the memory.
2. **Spatial memory is permanent** while the world is static (session); **object memory has TTL** and is re-verified.
3. **Re-project on view change**; cast only unobserved/stale bins; saccade for new subgoals/turns/events; ray budget
   8–12/tick (measured 22 µs/ray).
4. **Optional belief map**: rasterise observed free space at 0.2–0.25 m with agent radius for local path planning; it is
   partial by construction; do not call it a navmesh. Compare it with the current grid in the gym (it should be cheap and
   safer because it is built from exact surfaces, not AABBs).
5. **Fairness**: per-bot belief memory (honest sensor), or shared/pre-baked (omniscient). Default per-bot; measure both.
6. **Invalidation**: door/cab state change → invalidate the door's local memory; dynamic objects never cached across
   state changes; a room change keeps the place memory (view-independent).
7. **Query**: the planner sees `workingSensor + spatialMemory + objectMemory(age) + episodic` — not the raw view.

## 6. The navmesh question, settled

- **Can the cache become a simplified navmesh?** Yes — it becomes a **partial belief map** (occupancy/ESDF/visibility
  graph) that is navmesh-like in purpose. It is not a polygon navmesh with agent-radius erosion and connectivity unless
  you add that pipeline (and then it is an online navmesh, with partial-knowledge and dynamic-update costs).
- **Should it?** Only if the design requires **perception-limited bots / fairness** or **dynamic world changes**. For
  static navigation, the **DAG already is the complete map**; the cache should stay a sensor memory, and a full navmesh
  (if ever wanted) should be **baked from the DAG**, not inferred from the cache.
- **The two-layer answer**: DAG = prior map (static, complete, exact); range-finder cache = perceived map (partial,
  dynamic, view-independent memory); the place graph = topological memory. That combination is what "scene memory" means
  here.

## 7. Literature

- **Scene memory / visual cognition**: Intraub & Richardson (1989), *Wide-angle memories of close-up scenes* (boundary
  extension); Simons & Levin (1998), *Failure to detect changes to people during a real-world interaction* (change
  blindness); Oliva & Torralba (2006), *Building the gist of a scene*.
- **Memory systems**: Tulving (1972), episodic vs semantic memory; Baddeley & Hitch (1974), working memory; Tolman
  (1948) cognitive maps; O'Keefe & Nadel (1978), place cells.
- **SLAM / robot maps**: occupancy grids, ESDF (Voxblox, <https://github.com/ethz-asl/voxblox>), metric/topological/
  semantic maps; Kimera 3D dynamic scene graphs (<https://arxiv.org/abs/2101.06894>) — places/objects + metric mesh +
  hierarchical path planning.
- **Game AI memory**: blackboards, perception memory, "last known position"; the DAG + cache is the same pattern with
  exact geometry.
- **Attention**: Land & Lee (1994) driving look-ahead; next-best-view review
  (<https://www.sciencedirect.com/science/article/pii/S2667393225000171>).

`verified locally` — the DAG/place/scene data (182 nodes, 174 places, 321 portals), the ray cost (22 µs), the door/pawn
geometry, the prior sensor design. `documented externally` — memory systems and scene-memory literature, SLAM/DSG,
occupancy/ESDF. `inferred` — the belief-map design, TTL policy, and per-bot vs shared trade-off.
