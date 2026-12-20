/**
 * Task 314 T0 — the fire-and-maneuver primitives: overwatch, roles/buddies,
 * sectors, formation slots, the flank-aware position score and the spacing check.
 * Task 315 T1 adds the live react-to-contact decision and the assault bound step.
 *
 * Pure geometry/assignment over plain points: no session, no world mutation, no
 * clock, no randomness. The T1 live caller (`brain/steps.ts`) supplies the live
 * poses; the T0 fixture and the coder migration keep the primitive contract.
 */
// ARCHITECTURE: standalone pure primitives (no imports from the brain besides the
//   shared LOS/eye constants): overwatchFor (a mate with LOS and ammo), assignRoles/
//   buddyPairs, sectorFor/inSector, formationSlots (wedge/file/line), flankScore
//   (cover + flank - spread - move), spacingOk, and the T1 reactToContact/
//   pickFlank/boundPoint overlay.
// Wiring: the T1 live caller is proto/brain/steps.ts runAttack; the T0 fixture
//   (`probe/tactics-check.ts`) and the coder migration keep the primitive proof.
//   The live pump assumes a live mate has ammo (the client world has no mate ammo).
//   No session is mutated.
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
/** The one authoritative LOS: from/to are eye points; the caller may supply the DAG truth. */
export type TacticsLos = (from: TacticsPoint, to: TacticsPoint) => boolean;

/** The flank-score weights (the doctrine.tactics flank weights). */
export type FlankWeights = {
  flank: number;
  spread: number;
  move: number;
  minSpacingM: number;
};

/** The T1 role labels the live drill assigns. */
export type TacticsRole = "overwatch" | "support" | "assault";

/** The doctrine.tactics group (the live T1 reader; the schema stays brain-json.ts). */
export type TacticsTunables = {
  minM: number;
  maxM: number;
  suppressSeconds: number;
  overwatchLosM: number;
  sectorCount: number;
  formationSpacingM: number;
  flankWeight: number;
  spreadWeight: number;
  moveWeight: number;
  nextFireMs: number;
  hurtWindowMs: number;
  standoffLogMs: number;
  coverM: number;
};

/** One live react-to-contact result: the leader, roles, cover and the flank pick. */
export type TacticsContact = {
  leaderId: number;
  threatId: number;
  actors: TacticsPawn[];
  roles: Map<number, TacticsRole>;
  /** The actor the T1 rule uses as the base of fire (LOS + ammo); undefined when none. */
  overwatchId: number | undefined;
  /** The T0 overwatchFor result per actor (mover id -> covering mate id). */
  overwatchers: Map<number, number | undefined>;
  /** The leader's flank pick on the T0 ring, if one free point exists. */
  flank: (TacticsPoint & { score: number }) | undefined;
  leaderLos: boolean;
  anyLos: boolean;
  contact: boolean;
  underFire: boolean;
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
  los?: TacticsLos,
): TacticsPawn | undefined {
  if (threat === undefined) return undefined;
  const losFn = los ?? ((from: TacticsPoint, to: TacticsPoint): boolean => hasLineOfSight(from, to, boxes));
  let best: TacticsPawn | undefined;
  let bestD = losM;
  for (const mate of mates) {
    if (mate.id === mover.id) continue;
    if ((mate.ammo ?? 0) <= 0) continue;
    const d = Math.hypot(mate.x - threat.x, mate.z - threat.z);
    if (d > bestD) continue;
    if (!losFn(eyeOf(mate), eyeOf(threat))) continue;
    best = mate;
    bestD = d;
  }
  return best;
}

/**
 * T1 react-to-contact: the leader, roles, overwatch coverage and the flank pick.
 * The actor with the best LOS+ammo within `overwatchLosM` is the base of fire (leader
 * preferred); the remaining actor order gives support then assault. Contact is a
 * valid base of fire or `underFire`; a visible threat beyond the overwatch range is
 * pre-contact approach. This is the live caller the T0 left for the T1.
 * @post Two actors -> overwatch + assault; 3+ -> overwatch + support + assault.
 *       No valid LOS+ammo actor -> the T0 order labels, no actual overwatch, so
 *       the movers hold (the no-mover rule). The leader picks the flank on the T0 ring.
 */
