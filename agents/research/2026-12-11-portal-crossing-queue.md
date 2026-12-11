# Portal crossing for a squad — why the current queue fails, and the reservation model that fixes it

| | |
|---|---|
| **Question** | `beginDoor`/`beginGoto`/`walkToPlace`/`pressDoor` are meant to queue a team at a doorway, cross one at a time, then move to a spot outside; instead bots collide, pace the hall and hit walls. Are there better methods than this code? |
| **Decision it informs** | Whether to keep patching the rank-chain door logic or replace it with a portal reservation/token model, and what the prototype must prove. |
| **Timebox** | 65 min (spent ~55). |
| **Window** | 2026-12-11 15:07 → 16:12 America/New_York. |
| **Read** | `packages/bot-client/proto/brain.ts` (`beginDoor` 2558-2810, `beginGoTo` 2078-2400, `walkToPlace` 3009-3130, `pressDoor` 3745+, `queueGate` 662-682, replan gates 3448-3455), `proto/commands.ts`, `src/shared/bots/actions.ts` (`goToDoor` 203), `src/shared/nav/{path,legs,route}.ts`, `src/shared/nav/follow.ts`. |

## Answer

**There is a better method, and the current design has a concrete bug that explains the chaos: the queue serializes the
approach to the door, not the crossing through it.** `goToDoor` is planned as a separate step that ends at a stand in
front of the door (`actions.ts:203`); `beginDoor` acquires the door claim, queues the ranks, and — when the bot reaches the
stand — **releases the claim and records `done:<rank>`** (`brain.ts:2679-2682`, `2766`, `2905-2913`). The actual crossing
is the next `goTo` step (`beginGoTo`), which has **no door claim at all**: `doorClaim` is only acquired in `beginDoor`
(`2656`, `2845`) and is already `undefined` by the time `beginGoTo` crosses. The replan guards that should protect a
crossing check `exec.kind === "goTo" && doorClaim !== undefined` (`3448`, `3454`), so they do not protect it either.
Result: rank *r+1* starts walking to the stand (and then through the door) the instant rank *r* **reaches** the stand, not
when it is **clear on the far side** — two or more bots in a 1.07 m aperture, pushing, re-planning, pacing.

The right model is the textbook one for a capacity-1 shared resource: **a reservation/token that covers the whole
traversal — approach, press, cross, clear — with a stable FIFO queue behind it, a committed crossing maneuver, and local
avoidance only outside the portal zone.** That is a smaller amount of code than the current rank-chain, because it deletes
the fallback paths instead of adding to them.

## 1. What the current code does

