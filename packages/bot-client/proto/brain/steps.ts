/**
 * Task 332 R4 — the steps layer: the action-id -> step adapters and the attack pursuer.
 *
 * The thin step adapters (goTo/crossPortal/standAt/standAlt/ride/rideTo/goToDoor/unlock/
 * pickup/seekHealth/reload/takeCover/retreat/returnFire) and the R3 attack pursuit/retreat
 * state machine. Movement goes through Navigate; the module does not choose stands, doors
 * or routes.
 */
// ARCHITECTURE: the step adapters (targetFor/bind/STEP_BINDERS/begin, the returnFire
//   adapter) and the attack/pursuit helpers (wallAhead/interceptPoint/planPursuit/
//   planToPoint/clampClearEnd/runAttack); the nav service owns movement, the runtime owns the
//   step lifecycle, the brain owns the mission loop.
// Wiring: brain.ts builds one StepBinding per run (createStepBinding) with the Navigator and
//   the alternative-stand target; the loop calls begin(id); the attack helpers are exported for
//   the brain's tests; the runtime wraps the Running a binder returns.
// Order: targetFor -> bind -> STEP_BINDERS -> begin; the runAttack/returnFire path calls
//   planPursuit/planToPoint -> createBotFollower; the attack ticks at 1000/INPUT_HZ with the
//   passed `now` and reads the T0 tunables through D.tactics.*/policy.params. The T1 live
//   caller computes reactToContact each tick, emits TACTICS react/overwatch/suppress/bound/
//   hold, and gates the assault's forward bound on the overwatchFor result; the base-of-fire
//   cover/peek/pursuit stays ungated (the scoped gate after the 312 regression). 312b adds
//   the cover-fire tempo/trigger: coverProactive (the experiment), the nearest-hostile cover
//   point with the far/unreachable guard, and the existing coverPoint reuse. The
//   target-not-visible base-of-fire no-LOS cover hold was removed (374 fix).
//   The mate-ammo fact is not in the client world; the live pump assumes a mate is loaded.
// Invariants: each plan-step kind has one binder (test: plan_step_map_covers_every_kind);
//   the attack clock is the passed `now` and the tick is the fixed INPUT_HZ
//   (test: tactics_attack_clock_and_tunables); a step's kind/arg are set by its binder,
//   never re-parsed from the id; the step adapters choose no stand/door/route (the shared
//   standAlt is the only alternative action); no Math.random/Date.now additions (the brain's
//   clock is passed in).
import type { BrainOptions } from "../brain.js";
import type { BotSession } from "../connection.js";
import { DEFAULT_DOCTRINE, coverStanceOf, doorSignature, hostiles, nearestCoverPoint, setCoverStance, shutDoorBoxes, type BrainDoctrine } from "../brain-json.js";
import { INPUT_HZ } from "../../../../src/shared/look.js";
import type { Navigator, NavTarget } from "../nav/service.js";
import type { Running, Triple } from "../nav/types.js";
import { EYE_HEIGHT } from "../../../../src/shared/look.js";
import { MOVE_SPEED } from "../../../../src/shared/movements.js";

export { shutDoorBoxes };
import type { Pose } from "../../../../src/shared/nav/follow.js";
import { createBotFollower } from "../nav/follow.js";
import { createNavCache } from "../../../../src/shared/nav/legs.js";
import { planPath } from "../../../../src/shared/nav/path.js";
import type { Grid } from "../../../../src/shared/nav/grid.js";
import { capsuleOverlapsAabb } from "../../../../src/shared/pickups.js";
import { hasLineOfSightDag } from "../../../../src/shared/hitscan.js";
import { nearestCover } from "../../../../src/shared/bots/cover.js";
import {
  APPROACH_GRID_CELL,
  bakedRegions,
  collisionBoxes,
  doorGate,
  gridFor,
  navView,
  otherPawns,
  placeY,
  pursuitStalled,
  standFree,
  triple,
} from "../nav/move.js";
import {
  boundPoint,
  reactToContact,
  type TacticsPawn,
  type TacticsRole,
} from "../tactics.js";

/** Walk speed the follower's inputs produce: `wishTo`/`moveIntent` scale 1 at the host's MOVE_SPEED. */
const PURSUE_SPEED = MOVE_SPEED;

/**
 * Is a box within `dist` of the short segment ahead? A 2D slab test against the
 * pawn's radius, restricted to boxes that overlap the body's y range. The
 * direct-steering attack paths use it to slide along a wall.
 * @internal Exported for test/bot-brain-team.test.ts.
 * @post The segment/box overlap is tested in XZ after the radius expansion, and
 *       boxes outside the body's y range are ignored.
 * @why 247: the straight fallback and the cover hold walked perpendicular into
 *      a wall; the walk class fell 6→1 with the slide (a sub-guard, not the
 *      outside-combat fix).
 */
export function wallAhead(session: BotSession, at: { x: number; y: number; z: number }, yaw: number, dist: number): boolean {
  const dx = Math.sin(yaw) * dist;
  const dz = Math.cos(yaw) * dist;
  const r = session.world.pawnRadius;
  const y0 = at.y;
  const y1 = at.y + session.world.pawnHeight;
  for (const box of session.world.aabbs) {
    if (box.maxY !== undefined && box.maxY <= y0 + 0.05) continue;
    if (box.minY !== undefined && box.minY >= y1) continue;
    const minX = box.minX - r;
    const maxX = box.maxX + r;
    const minZ = box.minZ - r;
    const maxZ = box.maxZ + r;
    let t0 = 0;
    let t1 = 1;
    const p = [-dx, dx, -dz, dz];
    const q = [at.x - minX, maxX - at.x, at.z - minZ, maxZ - at.z];
    let hit = true;
    for (let i = 0; i < 4; i += 1) {
      const pi = p[i]!;
      const qi = q[i]!;
      if (pi === 0) {
        if (qi < 0) { hit = false; break; }
        continue;
      }
      const t = qi / pi;
      if (pi < 0) {
        if (t > t1) { hit = false; break; }
        if (t > t0) t0 = t;
      } else {
        if (t < t0) { hit = false; break; }
        if (t < t1) t1 = t;
      }
    }
    if (hit) return true;
  }
  return false;
}

/** The last finished door step, for the crossing guard. */

export function playerOnSegment(
  from: { x: number; y: number; z: number },
  to: { x: number; y: number; z: number },
  player: { x: number; y: number; z: number },
  radius: number,
  height: number,
): boolean {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dz = to.z - from.z;
  const len = dx * dx + dy * dy + dz * dz;
  if (!(len > 0)) return false;
  const t = Math.max(0, Math.min(1, ((player.x - from.x) * dx + (player.y - from.y) * dy + (player.z - from.z) * dz) / len));
  const x = from.x + dx * t;
  const y = from.y + dy * t;
  const z = from.z + dz * t;
  if (y < player.y - 0.05 || y > player.y + height + 0.05) return false;
  return Math.hypot(x - player.x, z - player.z) <= radius + 0.05;
}

/**
 * 376: the cover trigger's exposure fact — any hostile with a DAG sight line to
 * the self at the low self/hostile eye heights. Kept as one exported helper so
 * the live attack and the 377 truth probe read the same predicate.
 */
export function exposedTo(
  session: BotSession,
  me: { x: number; y: number; z: number },
  enemies?: ReadonlySet<number>,
  dag = session.world.spatialDag(),
  dynamic = shutDoorBoxes(session),
): boolean {
  const eye = { x: me.x, y: me.y + EYE_HEIGHT, z: me.z };
  // 387: the user's rule — ANY opposing bot (the target included) with LOS
  // triggers the cover (the 376 rule restored).
  // 461: the 460 proto copy dropped the 455 no-DAG guard; keep the canonical call, type-only.
  return hostiles(session, enemies).some((pawn) => hasLineOfSightDag(dag!, eye, {
    x: pawn.x,
    y: pawn.y + EYE_HEIGHT,
    z: pawn.z,
  }, dynamic));
}


/**
 * Intercept point for a target moving at `velocity`, from `pose` at `speed`.
 * @post The point is ahead of the target along its velocity; the path stays 2D.
 * @why The velocity is a two-pose difference, so a snapshot jump can read as
 *      30 m/s; cap it at the walker's speed or the intercept leaves the graph.

 * Intercept point for a target moving at `velocity`, from `pose` at `speed`.
 * @post The point is ahead of the target along its velocity; the path stays 2D.
 * @why The velocity is a two-pose difference, so a snapshot jump can read as
 *      30 m/s; cap it at the walker's speed or the intercept leaves the graph.
 */
