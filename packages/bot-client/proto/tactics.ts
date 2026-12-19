/**
 * Task 314 T0 — the fire-and-maneuver primitives: overwatch, roles/buddies,
 * sectors, formation slots, the flank-aware position score and the spacing check.
 *
 * Pure geometry/assignment over plain points: no session, no world mutation, no
 * clock, no randomness. The T1+ drills and the leader orders consume these.
 */
// ARCHITECTURE: standalone pure primitives (no imports from the brain besides the
//   shared LOS/eye constants): overwatchFor (a mate with LOS and ammo), assignRoles/
//   buddyPairs, sectorFor/inSector, formationSlots (wedge/file/line), flankScore
//   (cover + flank - spread - move) and spacingOk.
// Wiring: the T1 drills/the brain's leader (later); the T0 fixture
//   (`probe/tactics-check.ts`) and the coder migration. No session is mutated.
// Order: the overwatch check reads the shared LOS; the flank score reads the shared
//   EYE_HEIGHT and the caller's boxes; the tunables come from doctrine.tactics.
// Invariants: pure and deterministic (no Date.now/Math.random); every function
//   returns the same result for the same inputs; the mover is never its own
//   overwatcher; a mate with LOS but no ammo is not an overwatcher.
import { hasLineOfSight } from "../../../src/shared/hitscan.js";
import { EYE_HEIGHT } from "../../../src/shared/look.js";

/** A pawn-like point the primitives read. `ammo` is the mate's current magazine/fuel. */
export type TacticsPawn = {
  id: number;
  x: number;
  y: number;
  z: number;
  /** The enemy's facing (radians) for the flank term; absent means unknown (0). */
  yaw?: number;
  /** Whether the mate can still fire (the overwatch condition). */
  ammo?: number;
};

/** A floor point the leader samples (the flank score candidate). */
export type TacticsPoint = { x: number; y: number; z: number };

/** Bound boxes for the shared line-of-sight trace. */
export type TacticsBox = Parameters<typeof hasLineOfSight>[2];

/** The flank-score weights (the doctrine.tactics flank weights). */
export type FlankWeights = {
  flank: number;
  spread: number;
  move: number;
  minSpacingM: number;
};

/** The formation kinds the leader can order. */
export type FormationKind = "wedge" | "file" | "line";

/** One formation slot: an offset from the leader (the follower's stand point). */
export type FormationSlot = { index: number; x: number; y: number; z: number };

/** Shortest signed angle from `from` to `to` in (-pi, pi]; the flank/bearing helper. */
export function angleTo(from: number, to: number): number {
  let d = to - from;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d <= -Math.PI) d += Math.PI * 2;
  return d;
}

/** The eye point of a pawn (the shared EYE_HEIGHT above its feet). */
function eyeOf(pawn: { x: number; y: number; z: number }): { x: number; y: number; z: number } {
  return { x: pawn.x, y: pawn.y + EYE_HEIGHT, z: pawn.z };
}

/**
 * T0 overwatch: the best mate that can cover `mover` — it has LOS to the threat
 * (within `losM`) and ammo. The mover itself and ammo-less mates never qualify.
 * @post Returns the nearest qualifying mate (ties: the lower id), else undefined.
 *       The LOS is the shared trace from the mate's eye to the threat's eye.
 * @invariant The mover is never its own overwatcher and an ammo-less mate never
 *            qualifies (test: tactics_overwatch_on_off).
 * @see assignRoles
 */
export function overwatchFor(
  mover: TacticsPawn,
  threat: TacticsPawn | undefined,
  mates: readonly TacticsPawn[],
  boxes: TacticsBox,
  losM: number,
): TacticsPawn | undefined {
  if (threat === undefined) return undefined;
  let best: TacticsPawn | undefined;
  let bestD = losM;
  for (const mate of mates) {
    if (mate.id === mover.id) continue;
    if ((mate.ammo ?? 0) <= 0) continue;
    const d = Math.hypot(mate.x - threat.x, mate.z - threat.z);
    if (d > bestD) continue;
    if (!hasLineOfSight(eyeOf(mate), eyeOf(threat), boxes)) continue;
    best = mate;
    bestD = d;
  }
  return best;
}

/**
 * T0 roles: split the actors into a support base-of-fire, an assault element and
 * an overwatch (the first actor). `roles` maps actor id -> role.
 * @post Every actor gets exactly one role; with 1 actor it is overwatch; with 2
 *       it is overwatch + assault; with 3+ the first is overwatch, the second is
 *       support and the rest are assault. Pure order-preserving.
 * @invariant Every actor gets exactly one role and the order is preserved
 *            (test: tactics_roles_and_buddies).
 */
export function assignRoles(actors: readonly TacticsPawn[]): Map<number, "overwatch" | "support" | "assault"> {
  const roles = new Map<number, "overwatch" | "support" | "assault">();
  actors.forEach((actor, index) => {
    roles.set(actor.id, index === 0 ? "overwatch" : index === 1 && actors.length >= 3 ? "support" : "assault");
  });
  return roles;
}

/**
 * T0 buddies: pair the actors in order (the last unpaired when odd).
 * @post Deterministic adjacent pairs: [0,1], [2,3], ...; the odd tail is a single.
 * @invariant The pairs are adjacent and ordered, the odd tail a single
 *            (test: tactics_roles_and_buddies).
 */