export function reactToContact(
  actors: readonly TacticsPawn[],
  threat: TacticsPawn,
  boxes: TacticsBox,
  tunables: TacticsTunables,
  opts: {
    leaderId?: number;
    underFire?: boolean;
    pointOk?: (point: TacticsPoint) => boolean;
    los?: TacticsLos;
  } = {},
): TacticsContact | undefined {
  const sorted = [...actors].filter((actor) => Number.isFinite(actor.id)).sort((a, b) => a.id - b.id);
  if (sorted.length < 2) return undefined;
  const losFn = opts.los ?? ((from: TacticsPoint, to: TacticsPoint): boolean => hasLineOfSight(from, to, boxes));
  const leader = sorted.find((actor) => actor.id === opts.leaderId) ?? sorted[0]!;
  const threatEye = eyeOf(threat);
  const leaderLos = losFn(eyeOf(leader), threatEye);
  const anyLos = sorted.some((actor) => losFn(eyeOf(actor), threatEye));
  const underFire = opts.underFire === true;
  // A base of fire needs LOS AND ammo AND to be within the T0 overwatch range.
  // Without the range the role label claimed an overwatcher that overwatchFor
  // correctly rejects (the first 315 live run: 15 such mismatches, all holding).
  const qualified = sorted
    .filter((actor) => (actor.ammo ?? 0) > 0
      && Math.hypot(actor.x - threat.x, actor.z - threat.z) <= tunables.overwatchLosM
      && losFn(eyeOf(actor), threatEye))
    .sort((a, b) => Math.hypot(a.x - threat.x, a.z - threat.z) - Math.hypot(b.x - threat.x, b.z - threat.z) || a.id - b.id);
  // Contact is a valid base of fire, or incoming fire. A visible threat beyond
  // the overwatch range is pre-contact approach (the existing attack closes).
  const contact = qualified.length > 0 || underFire;
  if (!contact) return undefined;

  const overwatch = qualified.find((actor) => actor.id === leader.id) ?? qualified[0];
  const roles = new Map<number, TacticsRole>();
  if (overwatch !== undefined) {
    roles.set(overwatch.id, "overwatch");
    const rest = sorted.filter((actor) => actor.id !== overwatch.id);
    rest.forEach((actor, index) => roles.set(actor.id, index === 0 && sorted.length >= 3 ? "support" : "assault"));
  } else {
    for (const [id, role] of assignRoles(sorted)) roles.set(id, role);
  }
  const overwatchers = new Map<number, number | undefined>();
  for (const actor of sorted) overwatchers.set(actor.id, overwatchFor(actor, threat, sorted, boxes, tunables.overwatchLosM, losFn)?.id);
  const flank = pickFlank(
    leader,
    threat,
    sorted,
    boxes,
    { flank: tunables.flankWeight, spread: tunables.spreadWeight, move: tunables.moveWeight, minSpacingM: tunables.formationSpacingM },
    tunables,
    opts.pointOk,
    losFn,
  );
  return {
    leaderId: leader.id,
    threatId: threat.id,
    actors: sorted,
    roles,
    overwatchId: overwatch?.id,
    overwatchers,
    flank,
    leaderLos,
    anyLos,
    contact,
    underFire,
  };
}

/**
 * T1 leader's flank pick: sample the ring around the threat (8–15 m, clamped to
 * minM/maxM) over `sectorCount * 2` bearings and keep the best T0 flank score.
 * @post A free point (when `pointOk` is given) with the highest flankScore; higher
 *       is better. The enemy yaw uses the T0 angle convention.
 */
