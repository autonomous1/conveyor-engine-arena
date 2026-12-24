# The incremental DAG range finder — static caching, look-ahead windows, and attention-driven scans

| | |
|---|---|
| **Question** | The operator prefers the laser range-finder idea over a navmesh (it is closer to machine vision). Can it be optimised for the static mesh — scan ahead to distance x and not rescan until the bot is within x — and can it mirror human driving (continuous forward scan, occasional mirror/side glances, extra scans before a turn/lane change)? |
| **Decision it informs** | The sensor design and scan budget for the DAG range-finder prototype: what is cached, what is re-scanned, when, and how (look-ahead, saccades, ray budget). |
| **Timebox** | 55 min (spent ~45). |
| **Window** | 2026-12-24 11:52 → 12:45 America/New_York. |
| **Builds on** | `2026-12-24-dag-range-finder-navigation.md` (sensor cost, local planner, nav gym). |

## Answer

**Yes — and the operator's instinct is exactly right about the optimisation, with one correction: cache world-space surfaces,
not ray results.** A ray result (`origin, direction → hit`) is only valid from that pose; a moving bot almost never reuses
it. What *is* valid for a static mesh is the **surface point itself** (world position + normal + which node/place). Once
the DAG has told you where a wall is, that wall stays there. As the bot moves, the same surface can be re-used, re-projected
into the current view, and the sensor only has to cast rays for the **uncovered region ahead** and for the **near field
where occlusion can change**. That turns "scan ahead to x and don't rescan until the bot reaches near x" into a
**sliding coverage window**: keep the far surfaces, refresh the near band every tick, and extend the far edge as the bot
moves.

The driving analogy is the right mental model too: **preview/look-ahead scales with speed**, the forward cone is scanned
continuously at high rate, **peripheral/rear/side views are sampled at low rate**, and a **direction change, lane change,
reverse, or contact triggers a fast saccade** — a burst of rays into the new sector before committing. That is not just
cheaper: it is a better model of "awareness" than a navmesh, which is a map, not a sensor.

## 1. What to cache (and what cannot be cached)

| Item | Valid while | Cache? |
|---|---|---|
| **Ray result** `(origin, dir) → hit` | only at that exact pose | almost useless for a moving bot — skip |
| **Static surface point** `(x,y,z, normal, node/place)` | the static world is unchanged | **yes — the core cache**; world-space, shared per place or per bot |
| **Coverage/age per angular+range bin** | per bot pose/heading | yes — tells the sensor where to cast next |
| **Dynamic objects** (doors state, props, pawns) | only until the next snapshot/state change | **always fresh**; never part of the static cache |
| Door/lift link state | until the door/cab state changes | overlay on the static cache; invalidate the door's neighbourhood on change |
| Optional **pre-baked static range images** per coarse cell | static world | a prior map, not a navmesh; use if a precomputed "memory" is acceptable |

The DAG is static-only by invariant (no doors/pawns), so its surfaces are safe to keep for the whole session (per place,
or per bot if fairness requires). The **sensor view** is what changes; the **map memory** does not.

## 2. The sliding look-ahead window

The operator's phrase — *scan to x, don't rescan until movement places the bot at near distance x* — generalises to:

1. **Horizon** `L = clamp(speed · preview_s, Lmin, Lmax)`; preview_s ≈ 1.5–2 s, Lmin ≈ 6 m, Lmax ≈ 12 m (slow bots need
   less; a sprinting bot needs more).
2. **Forward sector** (e.g. ±60°) from near (0.5 m) to L; scan resolution high near, low far (fovea → periphery).
3. **Near band** (0–3 m, plus 1 m around the bot): refresh every tick (or every 2 ticks) — this is where occlusion
   changes as the bot moves.
4. **Far band**: keep the cached surfaces; cast **only the new far strip** when the bot has advanced ~L/2 or has turned
   > ~20°; re-project cached surfaces; do not re-cast the whole fan.
5. On **heading change > threshold**, **new subgoal**, **door/cab state change**, or **contact/threat**: a **saccade** —
   a burst of rays into the new sector (e.g. 16–32 rays for one or two ticks) before committing the movement.

This is a **receding-horizon coverage map**: the bot always has fresh near geometry, valid far surfaces, and a moving
edge that is extended lazily. It is the range-sensor analogue of streaming/caching in incremental search (D\* Lite) and
lazy collision checking (Lazy PRM).

## 3. Attention schedule (the human analogue)

| View | Rate | Trigger |
|---|---|---|
| **Forward fovea** (near field, ±30°) | every tick | always |
| **Forward periphery** (far field, ±60–90°) | every few ticks; new far strip on movement | movement > L/2 |
| **Side glance** (±60–120°) | low rate (e.g. 1–2 s) | before/while turning, entering a doorway, lane change |
| **Rear glance** (±150–180°) | low rate + event | reverse/backing, a contact behind, a squad order to withdraw |
| **Saccade burst** | one or two ticks | new subgoal, turn > 20°, door/cab state change, threat, contact |
| **Dynamic overlay** (pawns, doors, props) | every scan / every tick for near | never cached across state changes |

Budget: a **ray allowance per tick** (e.g. 8–12 rays), with a priority queue — near > current heading > planned
direction > far > rear/side — so the sensor never stalls the planning loop. A full 32-ray fan at 10 Hz is ~7 ms/s per
bot (~0.11 core for 16 bots) with the measured 22 µs/ray; with the sliding window and attention schedule it should be
well under that.