export function buddyPairs(actors: readonly TacticsPawn[]): TacticsPawn[][] {
  const pairs: TacticsPawn[][] = [];
  for (let i = 0; i < actors.length; i += 2) pairs.push(actors.slice(i, i + 2));
  return pairs;
}

/**
 * T0 sectors: the center bearing for sector `index` of `count` across [0, 2pi),
 * rotated by `axis` (the leader's chosen squad axis).
 * @post `count <= 0` returns `axis`; the centers are evenly spaced and cover the
 *       full circle (the sector width is 2pi/count).
 * @invariant The centers are evenly spaced across the circle
 *            (test: tactics_sectors).
 */
export function sectorFor(index: number, count: number, axis = 0): number {
  if (count <= 0) return axis;
  return axis + (index / count) * Math.PI * 2;
}

/**
 * Whether a bearing falls inside the sector centered at `center` (± halfWidth).
 * @invariant A bearing within halfWidth of the center is inside
 *            (test: tactics_sectors).
 */
export function inSector(bearing: number, center: number, halfWidth: number): boolean {
  return Math.abs(angleTo(center, bearing)) <= halfWidth;
}

/**
 * T0 formations: the slots relative to the leader's facing for `kind` and
 * `spacing`. Wedge: the pairs at ±45° behind; file: single file behind; line:
 * abreast. The leader is not included (slots start at the first follower).
 * @post `wedge`/`file`/`line` return `actors-1` slots; the leader is at (0,0).
 * @invariant The slots are returned in index order with the leader excluded
 *            (test: tactics_formations).
 * @see FormationKind
 */
export function formationSlots(
  kind: FormationKind,
  leader: TacticsPawn,
  actors: number,
  spacing: number,
): FormationSlot[] {
  const yaw = leader.yaw ?? 0;
  const forward = { x: Math.sin(yaw), z: Math.cos(yaw) };
  const right = { x: Math.cos(yaw), z: -Math.sin(yaw) };
  const at = (index: number, fwd: number, side: number): FormationSlot => ({
    index,
    x: leader.x + forward.x * fwd + right.x * side,
    y: leader.y,
    z: leader.z + forward.z * fwd + right.z * side,
  });
  const slots: FormationSlot[] = [];
  for (let i = 1; i < actors; i += 1) {
    if (kind === "file") slots.push(at(i, -spacing * i, 0));
    else if (kind === "line") slots.push(at(i, 0, spacing * (i % 2 === 1 ? 1 : -1) * Math.ceil(i / 2)));
    else {
      const rank = Math.ceil(i / 2);
      const side = i % 2 === 1 ? 1 : -1;
      slots.push(at(i, -spacing * rank, side * spacing * rank));
    }
  }
  return slots;
}

/**
 * The cover term for a candidate: 1 when the threat's eye cannot see the point.
 * @invariant 1 only when the threat's eye cannot see the point
 *            (test: tactics_flank_score).
 */
export function coverScore(point: TacticsPoint, threat: TacticsPawn, boxes: TacticsBox): number {
  return hasLineOfSight(eyeOf(point), eyeOf(threat), boxes) ? 0 : 1;
}

/**
 * T0 flank-aware position score (the research §3.5):
 *   cover + wFlank * |angleTo(enemy.yaw, bearing(point -> enemy))| / pi
 *         - wSpread * max(0, minSpacing - nearestMate)
 *         - wMove * pathCost.
 * @post Higher is better; the flank term rewards a point off the enemy's facing;
 *       the spread term penalizes clustering; the move term is the caller's path.
 * @invariant The blind side scores above the front; cover, spread and move act as
 *            specified (test: tactics_flank_score).
 */
export function flankScore(
  point: TacticsPoint,
  threat: TacticsPawn,
  mates: readonly TacticsPawn[],
  boxes: TacticsBox,
  weights: FlankWeights,
  pathCost: number,
): number {
  const cover = coverScore(point, threat, boxes);
  // The bearing from the enemy to the point: directly in front of the enemy = 0,
  // its blind side/behind = pi (the flank term's maximum).
  const bearingToPoint = Math.atan2(point.x - threat.x, point.z - threat.z);
  const flank = Math.abs(angleTo(threat.yaw ?? 0, bearingToPoint)) / Math.PI;
  let nearest = Infinity;
  for (const mate of mates) nearest = Math.min(nearest, Math.hypot(mate.x - point.x, mate.z - point.z));
  const gap = Number.isFinite(nearest) ? Math.max(0, weights.minSpacingM - nearest) : 0;
  return cover + weights.flank * flank - weights.spread * gap - weights.move * pathCost;
}

/**
 * Whether every pair of the points is at least `minSpacing` apart (the spacing enforcement).
 * @invariant True only when every pair is at least minSpacing apart
 *            (test: tactics_spacing).
 */
export function spacingOk(points: readonly TacticsPoint[], minSpacing: number): boolean {
  for (let i = 0; i < points.length; i += 1) {
    for (let j = i + 1; j < points.length; j += 1) {
      if (Math.hypot(points[i]!.x - points[j]!.x, points[i]!.z - points[j]!.z) < minSpacing) return false;
    }
  }
  return true;
}