export function interceptPoint(
  pose: { x: number; z: number },
  target: { x: number; z: number },
  velocity: { x: number; z: number },
  speed: number,
  leadM: number,
): { x: number; z: number } {
  const moving = Math.hypot(velocity.x, velocity.z);
  const k = moving > speed ? speed / moving : 1;
  const dir = moving > 1e-6 ? { x: (velocity.x * k) / moving, z: (velocity.z * k) / moving } : { x: 0, z: 0 };
  let t = Math.hypot(target.x - pose.x, target.z - pose.z) / speed;
  let x = target.x;
  let z = target.z;
  for (let i = 0; i < 3; i += 1) {
    const lead = Math.min(moving * t, leadM);
    x = target.x + dir.x * lead;
    z = target.z + dir.z * lead;
    t = Math.hypot(x - pose.x, z - pose.z) / speed;
  }
  return { x, z };
}


/**
 * Trim a planned polyline at the last point whose capsule clears every box and
 * shut door leaf by the 281 walk margin.
 * @why 283: the pursuit intercept / retreat point can sit on or beyond a face, so
 *      the follower is commanded across it (the 281 after's `pursue` slam had
 *      `wish=0.07,1.00 dot=1.00`); the grid's cell margin cannot stop the goal.
 *      Keep the last clear point and let the attack re-plan from there.
 * @post The first point is clear at `pawnRadius + clearance`; when it is not,
 *       the clamp returns undefined and logs `clear=0` (the caller holds/re-picks).
 *       The end is trimmed to the last clear point.
 * @internal Exported for test/bot-brain-team.test.ts.
 * @invariant The clamp keeps a clear first point and trims only the end
 *            (test: clampClearEnd_trims_the_end_at_a_wall).
 * @invariant A blocked first point returns no plan, never the original list
 *            (the 396 proto invariant; the production test follows the coder migration).
 */
export function clampClearEnd(
  session: BotSession,
  points: readonly Triple[],
  trace: ((line: string) => void) | undefined,
  clearance: number,
): Triple[] | undefined {
  if (points.length === 0) return [];
  const radius = session.world.pawnRadius + clearance;
  const height = session.world.pawnHeight;
  const boxes = [
    ...session.world.aabbs.map((b) => ({ minX: b.minX, maxX: b.maxX, minY: b.minY ?? 0, maxY: b.maxY ?? 0, minZ: b.minZ, maxZ: b.maxZ })),
    ...shutDoorBoxes(session),
  ];
  const clear = (p: Triple): boolean => {
    for (const box of boxes) {
      if (box.maxY <= p[1] + 0.05 || box.minY >= p[1] + height) continue;
      if (capsuleOverlapsAabb(p[0], p[1], p[2], radius, height, box)) return false;
    }
    return true;
  };
  const me = session.world.self();
  const seat = me?.id ?? "?";
  if (!clear(points[0]!)) {
    trace?.(`CLAMP seat=${seat} n=${points.length}->${points.length} at=${points[0]![0].toFixed(2)},${points[0]![2].toFixed(2)} clear=0`);
    return undefined;
  }
  if (points.length === 1) return [...points];
  let kept = points.length;
  while (kept > 1 && !clear(points[kept - 1]!)) kept -= 1;
  if (kept < points.length) {
    const end = points[kept - 1]!;
    trace?.(`CLAMP seat=${seat} n=${points.length}->${kept} at=${end[0].toFixed(2)},${end[2].toFixed(2)} clear=1`);
  }
  return points.slice(0, kept);
}

/**
 * Plan a pursuit walk to the target's intercept point.
 * @post The intercept is ahead of the live target; the plan is 2D (the target's y is kept).
 * @why The polyline can detour around geometry the straight line cannot, and the
 *      intercept shortens the chase; the straight line stays the fallback.
 */
export function planPursuit(
  session: BotSession,
  pose: Pose,
  target: { x: number; y: number; z: number },
  velocity: { x: number; z: number },
  cache: ReturnType<typeof createNavCache>,
  pursuit: BrainDoctrine["pursuit"],
  trace: ((line: string) => void) | undefined,
  clearance: number,
): { points: Triple[]; grid: Grid; intercept: { x: number; z: number } } | undefined {
  const graph = session.world.sceneGraph();
  if (!graph) return undefined;
  const intercept = interceptPoint(pose, target, velocity, PURSUE_SPEED, pursuit.leadM);
  const plan = planPath(graph, pose, { x: intercept.x, y: target.y, z: intercept.z }, doorGate(session), {
    view: navView(session, new Set()),
    cache,
    regions: bakedRegions(session),
    clearance,
  });
  if (!plan.ok) return undefined;
  const points = clampClearEnd(session, plan.points.map(triple), trace, clearance);
  if (points === undefined) return undefined;
  return { points, grid: gridFor(session, graph, points, new Set(), placeY(graph, pose), trace, APPROACH_GRID_CELL, clearance), intercept };
}

/**
 * Plan a walk to one point and return its points/grid for `createBotFollower`.
 * @why Task 177: the retreat picks one escape/cover point and walks it once;
 *      this is `planPursuit`'s `planPath` → `createBotFollower` shape without the
 *      interception prediction.
 */
export function planToPoint(
  session: BotSession,
  pose: Pose,
  point: { x: number; z: number; y?: number },
  cache: ReturnType<typeof createNavCache>,
  trace: ((line: string) => void) | undefined,
  clearance: number,
): { points: Triple[]; grid: Grid } | undefined {
  const graph = session.world.sceneGraph();
  if (!graph) return undefined;
  const plan = planPath(graph, pose, { x: point.x, y: point.y ?? pose.y, z: point.z }, doorGate(session), {
    view: navView(session, new Set()),
    cache,
    regions: bakedRegions(session),
    clearance,
  });
  if (!plan.ok) return undefined;
  const points = clampClearEnd(session, plan.points.map(triple), trace, clearance);
  if (points === undefined) return undefined;
  return { points, grid: gridFor(session, graph, points, new Set(), placeY(graph, pose), trace, APPROACH_GRID_CELL, clearance) };
}

/** How long a timed-out/failed cover point is skipped by the 390 re-pick. */
const COVER_REJECT_MS = 20_000;

/** The 390: cover points that timed out or failed to plan, by session. */
const coverRejections = new WeakMap<BotSession, Map<string, number>>();

const coverPointKey = (x: number, z: number): string => `${x.toFixed(2)},${z.toFixed(2)}`;

function activeCoverRejections(session: BotSession, now: number): Map<string, number> {
  let map = coverRejections.get(session);
  if (map === undefined) {
    map = new Map();
    coverRejections.set(session, map);
  }
  for (const [key, at] of map) if (now - at >= COVER_REJECT_MS) map.delete(key);
  return map;
}

/**
 * 390: the holdable self-centric cover, skipping covers that just timed out or
 * failed to plan. The 386/388 selector stays the primary; this only scans the
 * same 2-10 m ring for the next holdable/occluded point when the primary is on
 * cooldown. A rejected point is not reused until the cooldown expires.
 */
function pickHoldableCover(
  session: BotSession,
  threat: { x: number; y: number; z: number },
  eye: { x: number; y: number; z: number },
  threatEye: { x: number; y: number; z: number },
  los: (from: { x: number; y: number; z: number }, to: { x: number; y: number; z: number }) => boolean,
  now: number,
): { x: number; y: number; z: number } | undefined {
  const primary = nearestCoverPoint(session, threat, eye, threatEye, los);
  const rejections = activeCoverRejections(session, now);
  if (primary !== undefined && !rejections.has(coverPointKey(primary.x, primary.z))) return primary;
  const self = session.world.self();
  if (!self) return undefined;
  // The 388 holdable filter: the candidate capsule must not overlap a wall or
  // a shut-door box, and it must be on a place. Scan the same ring as the 386
  // selector so a rejected primary has an alternative.
  const boxes = [...session.world.aabbs, ...shutDoorBoxes(session)].map((box) => ({
    minX: box.minX,
    maxX: box.maxX,
    minY: box.minY ?? 0,
    maxY: box.maxY ?? 0,
    minZ: box.minZ,
    maxZ: box.maxZ,
  }));
  let best: { x: number; y: number; z: number } | undefined;
  let bestD = 12;
  for (let step = 0; step < 16; step += 1) {
    const angle = (step / 16) * Math.PI * 2;
    for (const dist of [2, 4, 6, 8, 10]) {
      const point = { x: self.x + Math.sin(angle) * dist, y: self.y, z: self.z + Math.cos(angle) * dist };
      const d = Math.hypot(point.x - self.x, point.z - self.z);
      if (d >= bestD) continue;
      if (!session.world.placeOf(point)) continue;
      if (rejections.has(coverPointKey(point.x, point.z))) continue;
      if (boxes.some((box) => capsuleOverlapsAabb(point.x, point.y, point.z, session.world.pawnRadius, session.world.pawnHeight, box))) continue;
      const pointEye = { x: point.x, y: point.y + EYE_HEIGHT, z: point.z };
      if (los(pointEye, threatEye)) continue;
      best = point;
      bestD = d;
      break;
    }
  }
  return best;
}

