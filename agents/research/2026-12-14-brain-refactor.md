# Refactoring `proto/brain.ts` — a layered brain for navigation-first bots

| | |
|---|---|
| **Question** | `packages/bot-client/proto/brain.ts` is vastly too complex; the JSON migration took the tuning, not the control flow. How should it be refactored, and what does similar heuristic-brain architecture teach, given the real failure is route retries and collisions (including bot-bot)? |
| **Decision it informs** | The refactor order (navigation first, tactics later), the module boundaries, the local-avoidance choice, and the gates the bots must pass before combat work. |
| **Timebox** | 75 min (spent ~65). |
| **Window** | 2026-12-14 14:11 → 15:25 America/New_York. |
| **Read** | `packages/bot-client/proto/{brain,brain-json,commands,portal-queue}.ts`, `packages/bot-client/src/` counterparts, `src/shared/nav/{route,legs,grid,path,follow}.ts`, `test/bot-brain-*`, prior reports (portal queue, fire-and-maneuver, squad commander). |

## Answer

**The brain is a monolith because it still owns four different jobs: policy/GOAP, mission orchestration, route and
stand selection, and step execution + retry + local steering + attack.** The JSON migration moved thresholds and
priority expressions into `brains/`, but the *decisions that fail* — which stand, which door, which queue point, when to
retry, which fallback target, how to slide around a mate — are still code in one 4,516-line file. The route retries and
collisions are a **navigation-layer problem**, and the current brain solves navigation by trying alternatives from inside
the step loop; every failure creates another path to fall back to.

**The refactor is a seam, not a rewrite.** Introduce a **navigation service** with one committed macro
(`Navigate(target)`: route → portal queue/token → crossing → clear) and a real **local-avoidance** layer (ORCA/RVO2 or a
deterministic ORCA-lite), then shrink the brain to policy + typed steps + a step runtime with typed failures and a single
retry. The `portal-queue.ts` work already proves the token design; it should move into the nav seam rather than live next
to 381 lines of `beginDoor` and 396 lines of `chooseStand`. Do this as a **Strangler Fig** sequence with a navigation
gym, and gate all combat/tactics work on navigation metrics: **a bot that cannot walk a hall without collisions is not
ready to fight.**

## 1. Measured state (2026-12-14)

| File | Lines | Notes |
|---|---:|---|
| `packages/bot-client/proto/brain.ts` | **4,516** | **100** functions; 181 issue-number references in comments |
| `packages/bot-client/src/brain.ts` | **4,282** | production near-duplicate of proto (dual maintenance) |
| `packages/bot-client/proto/commands.ts` | 2,277 | command/precondition/hunt/defend/attack orchestration |
| `packages/bot-client/proto/portal-queue.ts` | 120 | FIFO token queue (new; `beginCrossPortal` uses it) |
| `src/shared/nav/follow.ts` | 502 | pure pursuit + probes/slide/avoid/hold/yield |
| `src/shared/nav/{route,legs,grid,path}.ts` | 1,993 | geometry/planning (kept) |

Largest functions in `brain.ts`: `chooseStand` **396** lines, `beginDoor` **381**, the attack/cover block (~375 lines near L1375),
`beginGoTo` **213**, `beginCrossPortal` **211**, `ensureGround` 149, `threatsNear` 141, `beginStand` 134,
`beginRide` 126, `walkToPoint` 116, `walkToPlace` 86. Marker counts: `stuck` 63, `hold` 103, `retry` 25, `fallback` 23,
`reroute` 10, `yield` 9 — these are the vocabulary of local recovery layered onto local recovery.

The responsibilities in one module (from imports and exports): GOAP policy + plan loop, mission loop (reach/patrol/
stand/assault), route/leg/path planning, stand and door selection (`chooseStand`, `doorStand`, `landingStand`,
`shutNearStand`, `standFree`), portal queue/crossing, pressing/using doors, follower + probes/slide/yield/hold,
attack/pursuit/cover/retreat, pickups, elevators, claims, policy observation/evaluation. **Navigation is the largest
block and the least testable.** The portal queue was a good addition, but the brain grew rather than shrank: the old
approach/fallback logic still exists beside the new cross step.

## 2. Why route planning retries and collisions

1. **Alternatives are local.** `chooseStand` scores both sides of a door with a route plan each; `beginDoor` has
   near/far-side, landing, dewedged, queue-unreachable and reroute branches; `walkToPlace` has direct-landing and
   stairwell special cases. Every fallback re-enters the same problem from a new pose; a failed route is not a typed
   failure the planner can reason about, it is another branch.
2. **Replans recreate the step.** Safety/door/threat replans re-create the closure: queue state, gate state, wait state,
   follow state reset; only a few claims survive. The bot walks back to a different target.
