# Portal-edge failures — diagnosis and what Kimera offers

| | |
|---|---|
| **Question** | Bots hit the outer edge of a portal, loop in planning or fall back to point-to-point. Is the bug in the DAG / scene graph / grid models, or are the models wrong for the job? Would Kimera (MIT SPARK) offer anything? |
| **Decision it informs** | Whether to replace the routing models, or fix the local execution layer (clearance + door threading), and whether a robotics scene-graph stack is relevant. |
| **Timebox** | 70 min (spent ~65). |
| **Window** | 2026-12-04 12:50 → 14:00 America/New_York. |
| **Builds on** | `2026-11-29-routing-grid-vs-dag.md`, `2026-11-29-dag-for-routing-assessment.md`. |

## Answer

**The models are the right kind; the local execution layer is under-resolved, and the door state path has a bad
fallback.** The doorway in the sample hall is **1.073 m** wide; the pawn is **0.9 m** across (radius 0.45), so the free
strip is **0.173 m wide — ±8.65 cm from the centreline**. The route model handles that: door routes build a **0.1 m**
grid, and `doorPassage` grants a point-strip of exactly `(width − 2·radius)/2 = 0.0865 m`. The synthetic follower test
(`follower_crosses_a_0_25_door_with_a_passage`, gap 1.073, radius 0.45) passes **when the path is a straight line
through the door**. Live, the path arrives from a region/grid leg at an angle, the follower's pure-pursuit lookahead is
**1.2 m**, its waypoint tolerance is **0.5 m**, its side probe is **0.6 m** and its probe step is **0.25 m** — all far
larger than the 17 cm corridor it must thread. Any lateral error >8.65 cm at the wall plane turns the sampled point into
a blocked cell; `fitWish` then tries waypoint/slide/mirror/back, and if all fail it keeps the straight wish, the host
collision catches the jamb, and after 40 stuck ticks the brain replans. Repeat → the "planning loop"; a failed plan →
the point-to-point / door-open fallback.

**Kimera offers the right vocabulary, not a drop-in.** Its DSG is a layered graph of places/objects/walls with
inclusion/adjacency edges and "actionable information for planning"; the IJRR paper explicitly demonstrates **real-time
hierarchical semantic path-planning** on the DSG. The transplantable ideas are (a) a **continuous clearance field**
(ESDF/TSDF) instead of a binary raster, and (b) **traversability edges with clearance** (the aperture as a first-class
edge with width/height, not just a line). The arena already has the graph equivalents (scene-graph portals + the DAG);
what it lacks is the continuous clearance and a **door-threading controller**. Kimera is C++/ROS + VIO + mesh, so it is
not a dependency — the fix is local and small.

## 1. Measured geometry (arena-1, hall door `door-1-1-9-22-0`)

| Quantity | Value |
|---|---:|
| portal width (door leaf) | **1.073 m** |
| wall gap between the two wall boxes | **1.070 m** (x −35.44…−34.37) |
| pawn diameter / radius | **0.90 / 0.45 m** |
| free strip (`width − 2·radius`) | **0.173 m** (±**8.65 cm**) |
| door-route grid cell (`APPROACH_GRID_CELL`) | **0.1 m** |
| free width in the 0.1 m grid at the wall plane | **≈0.20 m** (2 cells) |
| free width in the 0.25 m grid | **≈0.24 m** (1 cell) |
| portal `at` line vs wall-gap centre | **aligned** (x −34.905 both) |
| live door vs portal position (all 77 door portals) | **matched ≤ 2 m**; widths match |

The geometry is **consistent** — the portal line is centred on the wall gap, and every door portal matches its live
door. This is not a stale-bake geometry bug. The corridor is simply at the pawn's limit: 8.65 cm per side.

## 2. The follower's tolerances vs the corridor

`src/shared/nav/follow.ts`: `WAYPOINT_XZ 0.5`, `LOOKAHEAD 1.2`, `SIDE_PROBE 0.6`, `PROBE 0.5`, `PROBE_STEP 0.25`,
`AVOID_CAP 0.6`, `STUCK_TICKS 40`. `doorPassage` is built from the **portal width** (`strip = width − 2·radius`,
half-width 0.0865). The follower checks `insidePassage` per sampled point and otherwise `cellBlocked`.