/**
 * Shoot a named pawn until its health frame says dead, it disappears, the bot
 * runs out of ammo or dies, or the deadline passes.
 * @post Returns 0 on dead, 2 on refused/lost/no_ammo/died/no_dag/retreat, 3 on
 *       timeout; no shot whose eye-to-target corridor contains a friend or the
 *       operator. The retreat plans one cover/away point and holds when none plans.
 * @invariant The refusal is the self and the operator only; a roster foe reaches
 *            the planner (test: a_roster_foe_is_not_refused_by_the_old_player_guard).
 */
export async function runAttack(session: BotSession, targetId: number, opts: BrainOptions = {}): Promise<number> {
  const clock = opts.now ?? Date.now;
  const log = opts.log ?? (() => {});
  const self = session.world.self();
  if (!self) return 2;
  // 305: the no-fire set is the self and the operator only. The old
  // `playerIds().has(targetId)` guard refused every roster pawn — the bot foes
  // included — because the host's `players` frame is the whole roster, not the
  // humans (304 finding). A friend is kept out by the enemies set / the
  // `assault: not-a-hostile` guard, not by this backstop.
  if (targetId === self.id || (opts.operatorId !== undefined && targetId === opts.operatorId)) {
    log(`attack: refused why=${targetId === self.id ? "self" : "operator"}`);
    return 2;
  }
  if (!session.world.others().some((pawn) => pawn.id === targetId)) {
    log("attack: lost");
    return 2;
  }
  const dag = session.world.spatialDag();
  if (!dag) {
    log("attack: no_dag");
    return 2;
  }
  const initial = session.world.healthOf(targetId);
  if (initial?.dead === true) {
    log("attack: dead");
    return 0;
  }
  if (!session.world.weapon() || session.world.ammo() <= 0) {
    log("attack: no_ammo");
    return 2;
  }
  const deadline = clock() + (opts.timeoutMs ?? 60_000);
  const D = opts.doctrine ?? DEFAULT_DOCTRINE;
  /** 247 instrumentation: the attack movement source (plan=1 is a planned path). */
  let lastAttackPhase = "";
  const attackLine = (phase: string, plan: number, range: number, los: boolean): void => {
    if (phase === lastAttackPhase) return;
    lastAttackPhase = phase;
    const me = session.world.self();
    log(`ATTACK seat=${me?.id ?? "?"} phase=${phase} target=${targetId} range=${range.toFixed(1)} los=${los ? 1 : 0} plan=${plan} at=${me ? `${me.x.toFixed(2)},${me.z.toFixed(2)}` : "?"}`);
  };
  const STANDOFF_LOG_MS = D.tactics.standoffLogMs;
  /** Non-player pawns within `radius` of `me`. */
  const threatsNear = (me: { x: number; z: number }, radius: number): number => {
    // Interim teams: every player is friendly, every NPC is the enemy. The
    // future two-team model replaces this with a team id (see the report); until
    // then a teammate must not count as a threat.
    let count = 0;
    for (const pawn of session.world.others()) {
      if (session.world.playerIds().has(pawn.id)) continue;
      if (Math.hypot(pawn.x - me.x, pawn.z - me.z) <= radius) count += 1;
    }
    return count;
  };
  /**
   * Back away from the threat centroid (or `fallback` when none is near) until the
   * nearest threat is out of range, the retreat cap passes, or the deadline does.
   * @why Cover first, then one planned away point: the cover is the retreat's real
   *      goal, and one plan avoids the 176 250 ms replan loop. When no candidate
   *      plans, the pawn holds instead of steering blindly into a wall.
   */
  const retreatFrom = async (me: { x: number; y: number; z: number }, fallback: { x: number; y: number; z: number }, until: number): Promise<void> => {
    const graph = session.world.sceneGraph();
    // Interim teams: the players are friendly, the NPCs are the enemy. The
    // threat centroid, the nearest-threat exit and the cover attacker are the
    // enemy NPCs only; a teammate never counts. The future two-team model
    // replaces this with a team id.
    let sumX = 0;
    let sumZ = 0;
    let count = 0;
    let nearestEnemy: { x: number; y: number; z: number } | undefined;
    let enemyD = Infinity;
    for (const pawn of session.world.others()) {
      if (session.world.playerIds().has(pawn.id)) continue;
      const d = Math.hypot(pawn.x - me.x, pawn.z - me.z);
      if (d <= D.attack.retreatThreatM) {
        sumX += pawn.x;
        sumZ += pawn.z;
        count += 1;
      }
      if (d < enemyD) {
        enemyD = d;
        nearestEnemy = { x: pawn.x, y: pawn.y, z: pawn.z };
      }
    }
    const from = count > 0 ? { x: sumX / count, z: sumZ / count } : fallback;
    const attacker = nearestEnemy ?? fallback;
    const away = Math.atan2(me.x - from.x, me.z - from.z);
    const pose = (): Pose => {
      const self = session.world.self();
      return { x: self?.x ?? me.x, y: self?.y ?? me.y, z: self?.z ?? me.z, vx: 0, vz: 0, yaw: self?.yaw ?? 0 };
    };
    // Cover first: a spot the attacker cannot see is the retreat's real goal.
    const cover = dag && graph
      ? nearestCover(dag, graph, { x: me.x, y: me.y, z: me.z }, attacker, { dynamic: shutDoorBoxes(session) })
      : undefined;
    const candidates: Array<{ x: number; z: number; kind: "cover" | "away" }> = [];
    if (cover) {
      candidates.push({ x: cover.x, z: cover.z, kind: "cover" });
      log(`attack: retreat cover attacker=${attacker.x.toFixed(2)},${attacker.z.toFixed(2)} to=${cover.x.toFixed(2)},${cover.z.toFixed(2)}`);
    } else {
      log("attack: retreat cover none");
    }
    for (const distance of [D.attack.retreatEscapeM, 14, 10, 6]) {
      for (const side of [0, 0.5, -0.5]) {
        const a = away + side;
        candidates.push({ x: me.x + Math.sin(a) * distance, z: me.z + Math.cos(a) * distance, kind: "away" });
      }
    }
    interface RetreatPlan { follower: ReturnType<typeof createBotFollower>; point: { x: number; z: number }; kind: "cover" | "away" }
    const cache = createNavCache();
    const tried = new Set<string>();
    let plan: RetreatPlan | undefined;
    const choose = (): boolean => {
      for (const c of candidates) {
        const key = `${c.x.toFixed(2)},${c.z.toFixed(2)}`;
        if (tried.has(key)) continue;
        tried.add(key);
        const planned = planToPoint(session, pose(), c, cache, log, D.movement.walkClearanceM);
        if (!planned) {
          if (c.kind === "cover") log(`attack: retreat cover unreachable to=${c.x.toFixed(2)},${c.z.toFixed(2)}`);
          continue;
        }
        plan = {
          follower: createBotFollower(planned.points, planned.grid, { radius: session.world.pawnRadius, height: session.world.pawnHeight, boxes: collisionBoxes(session), clearance: D.movement.walkClearanceM, selfId: session.world.self()?.id }),
          point: c,
          kind: c.kind,
        };
        log(`attack: retreat plan kind=${c.kind} to=${c.x.toFixed(2)},${c.z.toFixed(2)}`);
        return true;
      }
      return false;
    };
    if (!choose()) {
      log("attack: retreat no-plan hold");
      return;
    }
    let tick = 0;
    while (clock() < until) {
      opts.onTick?.();
      const nowSelf = session.world.self();
      if (!nowSelf) return;
      let nearest = Infinity;
      for (const pawn of session.world.others()) {
        if (session.world.playerIds().has(pawn.id)) continue;
        nearest = Math.min(nearest, Math.hypot(pawn.x - nowSelf.x, pawn.z - nowSelf.z));
      }
      if (nearest > D.attack.retreatEscapeM) return;
      const step = plan!.follower.step(pose(), otherPawns(session), ++tick);
      sendMove(step.input);
      if (step.status !== "running") {
        if (step.status === "arrived" && plan!.kind === "cover") {
          // The cover test picked the point; verify the attacker's sight line
          // from where the bot actually stopped.
          const eye = { x: nowSelf.x, y: nowSelf.y + EYE_HEIGHT, z: nowSelf.z };
          const broken = !hasLineOfSightDag(dag, { x: attacker.x, y: attacker.y + EYE_HEIGHT, z: attacker.z }, eye, shutDoorBoxes(session));
          log(`attack: retreat cover reached los=${broken ? "no" : "yes"}`);
          if (broken) return;
        } else if (step.status === "arrived") {
          return;
        } else {
          log("attack: retreat replan reason=stuck");
        }
        plan = undefined;
        if (!choose()) {
          log("attack: retreat no-plan hold");
          return;
        }
      }
      await delay(1000 / INPUT_HZ);
    }
  };
  const cache = createNavCache();
  let approached = false;
  let nextFire = 0;
  let nextStandoffLog = 0;
  /** 280: the 500 ms throttle on the cornered-straight hold log. */
  let nextStraightHoldLog = 0;
  let facing = false;
  /** Chosen cover point while wounded; `broken` samples the target's LOS. */
  let coverHold: { x: number; z: number; broken: boolean | undefined } | undefined;
  /** 390: the one planned walk in flight (cover/peek/straight/standoff/wounded). */
  let walk: { key: string; follower: ReturnType<typeof createBotFollower> } | undefined;
  /** 390: the standoff back-off point chosen once per standoff episode. */
  let standoffPoint: { x: number; z: number; y?: number } | undefined;
  /** 390: whether the peek candidate had the target's LOS when it was chosen. */
  let peekLos = false;
  let tick = 0;
  // 312: the cover-fire cycle — HOLD behind the nearest cover, PEEK out, BURST,
  // return. The knobs are policy params (the brain JSON), no new doctrine key.
  const coverFire = (opts.policy?.params.coverFire ?? 0) > 0;
  const coverProactive = (opts.policy?.params.coverProactive ?? 0) > 0;
  const burstMs = opts.policy?.params.burstMs ?? 700;
  const peekOutM = opts.policy?.params.peekOutM ?? D.tactics.coverM;
  const coverHoldMs = opts.policy?.params.coverHoldMs ?? 1500;
  let coverPhase: "hold" | "peek" | "burst" = "hold";
  // 384: the cover point is the 379 per-target selection (the current target),
  // not a stale stance point.
  let coverPoint: { x: number; y: number; z: number } | undefined;
  let coverAt = 0;
  let peekPoint: { x: number; z: number } | undefined;
  let burstAt = 0;
  let burstShots = 0;
  // 312 tuning: cover is a reaction to being shot at, not a default posture —
  // an unhit seat fires from position (the 300 s draw had 3 peeks / 5 bursts).
  let lastHp: number | undefined;
  let hurtAt = 0;
  let nextCoverLog = 0;
  const seen: Array<{ x: number; z: number; at: number }> = [];
  let pursuit: { follower: ReturnType<typeof createBotFollower>; target: { x: number; z: number }; at: number } | undefined;
  let fallbackLogged = false;
  // 307: the path/net window — 6 s, >3 m walked, <1.5 m net means a corner slide.
  // 310: the samples keep their (x, z, at) shape, and the prune horizon is LONGER
  // than the check window (7 s vs 6 s): the audit found the old prune (>6 s) removed
  // the boundary sample a tick before the check (>=6 s) could use it — 0 fires.
  const progressSamples: Array<{ x: number; z: number; at: number }> = [];
  // T1 live drill state: the current contact role/flank/overwatch, the support
  // suppress window, the assault bound follower, and the scoped no-mover gate.
  let currentRole: TacticsRole | undefined;
  let lastTacticsKey = "";
  let lastHoldLog = 0;
  let suppressStartedAt = 0;
  let suppressDone = false;
  let bound: { follower: ReturnType<typeof createBotFollower>; to: { x: number; z: number }; at: number } | undefined;
  let lastCloseKey = "";
  let hadTactics = false;
  // 378: the T1 reactToContact/pickFlank cache (same inputs -> same contact).
  let lastTacticsCache: { key: string; tactics: ReturnType<typeof reactToContact> } | undefined;
  const rawSend = session.input.sendInput.bind(session.input);
  /**
   * Movement is not globally gated: the 312 cover/peek/pursuit/retreat stays
   * ungated. The assault's forward bound branch below carries the scoped
   * overwatchFor gate (and its own TACTICS hold log). The mate-ammo fact is not
   * in the client world; the live pump assumes a mate is loaded (mateAmmo=assumed).
   */
  const sendMove = (command: Parameters<typeof session.input.sendInput>[0]): void => {
    rawSend(command);
  };
  /** 390: clear the host's retained movement wish. */
  const stopMove = (yaw?: number): void => {
    const meNow = session.world.self();
    sendMove({ moveX: 0, moveZ: 0, yaw: yaw ?? meNow?.yaw ?? 0 });
  };
  /** 390: put a cover point on the re-pick cooldown. */
  const rejectCover = (point: { x: number; z: number }, at: number): void => {
    activeCoverRejections(session, at).set(coverPointKey(point.x, point.z), at);
  };
  /**
   * 390: one planned walk to a point through the navigator's grid/follower.
   * The follower is reused until the point changes or it reports a terminal
   * status; every displacement in the attack goes through this helper (or the
   * pursuit/retreat followers) so no direct point-to-point wish is sent.
   */
  const followPoint = (
    key: string,
    point: { x: number; z: number; y?: number },
    pose: Pose,
  ): "running" | "arrived" | "stuck" | "no-plan" => {
    const k = `${key}:${point.x.toFixed(2)},${point.z.toFixed(2)}`;
    if (walk === undefined || walk.key !== k) {
      const planned = planToPoint(session, pose, point, cache, log, D.movement.walkClearanceM);
      if (!planned) {
        walk = undefined;
        return "no-plan";
      }
      walk = {
        key: k,
        follower: createBotFollower(planned.points, planned.grid, { radius: session.world.pawnRadius, height: session.world.pawnHeight, boxes: collisionBoxes(session), clearance: D.movement.walkClearanceM, selfId: session.world.self()?.id }),
      };
    }
    const step = walk.follower.step(pose, otherPawns(session), ++tick);
    sendMove(step.input);
    if (step.status !== "running") {
      const status = step.status;
      walk = undefined;
      return status;
    }
    return "running";
  };
  /** The live squad: alive team players; the self carries its real ammo, mates are assumed loaded. */
  const squadActors = (): TacticsPawn[] => {
    const selfNow = session.world.self();
    if (!selfNow) return [];
    const team = session.world.teamOf?.(selfNow.id);
    const out: TacticsPawn[] = [];
    for (const id of session.world.playerIds()) {
      if (id === opts.operatorId) continue;
      if (team !== undefined && session.world.teamOf?.(id) !== team) continue;
      const pose = id === selfNow.id ? selfNow : session.world.others().find((pawn) => pawn.id === id);
      if (!pose || session.world.healthOf(id)?.dead === true) continue;
      out.push({
        id,
        x: pose.x,
        y: pose.y,
        z: pose.z,
        yaw: pose.yaw,
        ammo: id === selfNow.id ? session.world.ammo() : 1,
      });
    }
    return out;
  };
  log("attack: acquire");
  while (clock() < deadline) {
    opts.onTick?.();
    const now = clock();
    const me = session.world.self();
    if (!me) return 2;
    const target = session.world.others().find((pawn) => pawn.id === targetId);
    if (!target) {
      if (hadTactics) log(`TACTICS clear target=${targetId} why=lost`);
      walk = undefined;
      stopMove();
      log("attack: lost");
      return 2;
    }
    seen.push({ x: target.x, z: target.z, at: now });
    while (seen.length > 1 && now - seen[0]!.at > D.pursuit.windowMs) seen.shift();
    const oldest = seen[0]!;
    const windowMs = now - oldest.at;
    const velocity = windowMs > 0
      ? { x: ((target.x - oldest.x) * 1000) / windowMs, z: ((target.z - oldest.z) * 1000) / windowMs }
      : { x: 0, z: 0 };
    if (session.world.healthOf(targetId)?.dead === true) {
      if (hadTactics) log(`TACTICS clear target=${targetId} why=dead`);
      walk = undefined;
      stopMove();
      log("attack: dead");
      return 0;
    }
    if (session.world.health()?.dead === true) {
      walk = undefined;
      stopMove();
      log("attack: died");
      return 2;
    }
    const health = session.world.health();
    if (health !== undefined && lastHp !== undefined && health.hp < lastHp) hurtAt = now;
    lastHp = health?.hp;
    const underFire = now - hurtAt < D.tactics.hurtWindowMs || session.world.incoming?.(now) !== undefined;
    const eye = { x: me.x, y: me.y + EYE_HEIGHT, z: me.z };
    const targetPoint = { x: target.x, y: target.y + EYE_HEIGHT, z: target.z };
    const dx = targetPoint.x - eye.x;
    const dz = targetPoint.z - eye.z;
    const range = Math.hypot(dx, dz);
    const dynamic = shutDoorBoxes(session);
    const los = hasLineOfSightDag(dag, eye, targetPoint, dynamic);
    // 376: the all-hostile LOS matrix — is any opposing pawn looking at us?
    const exposed = exposedTo(session, me, opts.enemies, dag, dynamic);
    // T1 live caller: the leader's flank, roles and overwatchFor coverage over the
    // current team and target. The teammate ammo fact is not in the client world;
    // mates are assumed loaded in the live pump (the fixture keeps the ammo-0 case).
    const squad = squadActors();
    const threatPawn: TacticsPawn = { id: targetId, x: target.x, y: target.y, z: target.z, yaw: target.yaw };
    const tacticsBoxes = [...session.world.aabbs, ...dynamic] as unknown as Parameters<typeof reactToContact>[2];
    // 377: the T1 uses the one authoritative DAG+dynamic 1.6 sight line.
    const tacticsLos = (from: { x: number; y: number; z: number }, to: { x: number; y: number; z: number }): boolean => (
      hasLineOfSightDag(dag, from, to, dynamic)
    );
    const tacticsKey = squad.length >= 2
      ? JSON.stringify([squad, threatPawn, underFire, D.tactics, D.movement.walkClearanceM, doorSignature(session)])
      : "no-squad";
    let tacticsNow: ReturnType<typeof reactToContact>;
    if (lastTacticsCache !== undefined && lastTacticsCache.key === tacticsKey) {
      tacticsNow = lastTacticsCache.tactics;
    } else {
      tacticsNow = squad.length >= 2
        ? reactToContact(
          squad,
          threatPawn,
          tacticsBoxes,
          D.tactics,
          {
            underFire,
            pointOk: (point) => standFree(session, point.x, point.z, point.y, D.movement.walkClearanceM),
            los: tacticsLos,
          },
        )
        : undefined;
      lastTacticsCache = { key: tacticsKey, tactics: tacticsNow };
    }
    currentRole = tacticsNow?.roles.get(me.id);
    if (tacticsNow !== undefined) {
      const role = currentRole ?? "assault";
      const overwatch = tacticsNow.overwatchers.get(me.id);
      const flankText = tacticsNow.flank === undefined
        ? "-"
        : `${tacticsNow.flank.x.toFixed(2)},${tacticsNow.flank.z.toFixed(2)}`;
      const key = [
        tacticsNow.leaderId,
        role,
        overwatch ?? "-",
        tacticsNow.overwatchId ?? "-",
        tacticsNow.flank === undefined ? "-" : `${tacticsNow.flank.x.toFixed(0)},${tacticsNow.flank.z.toFixed(0)}`,
        underFire ? "1" : "0",
      ].join(":");
      if (key !== lastTacticsKey) {
        lastTacticsKey = key;
        log(`TACTICS react seat=${me.id} role=${role} leader=${tacticsNow.leaderId} threat=${targetId} flank=${flankText} overwatch=${overwatch ?? "-"} overwatchRole=${tacticsNow.overwatchId ?? "-"} underFire=${underFire ? 1 : 0} mateAmmo=assumed`);
        log(`TACTICS overwatch mover=${me.id} by=${overwatch ?? "-"} threat=${targetId} role=${role} mateAmmo=assumed`);
        // 380: the covering fire is sustained — the support AND the base-of-fire
        // overwatch start it, and it stays active while the role holds instead of
        // ending at the 4 s counter. The 375/376 cover-fire roles keep firing.
        if ((role === "support" || role === "overwatch") && suppressStartedAt === 0) {
          suppressStartedAt = now;
          suppressDone = false;
          log(`TACTICS suppress by=${me.id} target=${targetId} seconds=${D.tactics.suppressSeconds} until=${now + D.tactics.suppressSeconds * 1000}`);
        }
      }
      // 380: the initial suppression interval still logs its done/fire-shift, but
      // the covering fire is sustained — the over/support role keeps firing/covering
      // across the target and role changes (no suppress reset while the role holds).
      if ((role === "support" || role === "overwatch") && suppressStartedAt > 0 && !suppressDone && now - suppressStartedAt >= D.tactics.suppressSeconds * 1000) {
        suppressDone = true;
        log(`TACTICS suppress done by=${me.id} target=${targetId}`);
        log(`TACTICS fire-shift by=${me.id} target=${targetId}`);
      }
      if (role === "assault" && range <= D.attack.fireMaxM && los) {
        const closeKey = `${targetId}`;
        if (lastCloseKey !== closeKey) {
          lastCloseKey = closeKey;
          bound = undefined;
          log(`TACTICS close mover=${me.id} role=assault threat=${targetId} range=${range.toFixed(1)} los=1`);
        }
      }
    } else {
      lastTacticsKey = "";
      bound = undefined;
      lastCloseKey = "";
      suppressStartedAt = 0;
      suppressDone = false;
    }
    if (tacticsNow === undefined || currentRole !== "assault") bound = undefined;
    hadTactics = tacticsNow !== undefined;
    // Fight or flee before trading: a nearly dead or surrounded bot breaks contact.
    const threats = threatsNear(me, D.attack.retreatThreatM);
    if (health && (health.hp < D.attack.retreatHp || threats >= D.attack.retreatThreats)) {
      attackLine("retreat", 0, range, los);
      log(`attack: retreat hp=${health.hp} threats=${threats}`);
      // The retreat shares the attack deadline; `now` is this tick's clock.
      await retreatFrom(me, target, Math.min(deadline, now + D.attack.retreatMaxMs));
      return 2;
    }
    // Wounded: reach the cover point once, then hold it without firing.
    if (health && health.hp < 50) {
      if (!coverHold) {
        const cover = pickHoldableCover(session, target, eye, targetPoint, (from, to) => hasLineOfSightDag(dag, from, to, dynamic), now);
        if (cover) coverHold = { x: cover.x, z: cover.z, broken: undefined };
      }
      const hold = coverHold;
      if (hold) {
        attackLine("cover", 0, range, los);
        if (Math.hypot(hold.x - me.x, hold.z - me.z) > D.attack.coverReachM) {
          // 390: the wounded cover walk is a planned path, not a direct wish.
          const status = followPoint("wounded", hold, { x: me.x, y: me.y, z: me.z, vx: 0, vz: 0, yaw: me.yaw });
          if (status === "no-plan" || status === "stuck") {
            rejectCover(hold, now);
            log(`attack: cover re-pick reason=${status} at=${hold.x.toFixed(2)},${hold.z.toFixed(2)}`);
            coverHold = undefined;
          }
        } else {
          // 280: the hold is a non-moving phase; the host keeps the last input
          // frame, so a silent branch keeps the previous walk pressing.
          walk = undefined;
          stopMove(me.yaw);
          const broken = !hasLineOfSightDag(dag, eye, targetPoint, dynamic);
          if (broken !== hold.broken) {
            hold.broken = broken;
            log(`attack: cover hold hp=${health.hp} broken=${broken}`);
          }
        }
        await delay(100);
        continue;
      }
    } else {
      coverHold = undefined;
    }
    if (session.world.ammo() <= 0) {
      walk = undefined;
      stopMove();
      log("attack: no_ammo");
      return 2;
    }
    // 385: the fused cover phase is independent of the target's current range.
    const aimYaw = Math.atan2(dx, dz);
    const pitch = Math.atan2(targetPoint.y - eye.y, range);
    // 312: cover fire — walk to cover, hold, peek toward the target, burst.
    // 376: any hostile LOS (exposed) or under fire -> cover, unless the role
    // is providing cover fire (overwatch/support); the cover-fire roles keep
    // firing/suppressing. The unhit seats still burn when not exposed.
    // 385: the firing bot is providing cover fire while it peeks; only the
    // overwatch/support (the T1 base of fire) are exempt from the cover.
    const coverFireRole = currentRole === "overwatch" || currentRole === "support";
    if (coverFire && !coverFireRole && !exposed && !underFire && !coverProactive && coverPhase !== "burst") {
      coverPhase = "burst";
      burstAt = now;
      burstShots = 0;
    }
    if (coverFire && !coverFireRole && (exposed || underFire || coverProactive) && coverPhase !== "burst") {
      // Pick once per cycle; the 5 s refresh reset the hold timer before it
      // could ever elapse (312-cover: 296 holds, 0 peeks). The cover is only
      // re-picked after a burst (coverPoint cleared below) or a lost target.
      if (coverPoint === undefined) {
        // 312b fix: the cover point is selected against the nearest hostile
        // (the same rule as the inCover fact), not the current target only.
        // Reject far/unreachable points instead of walking across the map.
        // 379: the cover point is picked against the nearest hostile (the
        // 374 selection); the 377 exposed truth still decides whether to
        // take cover at all.
        // 379: select the cover against the current target (the 374 rule,
        // which held cover 5 times) not the nearest hostile (the 377/379
        // 312b selection, which left the 312 in the open).
        // 386: the bot's OWN cover (the self-centric 2-10 m selector, the same
        // one the inCover/cover/takeCover use), not the target's cover 40-61 m away.
        const point = pickHoldableCover(session, target, eye, targetPoint, (from, to) => hasLineOfSightDag(dag, from, to, dynamic), now);
        if (point) {
          coverPoint = { x: point.x, y: point.y, z: point.z };
          coverAt = now;
          coverPhase = "hold";
          peekPoint = undefined;
          peekLos = false;
          walk = undefined;
          // 380: persist the stance so the point survives the target/runAttack.
          setCoverStance(session, { x: point.x, y: point.y, z: point.z, threatId: targetId, at: now });
        }
      }
      if (coverPoint !== undefined) {
        if (coverPhase === "hold") {
          const dCover = Math.hypot(me.x - coverPoint.x, me.z - coverPoint.z);
          // The cover point is behind a wall; 1.2 m is the closest the capsule
          // reliably gets (0.7 m made the approach never finish).
          if (dCover > D.tactics.coverM) {
            // 390: the cover walk is the planned follower, not a direct wish.
            const status = followPoint("cover", coverPoint, { x: me.x, y: me.y, z: me.z, vx: 0, vz: 0, yaw: me.yaw });
            if (status === "no-plan" || status === "stuck") {
              rejectCover(coverPoint, now);
              log(`attack: cover re-pick reason=${status} at=${coverPoint.x.toFixed(2)},${coverPoint.z.toFixed(2)}`);
              coverPoint = undefined;
              peekPoint = undefined;
              walk = undefined;
              coverPhase = "hold";
            } else if (now >= nextCoverLog) {
              nextCoverLog = now + 500;
              log(`attack: cover hold at=${coverPoint.x.toFixed(2)},${coverPoint.z.toFixed(2)} d=${dCover.toFixed(1)}`);
            }
            await delay(1000 / INPUT_HZ);
            continue;
          }
          // 386: search the cover edge once for the firing point. The 390 hold
          // faces that firing line when the target itself is not visible; the
          // old aimYaw-at-the-wall facing is gone.
          if (peekPoint === undefined) {
            const pdx = target.x - coverPoint.x;
            const pdz = target.z - coverPoint.z;
            const plen = Math.hypot(pdx, pdz) || 1;
            const baseP = Math.atan2(pdx, pdz);
            let found: { x: number; z: number } | undefined;
            for (const off of [0, 0.25, -0.25, 0.5, -0.5, 0.75, -0.75, 1.0, -1.0]) {
              for (const dist of [peekOutM, peekOutM * 1.5, 2.5, 3.5]) {
                const c = { x: coverPoint.x + Math.sin(baseP + off) * dist, z: coverPoint.z + Math.cos(baseP + off) * dist };
                if (hasLineOfSightDag(dag, { x: c.x, y: eye.y, z: c.z }, targetPoint, dynamic)) { found = c; break; }
              }
              if (found) break;
            }
            peekPoint = found ?? { x: coverPoint.x + (pdx / plen) * peekOutM, z: coverPoint.z + (pdz / plen) * peekOutM };
            peekLos = found !== undefined;
          }
          if (now - coverAt < coverHoldMs) {
            const peekYaw = Math.atan2(peekPoint.x - me.x, peekPoint.z - me.z);
            stopMove(los ? aimYaw : peekYaw);
            walk = undefined;
            if (now >= nextCoverLog) {
              nextCoverLog = now + 500;
              log(`attack: cover hold at=${coverPoint.x.toFixed(2)},${coverPoint.z.toFixed(2)} d=0.0 face=${los ? "target" : "peek"}`);
            }
            await delay(1000 / INPUT_HZ);
            continue;
          }
          coverPhase = "peek";
          log(`attack: peek at=${peekPoint.x.toFixed(2)},${peekPoint.z.toFixed(2)} from=${coverPoint.x.toFixed(2)},${coverPoint.z.toFixed(2)} los=${peekLos ? 1 : 0}`);
        }
        if (coverPhase === "peek") {
          const p = peekPoint ?? { x: coverPoint.x, z: coverPoint.z };
          const dPeek = Math.hypot(me.x - p.x, me.z - p.z);
          const losPeek = hasLineOfSightDag(dag, { x: me.x, y: eye.y, z: me.z }, targetPoint, dynamic);
          if (dPeek > 0.5 && !losPeek) {
            const status = followPoint("peek", p, { x: me.x, y: me.y, z: me.z, vx: 0, vz: 0, yaw: me.yaw });
            if (status === "no-plan" || status === "stuck") {
              rejectCover(coverPoint, now);
              log(`attack: cover re-pick reason=peek-${status} at=${coverPoint.x.toFixed(2)},${coverPoint.z.toFixed(2)}`);
              coverPoint = undefined;
              peekPoint = undefined;
              walk = undefined;
              coverPhase = "hold";
              coverAt = now;
            }
            await delay(1000 / INPUT_HZ);
            continue;
          }
          walk = undefined;
          coverPhase = "burst";
          burstAt = now;
          burstShots = 0;
          log(`attack: burst range=${range.toFixed(1)} los=${losPeek ? 1 : 0}`);
        }
      }
    }
    if (coverFire && coverPhase === "burst" && now - burstAt > burstMs) {
      if (underFire || coverProactive) {
        // Stay on the same cover point — re-picking per cycle added travel.
        // The proactive experiment returns to HOLD too; the reaction mode
        // only when under fire (an unhit seat keeps bursting from position).
        coverPhase = "hold";
        coverAt = now;
        peekPoint = undefined;
        log(`attack: burst done shots=${burstShots}`);
      } else {
        burstAt = now;
        burstShots = 0;
      }
      continue;
    }
    if (range > D.attack.fireMaxM || !los) {
      const pose: Pose = { x: me.x, y: me.y, z: me.z, vx: 0, vz: 0, yaw: me.yaw };
      if (tacticsNow !== undefined && currentRole === "assault" && tacticsNow.flank !== undefined) {
        const tacticalOverwatch = tacticsNow.overwatchers.get(me.id);
        const flankDistance = Math.hypot(me.x - tacticsNow.flank.x, me.z - tacticsNow.flank.z);
        if (tacticalOverwatch === undefined) {
          if (now - lastHoldLog > 500) {
            lastHoldLog = now;
            log(`TACTICS hold mover=${me.id} role=assault threat=${targetId} why=no-overwatch`);
          }
          walk = undefined;
          sendMove({ moveX: 0, moveZ: 0, yaw: me.yaw });
          await delay(1000 / INPUT_HZ);
          continue;
        }
        if (flankDistance <= 1.5) bound = undefined;
        if (flankDistance > 1.5) {
          pursuit = undefined;
          if (bound === undefined) {
            const next = boundPoint(
              { id: me.id, x: me.x, y: me.y, z: me.z, yaw: me.yaw, ammo: session.world.ammo() },
              tacticsNow.flank,
              threatPawn,
              squad,
              tacticsBoxes,
              { flank: D.tactics.flankWeight, spread: D.tactics.spreadWeight, move: D.tactics.moveWeight, minSpacingM: D.tactics.formationSpacingM },
              {
                pointOk: (point) => standFree(session, point.x, point.z, point.y, D.movement.walkClearanceM),
                los: tacticsLos,
              },
            );
            if (next !== undefined) {
              const planned = planToPoint(session, pose, next, cache, log, D.movement.walkClearanceM);
              if (planned) {
                bound = {
                  follower: createBotFollower(planned.points, planned.grid, { radius: session.world.pawnRadius, height: session.world.pawnHeight, boxes: collisionBoxes(session), clearance: D.movement.walkClearanceM, selfId: session.world.self()?.id }),
                  to: { x: next.x, z: next.z },
                  at: now,
                };
                log(`TACTICS bound mover=${me.id} from=${me.x.toFixed(2)},${me.z.toFixed(2)} to=${next.x.toFixed(2)},${next.z.toFixed(2)} cover=${next.covered ? 1 : 0} overwatch=${tacticalOverwatch} target=${targetId}`);
              } else {
                log(`TACTICS hold mover=${me.id} role=assault threat=${targetId} why=no-bound-plan`);
              }
            }
          }
          if (bound !== undefined) {
            walk = undefined;
            tick += 1;
            const step = bound.follower.step(pose, otherPawns(session), tick);
            sendMove(step.input);
            if (step.status !== "running") {
              log(`TACTICS bound done mover=${me.id} to=${bound.to.x.toFixed(2)},${bound.to.z.toFixed(2)}`);
              bound = undefined;
            }
            if (!approached) {
              approached = true;
              log("attack: approach");
            }
            await delay(1000 / INPUT_HZ);
            continue;
          }
        }
      }
      const stale = pursuit === undefined
        || now - pursuit.at >= D.pursuit.replanMs
        || Math.hypot(pursuit.target.x - target.x, pursuit.target.z - target.z) >= D.pursuit.driftM;
      if (stale) {
        const planned = planPursuit(session, pose, target, velocity, cache, D.pursuit, log, D.movement.walkClearanceM);
        if (planned) {
          // Stamp after planning so the 200 ms cadence starts when the plan exists.
          const plannedAt = clock();
          pursuit = {
            follower: createBotFollower(planned.points, planned.grid, { radius: session.world.pawnRadius, height: session.world.pawnHeight, boxes: collisionBoxes(session), clearance: D.movement.walkClearanceM, selfId: session.world.self()?.id }),
            target: { x: target.x, z: target.z },
            at: plannedAt,
          };
          log(`attack: pursue plan to=${planned.intercept.x.toFixed(2)},${planned.intercept.z.toFixed(2)} target=${target.x.toFixed(2)},${target.z.toFixed(2)} range=${range.toFixed(1)} steps=${planned.points.length}`);
          fallbackLogged = false;
        } else {
          pursuit = undefined;
        }
      }
      attackLine(pursuit ? "pursue" : "straight", pursuit ? 1 : 0, range, los);
      if (pursuit) {
        walk = undefined;
        tick += 1;
        const step = pursuit.follower.step(pose, otherPawns(session), tick);
        sendMove(step.input);
        if (step.status !== "running") pursuit = undefined;
      } else {
        // 390: the no-plan fallback is a planned point walk (or a hold when it
        // cannot plan). The 247 slide/straight direct wishes are removed.
        const status = followPoint(`straight:${targetId}`, target, pose);
        if (status === "no-plan" || status === "stuck") {
          if (now >= nextStraightHoldLog) {
            nextStraightHoldLog = now + 500;
            log(`attack: straight hold at=${me.x.toFixed(2)},${me.z.toFixed(2)} why=${status}`);
          }
          stopMove(Math.atan2(dx, dz));
        }
        if (!fallbackLogged) {
          fallbackLogged = true;
          log("attack: straight fallback");
        }
      }
      if (!approached) { approached = true; log("attack: approach"); }
      // 307: while closing, a seat that slides on a wall corner never shrinks the
      // range. One 1 s window under 0.3 m net displacement is not enough (a jamb
      // nudge); two in a row abort the attack as no-progress so the hunt switches.
      // Every tick of this branch is a pursue — by range (> fireMaxM) or by no
      // LOS at close range (307-match: the wedge was a 10 m no-LOS pursue, so a
      // range gate would have missed it). Progress = the best range improving;
      // position displacement is useless here (the corner slide moves at ~1 m/s).
      progressSamples.push({ x: me.x, z: me.z, at: now });
      while (progressSamples.length > 2 && now - progressSamples[0]!.at > 7_000) progressSamples.shift();
      if (pursuitStalled(progressSamples, now, 6_000, 3, 0.5)) {
        const first = progressSamples[0]!;
        const last = progressSamples[progressSamples.length - 1]!;
        let path = 0;
        for (let k = 1; k < progressSamples.length; k += 1) {
          path += Math.hypot(progressSamples[k]!.x - progressSamples[k - 1]!.x, progressSamples[k]!.z - progressSamples[k - 1]!.z);
        }
        log(`attack: pursue noprogress at=${last.x.toFixed(2)},${last.z.toFixed(2)} path=${path.toFixed(1)} net=${Math.hypot(last.x - first.x, last.z - first.z).toFixed(1)} win=6.0`);
        walk = undefined;
        stopMove();
        return 2;
      }
    } else {
      attackLine("face", pursuit ? 1 : 0, range, los);
      // The body turns before the shot: the fire frame's yaw is authoritative, so
      // the shot leaves a sideways pawn unless the yaw settles first.
      if (Math.abs(angleDiff(me.yaw, aimYaw)) > D.attack.faceRad) {
        if (!facing) {
          facing = true;
          log(`attack: face yaw=${aimYaw.toFixed(2)} pose=${me.yaw.toFixed(2)}`);
        }
        walk = undefined;
        sendMove({ moveX: 0, moveZ: 0, yaw: aimYaw });
        await delay(D.attack.faceSettleMs);
        continue;
      }
      if (range < D.attack.fireMinM) {
        attackLine("standoff", 1, range, los);
        // 390: back off to a planned point behind the pawn; cornered/no-plan
        // holds instead of steering or sliding into the wall.
        if (standoffPoint === undefined) {
          const back = aimYaw + Math.PI;
          const dist = Math.max(1, D.attack.fireMinM - range + 0.5);
          standoffPoint = { x: me.x + Math.sin(back) * dist, y: me.y, z: me.z + Math.cos(back) * dist };
        }
        const standPose: Pose = { x: me.x, y: me.y, z: me.z, vx: 0, vz: 0, yaw: me.yaw };
        const status = followPoint("standoff", standoffPoint, standPose);
        if (status === "no-plan" || status === "stuck") {
          if (now >= nextStandoffLog) {
            nextStandoffLog = now + STANDOFF_LOG_MS;
            log(`attack: standoff hold at=${me.x.toFixed(2)},${me.z.toFixed(2)} why=${status}`);
          }
          stopMove(aimYaw);
        } else if (status === "arrived" && range < D.attack.fireMinM) {
          standoffPoint = undefined;
        }
        if (now >= nextStandoffLog) {
          nextStandoffLog = now + STANDOFF_LOG_MS;
          log(`attack: standoff range=${range.toFixed(1)}`);
        }
      } else {
        // 280: a fire frame carries no movement, and the host keeps applying the
        // last input, so the previous pursue/standoff wish would keep walking the
        // pawn into the wall while it fires. Zero it for the whole fire band.
        standoffPoint = undefined;
        walk = undefined;
        stopMove(aimYaw);
        if (now >= nextFire) {
          attackLine("fire", 1, range, los);
          // 305: a foe is the legal target, not a corridor blocker. Block on the
          // operator and the friends — a roster pawn that is not a declared
          // hostile (with no enemies set, any roster pawn, the old behavior).
          const selfTeam = session.world.teamOf(self.id);
          const blocksShot = (pawn: { id: number }): boolean => {
            if (pawn.id === self.id || pawn.id === targetId) return false;
            if (opts.operatorId !== undefined && pawn.id === opts.operatorId) return true;
            if (!session.world.playerIds().has(pawn.id)) return false;
            if (selfTeam !== undefined && session.world.teamOf(pawn.id) === selfTeam) return true;
            return opts.enemies === undefined ? true : !opts.enemies.has(pawn.id);
          };
          const blocker = session.world.others().find((pawn) => blocksShot(pawn)
            && playerOnSegment(eye, targetPoint, pawn, session.world.pawnRadius, session.world.pawnHeight));
          if (blocker) {
            const why = blocker.id === opts.operatorId ? "operator" : selfTeam !== undefined && session.world.teamOf(blocker.id) === selfTeam ? "friend" : "not-hostile";
            log(`attack: friendly_blocked id=${blocker.id} why=${why}`);
          } else {
            nextFire = now + D.tactics.nextFireMs;
            burstShots += 1;
            session.input.fire(aimYaw, pitch);
            log(`attack: fire range=${range.toFixed(1)} los=${los ? "yes" : "no"} yaw=${aimYaw.toFixed(2)}`);
          }
        }
      }
    }
    await delay(1000 / INPUT_HZ);
  }
  attackLine("timeout", 0, 0, false);
  const timeoutAt = clock();
  if (coverPoint !== undefined) {
    rejectCover(coverPoint, timeoutAt);
    log(`attack: cover re-pick reason=timeout at=${coverPoint.x.toFixed(2)},${coverPoint.z.toFixed(2)}`);
  }
  if (coverHold !== undefined) rejectCover(coverHold, timeoutAt);
  walk = undefined;
  standoffPoint = undefined;
  stopMove();
  log("attack: timeout");
  return 3;
}