export function pickFlank(
  leader: TacticsPawn,
  threat: TacticsPawn,
  mates: readonly TacticsPawn[],
  boxes: TacticsBox,
  weights: FlankWeights,
  tunables: Pick<TacticsTunables, "minM" | "maxM" | "sectorCount">,
  pointOk?: (point: TacticsPoint) => boolean,
  los?: TacticsLos,
): (TacticsPoint & { score: number }) | undefined {
  const losFn = los ?? ((from: TacticsPoint, to: TacticsPoint): boolean => hasLineOfSight(from, to, boxes));
  const maxD = Math.max(tunables.minM, tunables.maxM);
  const lo = Math.min(maxD, Math.max(tunables.minM, 8));
  const hi = Math.max(lo, Math.min(maxD, 15));
  const distances = lo === hi ? [lo] : [lo, (lo + hi) / 2, hi];
  const samples = Math.max(1, Math.round(tunables.sectorCount)) * 2;
  let best: (TacticsPoint & { score: number }) | undefined;
  for (const distance of distances) {
    for (let i = 0; i < samples; i += 1) {
      const angle = (i / samples) * Math.PI * 2;
      const point: TacticsPoint = {
        x: threat.x + Math.sin(angle) * distance,
        y: threat.y,
        z: threat.z + Math.cos(angle) * distance,
      };
      if (pointOk !== undefined && !pointOk(point)) continue;
      const score = flankScore(
        point,
        threat,
        mates,
        boxes,
        weights,
        Math.hypot(point.x - leader.x, point.z - leader.z),
        losFn,
      );
      if (best === undefined || score > best.score) best = { ...point, score };
    }
  }
  return best;
}

/**
 * T1 assault bound: the next point toward the leader's flank, 3–8 m (the final
 * bound reaches the flank). The point is chosen for cover/flank with `flankScore`.
 * The caller's `pointOk` filters walls; the caller re-checks the overwatcher.
 * @post The returned point is no farther than maxStepM from `from` (unless the
 *       final point is the flank itself) and has `covered` = the threat cannot see it.
 */
export function boundPoint(
  from: TacticsPawn,
  flank: TacticsPoint,
  threat: TacticsPawn,
  mates: readonly TacticsPawn[],
  boxes: TacticsBox,
  weights: FlankWeights,
  opts: {
    minStepM?: number;
    maxStepM?: number;
    pointOk?: (point: TacticsPoint) => boolean;
    los?: TacticsLos;
  } = {},
): (TacticsPoint & { covered: boolean; score: number }) | undefined {
  const losFn = opts.los ?? ((from: TacticsPoint, to: TacticsPoint): boolean => hasLineOfSight(from, to, boxes));
  const dx = flank.x - from.x;
  const dz = flank.z - from.z;
  const remaining = Math.hypot(dx, dz);
  if (remaining < 1e-6) {
    return { x: flank.x, y: flank.y, z: flank.z, covered: coverScore(flank, threat, boxes, losFn) === 1, score: 0 };
  }
  const maxStep = opts.maxStepM ?? 8;
  const minStep = opts.minStepM ?? 3;
  const step = remaining <= maxStep ? remaining : Math.max(minStep, maxStep);
  const baseYaw = Math.atan2(dx, dz);
  // The final bound goes to the flank itself; earlier bounds sample small offsets
  // around the bearing so a cover point beside the line can win.
  const offsets = remaining <= maxStep ? [0] : [0, 0.35, -0.35, 0.7, -0.7, 1.05, -1.05];
  let best: (TacticsPoint & { covered: boolean; score: number }) | undefined;
  for (const offset of offsets) {
    const yaw = baseYaw + offset;
    const point: TacticsPoint = {
      x: from.x + Math.sin(yaw) * step,
      y: from.y,
      z: from.z + Math.cos(yaw) * step,
    };
    if (opts.pointOk !== undefined && !opts.pointOk(point)) continue;
    const score = flankScore(point, threat, mates, boxes, weights, step, losFn);
    if (best === undefined || score > best.score) {
      best = { ...point, covered: coverScore(point, threat, boxes, losFn) === 1, score };
    }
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
export function coverScore(point: TacticsPoint, threat: TacticsPawn, boxes: TacticsBox, los?: TacticsLos): number {
  const losFn = los ?? ((from: TacticsPoint, to: TacticsPoint): boolean => hasLineOfSight(from, to, boxes));
  return losFn(eyeOf(point), eyeOf(threat)) ? 0 : 1;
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
  los?: TacticsLos,
): number {
  const cover = coverScore(point, threat, boxes, los);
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
