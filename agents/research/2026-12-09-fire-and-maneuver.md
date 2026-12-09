# Infantry fire-and-maneuver for the bot brain — doctrine vs the current tree

| | |
|---|---|
| **Question** | How does the fire-and-maneuver playbook (base of fire + maneuver, battle drills, bounding overwatch, fire control, formations, hybrid command) map onto the bot brain in `packages/bot-client` + `brains/`, and what must be built? |
| **Decision it informs** | The tactical layer's design (roles, drills, orders, suppression, formations) and the prototype sequence the designer turns into bot-developer tasks. |
| **Timebox** | 75 min (spent ~65). |
| **Window** | 2026-12-09 13:56 → 15:15 America/New_York. |
| **Read** | `packages/bot-client/src/{brain,brain-json,commands,world,cli}.ts`, `src/shared/bots/{cover,sense,aim}.ts`, `src/server/{arena-host,world-loader}.ts`, `brains/{base,roles,soldier-default,commander-flank,team-a,team-b}.json`, `agents/research/2026-11-22-squad-commander.md`. |

## Answer

**The doctrine maps well, and the tree already has the hard senses — but not the squad layer.** The bots have cover
scoring (`evaluateCover`, `findCoverPoints`), line of sight (`hasLineOfSightDag`, DAG ray/shape queries), threat and
damage sensing (`sense.ts` `SensedPawn`/`SensedDamage`, `visibleThreat`), a per-bot GOAP ladder (`survive`, `heal`,
`defend`, `rearm`, mission, `idle`), retreat-at-low-hp, a `defend` posture, `hunt`/`assault` pursuit, teams on spawn pads
(`teamOf`, welcome `teams`, same-team respawn), per-seat brains (`two-brain` probe), a mailbox/`msg` channel, and a
brain-inheritance format (`base.json` + overlays). What is missing is **the fire-and-maneuver layer**: per-bot tactical
roles (base of fire / assault / overwatch), battle-drill state machines (react to contact, break contact, assault),
bounding with a hard overwatch constraint, buddy pairs, fire-control sectors, formations/spacing, a flank-aware position
score, and a leader that issues orders while bots keep local initiative. Suppression has no representation at all:
`underFire` is an hp-loss fact, and the bot lane does not parse the `laser` frames the host already sends.

**The two pin-down questions:**
1. **PvE or humans?** Both are already structurally supported — teams/respawn are in the host, NPCs and client seats
   coexist, and the operator can take a seat. Start **PvE (bots vs NPCs) for deterministic drills**, then add human
   seats/PvP with the hybrid command model.
2. **Do bots have cover and LOS?** **Yes** — `src/shared/bots/cover.ts` (`evaluateCover` scores a point against the
   target; `findCoverPoints` samples a ring + the place polygon) and `hasLineOfSightDag`/`raycastFirst` over the static
   DAG, plus `visibleThreat` (nearest hostile ≤ 30 m with LOS). The primitives exist; the tactics do not.

## 1. Current inventory (measured)

| Capability | Where | Notes |
|---|---|---|
| Cover scoring | `src/shared/bots/cover.ts` (`evaluateCover`, `findCoverPoints`) | score vs a target; ring + polygon candidates; used by brain, host NPC brain, bot-sense |
| LOS / geometry | `hasLineOfSightDag`, `raycastFirst`, `shapecast`, `nodeAt` | static DAG; doors excluded |
| Threat / damage sensing | `sense.ts` (`SensedPawn` with `dist/yawTo/relYaw`, `SensedDamage` with `attacker/ageMs`), `visibleThreat` | 30 m, LOS; damage events available to the host brain |
| Per-bot GOAP ladder | `brain.ts` + `brains/base.json` policy | goals `survive, heal, defend, rearm, mission, idle`; actions `seekHealth, reload, takeCover, returnFireThreat, returnFireThreatOrdered, retreat, returnFireNamed`; orders `assault, heal, regroup` |
| Retreat | `brain.ts` attack loop (`retreatHp`, `retreatThreats`, `retreatEscapeM`) | solo, individual |
| Defend posture | `commands.ts` `defendHandler` | hold a point, engage nearest NPC within radius |
| Assault / hunt | `commands.ts` `huntHandler`, `assault` mission | pursue nearest outside NPC / named pawn |
| Teams | host `playerSpawns[].team`, `teamOf`, welcome `teams`, same-team respawn | team is a seat property; `team-a.json`/`team-b.json` exist |
| Per-seat brains | `probe/two-brain.ts` | each session owns its doctrine/policy; no module-global brain |
| Commander | `brains/commander-flank.json` (extends base) | **only a params/goal profile**; no squad-coordination code |
| Messaging | `t:"msg"` send, `mailbox.ts` | usable for leader orders |
| Fire control | `visibleThreat` nearest; aim settle (`FACE_SETTLE_MS`) | no sectors, priorities beyond nearest, ready state |
| Spacing | `doctrine.movement.teamSpreadM 1.2`, `teamQueueM 2` | no formation logic |
| Suppression | **none** | `underFire` = hp loss; bot ignores `laser` |