| Piece | Behaviour | Problem |
|---|---|---|
| `goToDoor` / `beginDoor` (2558-2810) | chooses a stand (`chooseStand`, landing, shut-near-side), ranks bots by **sorted team id**, computes `queue = stand + normal·teamQueueM·rank`, walks to the queue point, gates on `queueGate` (rank *r* needs rank *r−1*'s claim owned then released), steps to the stand, then **done** | rank is static seat order; the claim covers only the approach; done is recorded at the stand |
| `beginGoTo` (2078-2400) | `walkToPlace` route/thread, press a shut door, cross the aperture, walk to the target place | **no door claim/token during the crossing**; replan guards do not apply; bot-bot yield/hold heuristics; re-plans the path on stall |
| `walkToPlace` (3009-3130) | route, stand/landing/direct-landing special cases, `planLegs`, passages/thread, press, re-plan | many alternative targets per call; a new call can pick a different stand/landing |
| `pressDoor` (3745+) | walk to a face point and press, wait | not tied to a door token; multiple bots can press/hold the same leaf |
| `queueGate` (662-682) | time-bounded hold; timeout logs and fails | a legitimate queue wait for rank 3+ can exceed the 12 s hold; failure → re-plan → re-queue |
| replan gates (3448-3455) | suppress door/threat/safety replans for `goToDoor`, or `goTo` with a claim | during the crossing `doorClaim` is undefined → a 5 s safety replan can replace the crossing step |

The complexity is the symptom: `beginDoor` has more than ten fallback branches (near/far side, landing, dewedge, reroute to
`nearStand`/`stand`, queue-unreachable, stand-wait, contact hold, gate timeouts) and each re-entry re-derives a different
target from the current pose. A queue that is stable and a crossing that cannot be re-planned would remove most of them.

## 2. Why it turns into chaos (mechanisms)

1. **Token scope is wrong** — claim released at the stand; the aperture itself is unprotected.
2. **Static rank order** — rank is the sorted team id, not arrival; a stuck leader blocks everyone; a follower that
   acquires the first-come claim first can invert the chain (the code comments document this inversion).
3. **Targets move** — the queue point is recomputed from `stand`, and `stand` can change via `chooseStand`/landing/
   shut-near-side/clearance fallback; `walkToPlace` can choose a different landing; reroutes alternate
   `nearStand`/`stand` every 6 s (`2770-2790`) → the classic back-and-forth.
4. **State loss** — the step is re-created on safety/door/threat replans; `atQueue`, `owned`, `prevSeen`, `gateWait`,
   `standWaitAt`, `contactHold` reset; only claims/done keys survive, so a new step re-walks the queue from a new pose.
5. **Crossing is interruptible** — no claim → safety/threat/door replans can abort mid-aperture.
6. **Spacing vs collision** — queue spacing is `teamQueueM` (2 m) but the hold only triggers for a mate within 1.2 m;
   the follower's side probes/slide then push, and walls win.
7. **Queue timeout too short** — 12 s hold for rank 3 (walk + queue + crossing) is plausible; timeout → failure →
   re-plan → re-queue.
8. **No one-way/overtaking rule** — multiple bots can converge on the stand from different sides; a door may be
   approached from both faces.
9. **Multiple pressers** — the door press is per-bot, not owned by the token holder.
10. **Distributed claim race** — claims are first-come, TTL, no FIFO; the "queue" is a rank convention layered over a
    race, not a real queue.

## 3. Better methods

### 3.1 The reservation/token model (recommended)

- **One portal resource per door**; a single token covers **approach → press/wait → cross → clear**. The token is granted
  only when the previous holder is clear of the far side (place changed **and** ≥ 1.5 m beyond the aperture).
- **FIFO queue** by arrival (with explicit priority exceptions: wounded, leader, scout), not static seat rank. Bots
  request the door, receive a **queue index**, and wait at a **precomputed slot**; the head advances one slot at a time.
- **Stable slots**: a line along the approach axis, offset to one side (keep-right), spaced 1.2–2 m, computed once per
  door from the region/corridor geometry; a bot at a slot **stands** (no re-targeting) until the queue advances.
- **Committed crossing macro-step**: phases `approach slot → wait token → align → press/open → cross at capped speed →
  clear far side → release`. No safety/threat/door replan inside; only a hard timeout aborts, and an abort goes to the
  **back of the queue** (hysteresis), not back to the head.
- **Traffic rules**: one-way during the movement; keep-right; no overtaking; speed cap 1.2–1.5 m/s in the zone (the
  "faster-is-slower" effect at bottlenecks is a real phenomenon — see Helbing); cross-track correction to the aperture
  centreline; disable side probes/slides inside the corridor.
- **Avoidance outside only**: keep the follower's local avoidance in the staging area, but inside the portal zone the
  token + corridor are authoritative. ORCA/RVO or a simple separation force improves the staging area; it cannot fix a
  capacity-1 doorway on its own (it has no notion of order).

### 3.2 Other families, and when they apply

| Method | Fit |
|---|---|
| **Queue + mutex** (above) | best for 4–16 bots and one or two doors; small, deterministic, testable |
| **Host-authoritative door manager** | the host already owns claims/teams; a `doorQueue` service (reserve/release/status) removes cross-process races and TTL games; the bots are clients, so this is the natural authority |
| **Coordinator/commander** | the squad leader assigns door order/slots via `msg`/mailbox; works when a commander exists; still needs a token at the door |
| **MAPF / reservation table** | time-expanded door-capacity reservations (CBS/prioritized planning); overkill for one door, but the right generalisation when many bots/routes conflict |
| **Smart-object reservation** (game pattern) | the door is a smart object with a reservation queue; same semantics as the token |
| **Crowd/queue simulation** | social-force/ORCA for the staging crowd; queue discipline and capacity control for the aperture; "faster-is-slower" says capping speed at the choke can raise throughput |

### 3.3 Capacity and timeouts

A 1.07 m aperture with a 0.9 m pawn: the aperture traversal is ~1.5–2.5 s at 1.2–1.5 m/s including alignment; 8 bots
need ~12–20 s plus the walk to the queue. A 12 s hold for rank 3 is therefore **too short**; timeouts must be derived
from the queue index and the crossing service time, not a constant. A token with a clear-side release naturally gives a
throughput of ~0.5–1 bot/s.

## 4. Implementation sketch (proto first)

1. **`PortalQueue`** (in-process for the prototype, host-side later):
   `request(doorId, botId, priority) → {index, slot}`, `status(doorId)`, `release(doorId, botId)`, `granted`.
   FIFO; one active token; TTL with a **release-on-clear** check; queue slots from the door's approach corridor.
2. **`CrossPortal` macro action** replacing the door parts of `beginDoor`/`beginGoto`:
   approach the assigned slot (stable) → wait for the token → walk to the alignment point (1.0–1.5 m before the wall,
   on the aperture centreline) → press/wait for `open` → cross with the thread (speed cap, no side probes/slides,
   cross-track correction) → clear the far side + 1.5 m → release.
3. **Remove** the rank chain, the done-key release at the stand, and the fallback target switching while queued; keep
   the claim as the token transport only if a host service is not available yet (with FIFO semantics, not first-come).
4. **Replan guards** keyed on the crossing macro-step (not on `doorClaim`), covering the whole traversal.
5. **Queue slots** from the region/corridor: a line on the near side, offset from the aperture axis; if the hall is too
   small for N slots, the queue extends along the approach route, still stable.
6. **Metrics**: queue wait p50/p95, crossing time, throughput, aperture occupancy (must never exceed one bot), contact
   ticks, stuck/replans per crossing, back-and-forth distance, order fairness, time-to-rally.

## 5. Acceptance

- One and only one bot inside the aperture zone at a time (token invariant).
- Zero crossing-step replans (a crossing either completes or is requeued at the back).
- Queue wait grows linearly with rank; no timeout failures for a squad of 8.
- No back-and-forth: the path length inside the hall between queue request and crossing ≤ 1.5× the direct walk.
- Throughput ≥ 0.5 bot/s on a 1.07 m door; time-to-rally for 8 bots ≤ 25 s including the walk.

## 6. Sources

- ORCA / reciprocal collision avoidance — local avoidance for the staging area, not a queue:
  <https://gamma.cs.unc.edu/ORCA/>
- Helbing, *Traffic and Related Self-Driven Many-Particle Systems* — pedestrian traffic, self-organisation, and the
  "faster-is-slower" effect at bottlenecks: <https://ar5iv.labs.arxiv.org/html/cond-mat/0012229v1>
- MAPF / conflict-based search and prioritized planning are the standard time-expanded generalisation of the door
  reservation (no single link needed for the prototype).

`verified locally` — the step split (`goToDoor` = approach, `goTo` = crossing), the claim release at the stand
(`2679-2682`, `2766`), the missing claim in `beginGoTo`, the replan guards (`3448`, `3454`), the rank/queue/reroute code,
the queue hold, the 1.07 m door and 0.9 m pawn. `documented externally` — ORCA, Helbing's review.
`inferred` — the crossing capacity/timing and the exact migration effort.