The test passes because it feeds a **straight** path (`[[2,0,2],[8,0,2]]`) with a synthetic capsule and no approach
angle. Live, the leg path ends at `at.a` (1.6 m inside), then `doorStraight` goes to `at.b`; the follower's 1.2 m
lookahead at the junction cuts the corner from the approach onto the crossing, and 20 Hz at walk speed gives it ~0.2 s
per tick to correct inside the last 1.6 m. That is where the lateral error exceeds 8.65 cm.

## 3. Door state and the fallback chain

- The hall doors are **closed** in the loaded view (`open:false`); some are **locked** (key). For a shut door,
  `doorStraight` is disabled, so `planLegs` must cross the doorway through the grid — the shut leaf is in `navBoxes`,
  and the free cells through the doorway are 0–2 cells. When the crossing fails, `planLegs` fails, `planPath` returns
  `no-portal`, and the brain's `DOOROPEN` fallback walks to the near side, presses the door, and re-plans.
- If the door is **locked** and the bot lacks the key, the loop cannot succeed: the gate says `locked`/`unusable`, the
  route avoids it, and if it is the only route the bot falls back to point-to-point — the observed symptom.
- `navBoxes` adds `doorLeafBox` **only for shut doors**; an open leaf is not an obstacle. So the corridor of an open
  door is the full 1.073 m; the leaf is not the cause of the tight pass.
- Data drift: the loader warns **58 door locks disagree** with the bake ("the doors file wins"). State is taken from
  the live doors, so the gate is right, but the bake is stale — worth fixing to avoid confusion when reading the graph.

## 4. Is the model wrong, or the execution?

| Layer | Verdict |
|---|---|
| Portal graph (route/topology, door gating) | **right model**; 321 portals, 77 door portals, 77 live doors matched |
| Occupancy grid (0.1 m on door routes) | **right model, marginal resolution**: 2 free cells in a 17 cm strip |
| `doorPassage` (point strip) | **right idea**, but the strip is **at the controller's precision limit** |
| Follower (pure pursuit 1.2 m lookahead, 0.5 m waypoint, 0.6 m side probe) | **wrong controller for a 17 cm corridor** |
| Door state fallback (door-open then re-plan, else point-to-point) | **fragile**: a locked door or a stuck crossing becomes point nav |
| DAG | not involved in this failure (static queries only) |

So: not a bug in the graph/geometry; a **resolution/tolerance mismatch** between the corridor and the follower, plus a
fallback that turns a failed door crossing into point navigation.

## 5. What Kimera (MIT SPARK) is, and what transfers