3. **No reciprocal avoidance.** Bot-bot collision handling is `avoid`/yield/hold/probe heuristics inside the follower
   (lower id leads, higher yields, contact holds, side probes). These are not reciprocal, do not model velocity, and
   cannot handle a lobby or a corridor; the host collision then resolves contact and the bot retries.
4. **Capacity-1 doors need an order, not avoidance.** The queue token handles that — but only when the crossing is the
   committed step; the old approach/fallback paths still compete with it.
5. **State loss across replans** triggers the back-and-forth the operator sees.
6. **The 6 s stall + 3 reroutes pattern** is a retry multiplier: each reroute is a new plan, not a new policy.

## 3. Reference architectures

| Architecture | What it teaches here |
|---|---|
| **Subsumption** (Brooks) | Layered control: avoidance is a low-level behavior independent of planning; a higher layer should never re-implement it. Our `brain.ts` violates this — the step layer owns avoidance. |
| **Three-layer / squad coordinator** (F.E.A.R., Orkin 2006: per-bot GOAP + a coordinator selecting goals) | Separate the *what* (coordinator/policy) from the *how* (executor/navigation). The brain should not choose stands; it should choose goals. <https://web.cs.wpi.edu/~rich/courses/imgd4100-b14/lectures/FEAR.pdf> (PDF) |
| **GOAP** (F.E.A.R.) | Actions as data, a small planner, per-bot plan. Keep the frozen `goap.ts`; it is not the problem. |
| **Behavior trees** (Colledanchise & Ögren, *Behavior Trees in Robotics and AI*, <https://arxiv.org/abs/1709.00084>) | Reactive, modular switching without a replan loop; good for the **tactics** layer later, not a reason to replace GOAP. |
| **Utility AI** | Scoring for goal/action choice; the JSON policy already does priorities — no new engine needed. |
| **HTN** | Hierarchical decomposition (mission → task → step); useful vocabulary for `Navigate` and later tactics, not a new runtime. |
| **Blackboard / mailbox** | Shared squad facts (target, door, queue) without coupling the bots; the mailbox exists. |
| **Steering behaviors + ORCA/RVO2** | Local reciprocal collision avoidance and path following: <https://gamma.cs.unc.edu/ORCA/>. This is the direct answer to bot-bot collisions. |
| **Smart objects / reservation** | Door/pickup as a reserved resource — already implemented in `portal-queue.ts`; formalize it in the nav seam. |
| **Strangler Fig** (Fowler, <https://martinfowler.com/bliki/StranglerFigApplication.html>) | Replace the monolith by seams, piece by piece, deleting the old path after each step — the right refactor method here. |

**Recommended shape:** a **layered hybrid** — JSON policy + GOAP (goal choice), a **typed step runtime** (macro-actions),
a **navigation service** (route/portal/queue/cross/clear + ORCA follower), the **host** as the authority for the portal
queue later, and a **tactics/coordinator** layer after that. No new planner, no new BT runtime.

## 4. Target architecture

```
packages/bot-client/src/
  brain/
    sense.ts      observations (world facts + policy observations)
    policy.ts     JSON policy evaluation (goals, actions, priorities, params)
    planner.ts    GOAP/utility plan loop; budgets, replan reasons; no nav knowledge
    runtime.ts    step lifecycle; retry policy; typed failures; state persistence
    steps.ts      thin step adapters: goTo, crossPortal, pickup, useDoor, attack, stand
  nav/
    navigate.ts   Navigate(target): route -> queue/token -> cross -> clear (one committed macro)
    portal-queue.ts  (today's proto portal queue; later a host-authoritative doorQueue)
    follow.ts     path following + ORCA local avoidance (no probes/slides/yield)
    failures.ts   typed reasons: no-path, blocked, busy, timeout, door-shut, token-timeout
  tactics/        (later) leader orders, roles, drills per 2026-12-09-fire-and-maneuver.md
src/shared/nav/   route.ts legs.ts grid.ts path.ts (pure geometry, unchanged)
```

**Contracts**

- `Navigate(target)` is the only movement API the brain sees. It returns progress and a typed failure; the brain never
  calls `planRoute`, `planLegs`, `chooseStand`, `doorStand`, `portalGap`, `pressDoor`.
- **One retry per step.** A failure goes back to the planner with a reason; the planner picks a new goal or waits. No
  nested fallbacks (no alternate stands, no reroute-to-back, no contact holds, no yield loops).
- **State persists across replans.** A step is created once per action and survives a safety replan; only a *target
  change* cancels it.
- **Local avoidance is reciprocal.** ORCA/RVO2 with neighbor poses/velocities, path following, speed cap near portals;
  portal token for capacity 1; keep-right in the staging area. Delete the follower's probe/slide/yield/hold heuristics.
- **JSON stays the tuning layer.** Policy params/goals, doctrine, portal/queue timings, avoidance weights live in
  `brains/` (or doctrine); the code owns mechanisms. Move the remaining hard-coded route/stand/retry constants out.
- **One source of truth.** `proto/` prototypes, `src/` production; after each phase the coder ports and deletes the
  prototype path. The 4,516 vs 4,282 near-duplicate is a maintenance risk in itself.

## 5. Refactor plan (Strangler Fig, navigation first)

| # | Step | Gate |
|---|---|---|
| **R0** | **Navigation gym + metrics** (no production change): 2/4/8/16 bots in door, corridor, room, elevator, cover scenarios; measure time-to-goal, path/direct ratio, retries per 100 m, collisions per minute, stuck count, replans, door throughput, state resets; characterization tests + golden traces for the current behaviour | baseline published; a failing scenario reproduces the operator's collision/back-and-forth |
| **R1** | **Nav seam**: create `nav/navigate.ts`; move `walkToPlace`/`walkToPoint`/`chooseStand`/`beginDoor`/`beginCrossPortal`/`pressDoor`/portal queue behind it; brain calls `Navigate`; delete the fallback branches; typed failures + one retry | parity on the gym; `brain.ts` loses the door/stand/route code; no alternate-target reroutes |
| **R2** | **Local avoidance**: ORCA-lite/RVO2 follower; remove probes/slides/yield/hold; portal token integration; speed cap; bot-bot collision metric | 0 collisions/min in the gym corridor; portal throughput preserved |
| **R3** | **Step runtime**: typed `Step` interface, plan cache, state across replans, no closure re-creation; safety/threat replans cannot replace a committed crossing | no state-reset walk-backs; retry count ≤ 1 per step |
| **R4** | **Split the brain**: sense/policy/planner/runtime/steps; target < 1,000 lines; delete ticket branches and remaining code heuristics into doctrine; tests | `brain.ts` split; frozen GOAP untouched; codemap reviewable |
| **R5** | **Tactics** (leader/roles/drills from the fire-and-maneuver report) | after the navigation readiness gate |

Each phase is independently shippable and deletes code; none adds a new planner.

## 6. Navigation readiness gate (before combat/tactics)

- **0** bot-bot and bot-wall collisions per 100 m in the gym; **0** stuck events > 5 s.
- Route retry rate **< 1%** of steps; **no** replans inside a committed crossing; **0** alternate-target reroutes.
- Time-to-goal within **1.5×** of the ideal path; 8 bots through one 1.07 m door at **≥ 0.5 bot/s**; no queue timeout.
- Deterministic under a fixed seed; state resets counted and zero outside goal changes.
- Bot-bot avoidance holds at **16 bots** in a hall and a corridor; host collision contacts (not just bot-planned
  collisions) measured separately.

Only after this gate does the fire-and-maneuver/tactics layer (roles, bounding, suppression) make sense: **movement
first, then coordination, then combat**.

## 7. Risks and open questions

1. **Host vs bot avoidance**: ORCA must agree with the host's collision radius/tick; the host remains authoritative. Measure
   planned avoids vs actual contacts.
2. **Teammate vs enemy avoidance**: reciprocal avoidance for all; teammates get larger personal space; enemies get
   tactical spacing; no friendly-fire gate today (a real risk once weapons are involved).
3. **Portal authority**: the in-process `PortalQueue` is a prototype; the host `doorQueue` service (per the prior report)
   should replace it behind the same verbs.
4. **Proto/src duplication**: refactor both or delete proto after parity; otherwise the 4,282-line copy will drift.
5. **JSON scope**: should `Navigate`'s retry budget/speed caps live in doctrine? Yes for tuning; retry *policy* stays code.
6. **ORCA determinism**: fixed tick, id tie-breaking, no wall-clock reads in avoidance; seeds for jitter if any.
7. **Tests**: the gym must be a tracked driver under `packages/bot-client/tests/` (not `plan/`), with a POCS row.

## 8. Sources

- F.E.A.R. AI (Orkin, GDC 2006; per-bot GOAP + coordinator):
  <https://web.cs.wpi.edu/~rich/courses/imgd4100-b14/lectures/FEAR.pdf> (PDF)
- Behavior Trees in Robotics and AI (Colledanchise & Ögren): <https://arxiv.org/abs/1709.00084>
- ORCA / RVO2 (van den Berg et al.): <https://gamma.cs.unc.edu/ORCA/>
- Strangler Fig (Fowler): <https://martinfowler.com/bliki/StranglerFigApplication.html>
- Prior local reports: portal queue `2026-12-11`, fire-and-maneuver `2026-12-09`, squad commander `2026-11-22`.

`verified locally` — file sizes, function count/lengths, marker counts, imports, the portal-queue module, the follower's
avoid/yield code, the dual proto/src brains. `documented externally` — F.E.A.R./GOAP, behavior trees, ORCA, Strangler
Fig. `inferred` — the target file sizes, gym scenario costs, and the exact avoidance calibration.