function pushPoint(out: Triple[], point: Triple): void {
  const last = out[out.length - 1];
  if (last && Math.abs(last[0] - point[0]) < 1e-3 && Math.abs(last[2] - point[2]) < 1e-3) return;
  out.push([point[0], point[1], point[2]]);
}

/** Sleep for the given milliseconds (the mission loop's wall-clock rest). */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The signed angular difference a − b, wrapped to (−π, π]; the steps layer keeps its own copy of the sense helper. */
function angleDiff(a: number, b: number): number {
  let diff = a - b;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  return diff;
}

/** One plan-step kind to its binder. `arg` is everything after the first `:`. */
export type StepBinder = (id: string, arg: string, pose: Pose) => Running | undefined;

/** The run's step-binding inputs: the session, the navigator, the alternative stand, the log/clock/doctrine and the attack-stop setter. */
export type StepBindingContext = {
  session: BotSession;
  navigator: Navigator;
  altStand: () => { key: string; x: number; y: number; z: number; yaw: number } | undefined;
  log: (line: string) => void;
  error: (line: string) => void;
  clock: () => number;
  deadline: number;
  doctrine: BrainDoctrine;
  options: BrainOptions;
  setStopAttack: (stop: (() => void) | undefined) => void;
};

/** The built step binding: the target/bind helpers, the STEP_BINDERS map and begin. */
export type StepBinding = {
  targetFor: (kind: string, arg: string) => NavTarget | undefined;
  bind: (id: string, kind: string, arg: string, pose: Pose, target: NavTarget | undefined) => Running | undefined;
  STEP_BINDERS: Map<string, StepBinder>;
  begin: (id: string, pose: Pose) => Running | undefined;
};