## 2. Doctrine → tree mapping

| Doctrine concept | Current state | Gap / proposed primitive |
|---|---|---|
| **Fire and maneuver** (one suppresses, one moves) | every bot runs the same policy; no role split | per-bot **tactical role** (support / assault / overwatch) assigned by a leader |
| **React to contact** | individual: `underFire` → takeCover/return fire | squad drill: all fire/cover → leader designates flank → support suppresses → assault bounds |
| **Break contact** | solo `retreat` below hp/threat thresholds | bounding withdrawal: support fires, assault bounds back, leapfrog; never straight-line retreat |
| **Assault a position** | `hunt`/`assault` pursues nearest | suppress → bound pairs → close; assault role + bounds |
| **Bounding overwatch** | none | hard constraint: a mover needs an **overwatcher with LOS to the threat**; pair state machine |
| **Buddy pairs** | none | pair assignment (support+maneuver), alternating move/fire |
| **Fire control** | nearest threat only | **sector of fire** per bot, priority (nearest / lowest hp / visible), **ready state** before fire |
| **Formations** | `teamSpreadM` only | wedge (moving), file (corridor), line (assault); slot offsets + spacing |
| **Command structure** | commander brain file only | leader orders over `msg`/mailbox; bots keep local initiative inside orders |
| **Concentration / surprise** | cover score only | position score = cover + **flank angle** (enemy `yaw` is in `PawnPose`) + spacing penalty |
| **Suppression** | none | sustained fire at the target's cover by the support element; add **incoming-fire fact** (parse `laser` frames) so the target's `underFire`/cover response is real |

The sample's "one element suppresses, the other moves — never everyone stationary, never everyone moving" is exactly a
**squad-level state machine + per-bot roles**, which the current per-bot GOAP cannot express by itself.

## 3. Design

### 3.1 Layer split (keep local initiative)

```
squad leader (brains/commander-* or in-process coordinator)
   → order { kind: react|break|assault|bound|suppress|formation|regroup,
             role: support|assault|overwatch, target, point, sector, slot }
      → per-bot tactics adapter (tactics.ts): accepts/limits the order
         → existing GOAP ladder + executors (cover, fire, reload, heal, retreat)
```

- The leader decides **roles, bounds, sectors, formation, flank**; the bot decides **how** (take cover, fire, reload) and
  keeps local initiative (`underFire`, hp, ammo) without a round trip — the hybrid the doctrine calls for.
- Two leader options: **(a) in-process coordinator** for the prototype (the harness already runs multiple sessions);
  **(b) a commander bot** over the existing `msg`/mailbox for live seats. Prototype (a), then (b).

### 3.2 Battle drills (state machine)

- **React to contact**: `threatVisible || incoming` → all bots fire/cover; leader picks the flank (position score below);
  assign support (base of fire) and assault (maneuver); support suppresses (`suppress` order) while assault bounds to
  the flank; on arrival, assault closes/clears; support shifts fire.
- **Break contact**: leader picks the next cover line behind the squad; support fires from cover; assault bounds back;
  leapfrog; bots never move without an overwatcher; stop when LOS broken / distance > X.
- **Assault**: suppress for T seconds → bounds in pairs (3–8 m, cover-to-cover) → close → clear; buddy pairs alternate.
- **Bounding overwatch** is the invariant under all three: a mover requires an overwatcher with LOS to the threat (and
  ammo); otherwise the mover holds. This single rule kills the "everyone rushes" look.

### 3.3 Fire control

- **Sectors**: divide the bearing around the threat (or the squad axis) across the fire team; each bot's target choice is
  constrained to its sector (± half-width), so eight bots do not all face one window.
- **Priority**: nearest visible, then lowest hp, then "most dangerous" — note the **enemy weapon is not exposed** in
  snapshots today; either add weapon to the pawn view or keep nearest/lowest-hp.
- **Ready state**: a short settle (aim/stop) after a new position before firing; `aim.ts` already has aim sigma and burst
  scheduling.

### 3.4 Suppression (the missing primitive)

- The host already broadcasts `LaserFrame` to clients that see the shooter (`fire.ts`); the bot lane does **not** parse it.
  Add a `laser`/`incoming` case to the bot world: a bolt whose ray passes near the bot (or ends near it) sets an
  `incoming` fact (age ≤ 1.5 s), and `underFire` becomes `hp drop || incoming`.
- The support element's `suppress` order = sustained fire at the target's last cover point for T seconds (ammo-bounded),
  re-acquiring on movement. This makes suppression a **behavior + a target-side fact**, not a hidden game stat.
- For NPCs (host brain), the same near-miss fact would need a host-side sensing change; until then suppression affects
  bot opponents only (fine for the PvP prototype; PvE suppression is cosmetic unless the NPC brain is extended).