Sources: Kimera (Rosinol et al., ICRA 2020, <https://arxiv.org/abs/1910.02490>) — C++ metric-semantic SLAM, VIO + pose
graph + 3D mesher + dense metric-semantic reconstruction. 3D Dynamic Scene Graphs (Rosinol et al., RSS 2020,
<https://arxiv.org/abs/2002.06289>) — directed graph of objects/walls/rooms with inclusion/adjacency edges, built by a
spatial perception engine from visual-inertial data. Kimera IJRR 2021 (<https://arxiv.org/abs/2101.06894>) — "use a DSG
for **real-time hierarchical semantic path-planning**".

| Kimera idea | Transfer to the arena? |
|---|---|
| **ESDF/TSDF continuous clearance** | **Yes, as a concept**: replaces the binary 0.25 m raster; a 1.073 m gap with 0.45 m radius is representable with 8.65 cm margin, and the gradient gives the controller a cross-track correction. A local corridor check against the DAG BVH (capsule vs wall triangles) gives the same answer without Voxblox. |
| **DSG places + traversability edges** | **Already have the equivalent**: scene-graph places/portals + the DAG hierarchy. The gap: the aperture edge should carry **width/height/clearance** and a **corridor**, not only a line. |
| **Hierarchical semantic planning** | **Already have** in `planRoute` (building/floor/place/portal). Semantic constraints (avoid rooms/humans) are a later feature, not this bug. |
| **Metric-semantic mesh from VIO** | **Not applicable**: the arena has a baked mesh and a doors file; no SLAM needed. |
| **Kimera stack (ROS/C++, VIO)** | **Not a dependency**; do not embed. |

Kimera's real contribution here is corroboration: planners that work in tight indoor spaces use **continuous clearance**
and **traversability edges with explicit geometry**, then a **local controller** that follows the corridor. The arena has
the graph; it needs the corridor and the controller.

## 6. Recommended fix (bot-developer prototype)

**A. Door-threading maneuver** in `createFollower` (or a wrapper):
- When within ~1.5 m of a door passage, enter `thread` mode:
  - target the **centerline exit** (not the 1.2 m lookahead), with a **0.3–0.5 m lookahead** and **0.05 m waypoint
    tolerance**;
  - **cap speed** at ~1.2–1.5 m/s through the corridor;
  - **disable side probes, slide and avoid** inside the corridor (no avoidance; the corridor is the plan);
  - apply a **cross-track correction** toward the portal line each tick (strafe = clamp(lateral error × gain)).
- Exit thread mode only after the wall plane is passed (use the portal line's perpendicular coordinate).

**B. Corridor from geometry, not from the portal width alone:**
- compute the aperture's clear gap from the two wall boxes at the portal line (or capsule-vs-DAG within 1 m);
- half-width = `(gap − 2·radius)/2`; if `gap <= 2·radius + 0.05`, mark the door **not traversable** instead of granting a
  passage; never grant a strip wider than the clear gap.

**C. Door-state handling:**
- if the door is shut: walk to the **handle side**, press, **wait for `open:true`** (plus a small settle) before the
  crossing; if locked and no key, **fail the route once** and let the ladder pick another goal — do not fall into
  point-to-point;
- keep the `DOOROPEN` fallback for the **approach**, but replace the "stuck → point nav" tail with a **re-thread retry**
  (up to N) before declaring failure.

**D. Data hygiene:** reconcile the **58 lock disagreements** at load (or re-bake the scene graph) so the graph states
match the live doors; the warnings are a smoke alarm, not the cause.

## 7. Acceptance

Offline matrix (bot-developer driver): doors at **1.073, 1.2, 1.4, 1.6 m**; approach angles **0/15/30/45°**; door
**open / shut-then-open / locked-with-key**; 20 runs each. Pass: reaches the far side, **0 capsule overlaps with the
frame**, 0 stuck latches, 0 point-to-point fallbacks. Measure the **minimum lateral clearance** per crossing and the
time-to-cross. Live: one squad run through the hall doors; count `stuck`, `no-portal`, `DOOROPEN`, and point-nav events.

## 8. Open questions

1. **Widen the doors in the level design** (≥ 1.4 m gap) instead of threading 1.07 m — the operator says tight is
   intended, so thread first; widening is the fallback if the controller cannot hold ±8 cm at speed.
2. **Host NPCs** use `createFollower` without `passages` (`game.ts:448`); should they get the same threading? (They
   mostly wander, but a door on their route has the same problem.)
3. **DAG BVH clearance**: use capsule-vs-BVH for the corridor half-width (exact, handles the open leaf and frame) or
   keep the AABB gap? The AABB gap is enough for axis-aligned walls; BVH is more general.
4. **Locked-door policy**: fail the route vs wait for a key-bearer; affects the squad.

## 9. Confidence

`verified locally` — aperture/pawn/grid/passage numbers, the 0.1 m door-route grid, the stationary test, the 77 portal
matches, the 58 lock warnings, follower constants. `inferred` — the live failure chain (approach angle → lateral error →
blocked point → stuck → fallback) is the most plausible mechanism; it should be confirmed by one instrumented run
logging the lateral error and `fitWish` decisions at the door. `documented externally` — Kimera/DSG claims from the
three abstracts.