/**
 * R4 — build the run's step binding (the STEP_BINDERS map, the action-id parser and the binders).
 * @invariant Each plan-step kind has one binder and the step adapters choose no stand/door/route
 *            (test: plan_step_map_covers_every_kind).
 * @see StepBinding
 */
export function createStepBinding(ctx: StepBindingContext): StepBinding {
  const { session, navigator, altStand, log, error, clock, deadline, doctrine, options, setStopAttack } = ctx;
  const D = doctrine;
  const opts = options;
  const beginReturnFire = (id: string, arg: string, pose: Pose): Running | undefined => {
    const targetId = Number(arg);
    if (!Number.isInteger(targetId)) return undefined;
    void pose;
    let outcome: "running" | "done" | "failed" = "running";
    let stopped = false;
    const stopMove = (): void => {
      const me = session.world.self();
      if (me) session.input.sendInput({ moveX: 0, moveZ: 0, yaw: me.yaw });
    };
    void runAttack(session, targetId, {
      log,
      error,
      doctrine: D,
      policy: opts.policy,
      operatorId: opts.operatorId,
      onTick: () => {
        opts.onTick?.();
        if (stopped) throw new Error("returnFire stopped");
      },
      timeoutMs: Math.max(2_000, deadline - clock()),
      now: clock,
    })
      .then((code) => {
        outcome = code === 0 ? "done" : "failed";
        stopMove();
      })
      .catch(() => {
        outcome = "failed";
        stopMove();
      });
    setStopAttack(() => {
      stopped = true;
      stopMove();
    });
    return {
      id,
      kind: "returnFire",
      arg,
      moving: false,
      started: clock(),
      onAbort() {
        stopped = true;
      },
      tick() {
        return outcome;
      },
    };
  };
  const targetFor = (kind: string, arg: string): NavTarget | undefined => {
    switch (kind) {
      case "goTo":
        return { kind: "goTo", place: arg };
      case "goToDoor": {
        const cut = arg.indexOf(":");
        const door = cut < 0 ? arg : arg.slice(0, cut);
        const place = cut < 0 ? undefined : arg.slice(cut + 1);
        return place === undefined ? { kind: "goToDoor", door } : { kind: "goToDoor", door, place };
      }
      case "crossPortal": {
        const cut = arg.indexOf(":");
        return cut < 0
          ? { kind: "crossPortal", door: arg, place: "" }
          : { kind: "crossPortal", door: arg.slice(0, cut), place: arg.slice(cut + 1) };
      }
      case "standAt":
        return { kind: "standAt", key: arg };
      case "standAlt": {
        const alt = altStand();
        return alt !== undefined && alt.key === arg
          ? { kind: "standAlt", key: alt.key, x: alt.x, y: alt.y, z: alt.z, yaw: alt.yaw }
          : undefined;
      }
      case "ride": {
        const cut = arg.indexOf(":");
        const direction = cut < 0 ? "up" : arg.slice(0, cut);
        return { kind: "ride", direction: direction === "down" ? "down" : "up", portal: cut < 0 ? arg : arg.slice(cut + 1) };
      }
      case "rideTo": {
        const cut = arg.indexOf(":");
        return cut < 0
          ? { kind: "rideTo", shaft: "", stop: arg }
          : { kind: "rideTo", shaft: arg.slice(0, cut), stop: arg.slice(cut + 1) };
      }
      case "unlock":
        return { kind: "unlock", door: arg };
      case "pickup":
        return { kind: "pickup", pickupId: arg, movement: "pickup" };
      case "seekHealth":
        return { kind: "pickup", pickupId: arg, movement: "seekHealth" };
      case "reload":
        return { kind: "pickup", pickupId: arg, movement: "reload" };
      case "takeCover":
      case "retreat": {
        const [rawX, rawZ] = arg.split(",");
        const x = Number(rawX);
        const z = Number(rawZ);
        if (!Number.isFinite(x) || !Number.isFinite(z)) return undefined;
        return { kind: "walkPoint", x, z, movement: kind };
      }
      default:
        return undefined;
    }
  };
  const bind = (id: string, kind: string, arg: string, pose: Pose, target: NavTarget | undefined): Running | undefined => {
    if (!target) return undefined;
    const run = navigator.navigate(target, pose);
    if (run) {
      run.id = id;
      run.kind = kind;
      run.arg = arg;
    }
    return run;
  };
  const STEP_BINDERS = new Map<string, StepBinder>([
    ["goTo", (id, arg, pose) => bind(id, "goTo", arg, pose, targetFor("goTo", arg))],
    ["crossPortal", (id, arg, pose) => bind(id, "crossPortal", arg, pose, targetFor("crossPortal", arg))],
    ["standAt", (id, arg, pose) => bind(id, "standAt", arg, pose, targetFor("standAt", arg))],
    ["standAlt", (id, arg, pose) => bind(id, "standAlt", arg, pose, targetFor("standAlt", arg))],
    ["ride", (id, arg, pose) => bind(id, "ride", arg, pose, targetFor("ride", arg))],
    ["rideTo", (id, arg, pose) => bind(id, "rideTo", arg, pose, targetFor("rideTo", arg))],
    ["goToDoor", (id, arg, pose) => bind(id, "goToDoor", arg, pose, targetFor("goToDoor", arg))],
    ["unlock", (id, arg, pose) => bind(id, "unlock", arg, pose, targetFor("unlock", arg))],
    ["pickup", (id, arg, pose) => bind(id, "pickup", arg, pose, targetFor("pickup", arg))],
    ["seekHealth", (id, arg, pose) => bind(id, "seekHealth", arg, pose, targetFor("seekHealth", arg))],
    ["reload", (id, arg, pose) => bind(id, "reload", arg, pose, targetFor("reload", arg))],
    ["takeCover", (id, arg, pose) => bind(id, "takeCover", arg, pose, targetFor("takeCover", arg))],
    ["retreat", (id, arg, pose) => bind(id, "retreat", arg, pose, targetFor("retreat", arg))],
    ["returnFire", beginReturnFire],
  ]);
  const begin = (id: string, pose: Pose): Running | undefined => {
    const cut = id.indexOf(":");
    const kind = cut < 0 ? id : id.slice(0, cut);
    const arg = cut < 0 ? "" : id.slice(cut + 1);
    return STEP_BINDERS.get(kind)?.(id, arg, pose);
  };
  return { targetFor, bind, STEP_BINDERS, begin };
}