### 3.5 Position scoring (concentration + surprise)

Extend the cover score with:

```
score(p) = cover(p, threat) + wFlank·|angleDiff(enemy.yaw, bearing(p → enemy))|/π
         − wSpread·max(0, minSpacing − nearestMate(p)) − wMove·pathCost
```

Enemy `yaw` is in `PawnPose`, so "prefer the flank the enemy's cover does not protect" is computable. The leader samples a
ring at 8–15 m around the threat, keeps points with LOS/cover, and picks the best flank + bound series.

### 3.6 Formations

- **Wedge** moving to contact: leader front, pairs at ±45°.
- **File** in corridors/doors: single file, min spacing; trigger from place width or doorway.
- **Line** on assault: abreast, spacing.
- Slots are leader-relative offsets; the tactics adapter converts a slot to a stand point and enforces `teamSpreadM`
  (raise to ~2 m for grenade spacing if desired).

### 3.7 Data and orders

- Tactics tunables in `doctrine.tactics` (bounds `minM/maxM`, suppress `seconds`, overwatch `losM`, sectors `count`,
  formation `spacingM`, flank weights) so `brains/` variants (aggressive/cautious, team-a/team-b) can differ without code.
- Orders as a typed message/command (`react`, `break`, `assault`, `bound`, `suppress`, `formation`, `regroup`) with
  `{role, target, point, sector, slot}`; delivered in-process (prototype) or via `msg`/mailbox (live).
- Claims stay per-bot; the leader's focus-fire order should use a per-bot claim key (`attack:<id>#<selfId>`) if mass fire
  on one target is wanted — the current `attack:<id>` claim serialises (prior squad report).

## 4. Prototype plan

| # | Task | Gate |
|---|---|---|
| **T0** | Primitives: overwatch LOS check, role/buddy assignment, sector assignment, formation slots, flank-aware position score, `incoming` fact from `laser`, spacing enforcement | unit tests; a 2-bot scripted contact proves the overwatch constraint |
| **T1** | React-to-contact + assault drill in `tactics.ts` + brain integration | 2v2 (or 4 NPC) bot-developer live run: contact → cover → flank → assault, no mover without overwatcher |
| **T2** | Break-contact + bounding overwatch | withdrawal with covering fire; zero straight-line retreats |
| **T3** | Leader orders (`msg`/in-process) + formations (wedge/file/line) | 4-bot squad follows formation and obeys role orders |
| **T4** | PvE validation vs the current solo baseline | metrics table (below), win rate and time-to-flank |
| **T5** | Human seat / PvP | hybrid initiative with a human in the squad |

## 5. Acceptance metrics

Per engagement, compare against today's solo bots: **contact-to-cover time**, **% of moves covered by an overwatcher**,
**time-to-flank**, **deaths while moving**, **spacing violations**, **suppression uptime**, **assault success**, **break-
contact survival**, **squad win rate**, and **friendly-fire incidents** (the host has no team-damage gate today, so this is a real risk).

## 6. Risks and open questions

1. **Suppression vs NPCs** needs a host-side near-miss/suppression fact; is that a game-mechanic decision the operator
   wants, or is suppression only for bot-vs-bot?
2. **Enemy weapon** is not in the pawn view; "most dangerous weapon first" needs a protocol addition or a proxy
   (nearest/lowest hp).
3. **Interest radius 192 m** makes all pawns visible — the bots are omniscient; squad tactics may look too good. Decide
   whether to add perception limits (LOS/place) for the tactical layer.
4. **Leader**: in-process coordinator vs a commander bot seat; the commander brain file is only a doctrine profile today.
5. **Squad size**: 8 (two fire teams of 4) vs the arena's seat/pad count and team pads; the spawn-pad team work is in
   place, so team-a/team-b squads are feasible.
6. **Human seats**: hybrids need the local-initiative rules to be explicit (what a human leader can override).

## 7. Sources

- **FM 3-21.8, The Infantry Rifle Platoon and Squad** (28 March 2007; supersedes FM 7-8), public release —
  <https://www.globalsecurity.org/military/library/policy/army/fm/3-21-8/index.html>
- FM 7-8 (1992) is the predecessor named by the manual; MCDP 1 (Warfighting) and MCTP 3-01A (Rifle Squad) are the USMC
  counterparts named in the sample report (the marines.mil PDF returned 403 on 2026-12-09, so they are cited from the
  sample, not re-verified here).
- The sample report's doctrine summary is the operational brief for this mapping; the tree evidence above is measured
  locally.

`verified locally` — every capability and file in §1, the policy goals/actions/orders, the teams/`teamOf` wiring, the
`laser` gap, the cover/LOS primitives. `documented externally` — FM 3-21.8 existence/supersession (index), the sample's
doctrine summary. `inferred` — the drill metrics, the suppression design, and the PvE/PvP split. 