## 4. Sensor + memory + planner

- **Sensor**: fan at floor/chest height (two heights for stairs/ramps), 16–32 rays forward, fewer to the sides/rear;
  range 8–12 m; `raycastFirst` on the DAG for static; dynamic objects as circles/AABBs (doors state, props, pawns).
- **Memory**: world-space static surface cache (spatial hash keyed by place/cell), dynamic overlay with age; nearest
  surface in each angular bin; coverage/age map.
- **Local planner**: follow-the-gap/VFH+ over the *current fan + memory*, goal bearing; hysteresis (keep the chosen gap
  for a commit window); speed cap near gaps; ORCA for bot-bot separation; portal token + aperture corridor for doors
  (previous reports).
- **Global**: the place/portal graph route supplies the subgoal; a new subgoal/direction is a saccade trigger.
- **Failure**: typed (`no-gap`, `blocked`, `token-wait`), back to the planner; no alternate-target reroutes.

## 5. Fairness / omniscience

A **static surface cache is prior knowledge** of the map. If the bots should only know what they have scanned, keep the
cache **per bot** and only store surfaces actually returned by its rays; a shared/pre-baked cache includes walls the bot
has never looked at. Either choice is defensible: the arena already gives the bot the whole scene graph and DAG, so a
shared static cache matches the existing omniscience; a per-bot cache gives the "machine vision" feel the operator
wants. Decide in the prototype — start **per-bot** (it is the more honest sensor model and the cache is still cheap), then
measure the shared variant.

## 6. Literature

- **Driving look-ahead**: Land & Lee, *Where we look when we steer* (Nature, 1994) — the tangent point and look-ahead
  fixation; pure-pursuit look-ahead distance (Coulter 1992); the preview time model is the same idea. (The Nature page
  returned 503 on 2026-12-24; the citation is the standard one.)
- **Lazy/cached collision checking**: Lazy PRM (Bohlin & Kavraki, 2000) — defer collision tests until a path is
  queried, cache validity; the same principle as a surface cache.
- **Incremental search**: D\* Lite (Koenig & Likhachev, 2002) — reuse work when the world changes locally.
- **Active perception / next-best-view**: a structured review of next-best-view strategies (ScienceDirect,
  <https://www.sciencedirect.com/science/article/pii/S2667393225000171>) — choose where to look by expected information;
  saliency/attention models (Itti & Koch, 1998) — fovea/periphery and saccades.
- **Local avoidance**: ORCA/RVO2 — <https://gamma.cs.unc.edu/ORCA/>.
- **Contrast**: Recast/Detour navmesh is a *map* (<https://recastnav.com/>); the DAG range finder is a *sensor + memory*.

## 7. Prototype / nav gym

Implement `DagRangeSensor` with (a) a full-fan baseline, (b) the sliding window, (c) the sliding window + attention
schedule; run the gym (hall, corridor, 1.073 m door, stair/ramp, 8–16 bots; straight, turn into a side room, reverse,
contact). Metrics: rays/s and scan ms, collisions per 100 m (wall/bot), retries, stuck, local minima, time-to-goal vs
ideal, door throughput, cache size/hit rate, determinism. Gate: the same movement-first gate (0 collisions/100 m, 0
stuck, ≥ 0.5 bot/s through the door) at a sensor budget of ≤ 12 rays/tick/bot.

## 8. Risks / open questions

1. **Cache correctness under viewpoint change**: a surface seen far away may be occluded as the bot moves; the near-field
   refresh + saccades are the defence. Measure false-free cells, not just hits.
2. **Heading/turn bursts** can blow the budget; cap the saccade rays and amortise across ticks.
3. **Multi-height**: stairs/ramps need a second fan or a 3D query; the DAG has floors/stairs nodes.
4. **Dynamic objects**: doors/props/pawns must be in the sensor; state changes invalidate the door's area; the static
   cache never includes them.
5. **Fairness**: per-bot vs shared/pre-baked static cache (decide; default per-bot).
6. **Determinism**: fixed scan cadence, id tie-breaks, no wall-clock in steering.
7. **Pre-baked cell range images**: optional prior map; it would cut cost further but is closer to a map than a sensor —
   keep as an experiment, not the default.

## Sources

- Land & Lee (1994), *Where we look when we steer* (Nature 369:742–744) — standard driving look-ahead reference.
- Coulter (1992), *Implementation of the Pure Pursuit Path Tracking Algorithm* — look-ahead distance.
- Bohlin & Kavraki (2000), *Lazy PRM*; Koenig & Likhachev (2002), *D\* Lite* — lazy validity and incremental reuse.
- Active-perception next-best-view review: <https://www.sciencedirect.com/science/article/pii/S2667393225000171>
- ORCA: <https://gamma.cs.unc.edu/ORCA/>; Recast: <https://recastnav.com/>
- Prior reports: `2026-12-24-dag-range-finder-navigation.md`, `2026-12-11-portal-crossing-queue.md`.

`verified locally` — the DAG ray cost (22 µs), 7,080 triangles, the 1.073 m door/0.45 m pawn, the prior sensor design.
`documented externally` — Land & Lee, pure pursuit, Lazy PRM, D\* Lite, next-best-view, ORCA/Recast. `inferred` — the
cache correctness thresholds, the scan budget numbers, and the per-bot vs shared fairness preference.
