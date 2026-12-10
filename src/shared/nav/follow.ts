/**
 * Turns a world path into the input frame a player would send.
 * The host still runs `wishPlanar` and `approachVelocity`. This module
 * only chooses `moveX`, `moveZ` and `yaw`.
 */
// ARCHITECTURE: Turns a planned path into the per-tick input frame and the door
//   stands a bot presses.
// Wiring: server/game.ts's wander loop uses the follower; server/bot-brain.ts
//   plans door stands.
// Order: per-walk state — `createFollower` after the grid exists, then one
//   `step` per host tick.
// Invariants: `stuck` latches for the life of the walk; `passSign` is held
//   until the blocking pawn is behind; a blocked probe does not stop the walk
//   (when every probe is blocked the wish stays the pure-pursuit straight and
//   the host's collision resolves the contact), and `stuck` still latches after
//   `STUCK_TICKS` without progress (133); a sampled point inside an open door's
//   free strip is not a grid block (the strip is `width − 2·radius` around the
//   portal's `at` segment; a shut or too-narrow door has no passage).
import {
  DOOR_GAP_DEPTH_M,
  DOOR_USE_OUTWARD_M,
  doorYawRadians,
  type DoorRuntime,
} from "../doors.js";
import { moveIntent } from "../look.js";
import type { ScenePortal } from "../scene-graph.js";
import type { Grid } from "./grid.js";

/** Switch to the next waypoint inside this XZ distance. */
const WAYPOINT_XZ = 0.5;
/** And only when the feet are this close in Y. A step riser is shorter. */
const WAYPOINT_Y = 0.6;
/** Pure-pursuit point, meters along the remaining path. */
const LOOKAHEAD = 1.2;
/** Slow to half inside this distance of a sharp corner. */
const TURN_DISTANCE = 1.5;
const TURN_ANGLE = (60 * Math.PI) / 180;
/** Half speed on a corner, and this fraction on the last metre. */
const TURN_SCALE = 0.5;
const GOAL_DISTANCE = 1;
const GOAL_SCALE = 0.35;
/** Declare the goal once the feet are inside this ball, so the stop is under 0.3 m. */
const ARRIVE_XZ = 0.2;
/**
 * Side push starts when the gap between the two bodies is under this.
 * Stopping from `MOVE_SPEED` uses up a 1.5 m center bubble, so the field is
 * measured from the capsules. Otherwise two 0.5 m pawns clip.
 */
const AVOID_GAP = 1.5;
/** Lateral part of the wish, as a fraction of the speed scale. */
const AVOID_CAP = 0.6;
/** Blocked-cell probe along the wish. */
const PROBE = 0.5;
/** The probe walks the segment in grid-sized steps; a corner can hide between samples. */
const PROBE_STEP = 0.25;
/** Right-hand cell probe. A blocked cell flips the pass to the left. */
const SIDE_PROBE = 0.6;
/** Under this much closure in `STUCK_TICKS` the follower reports stuck. */
const STUCK_TICKS = 40;
/**
 * 319: at a door aperture the wedge is named early — a crowd at one body-wide
 * strip must not wait the full 40 ticks before the brain re-plans the queue.
 */
const APERTURE_STUCK_TICKS = 20;
const STUCK_PROGRESS = 0.25;
/** Stand this far outside `doorUseVolume`, on the bot's side of the leaf. */
// The stand must reach the aperture for the thread corridor to engage (a 1.0 m
// stand-off broke the crossing: 227 DOOROPEN, 0 THREAD enter). The doorway crowd
// is a QUEUE problem, not a stand-offset one.
const DOOR_STAND_M = 0.3;

/**
 * Pose type.
 */
export type Pose = { x: number; y: number; z: number; vx: number; vz: number; yaw: number };

/**
 * Follow Pawn type.
 */
export type FollowPawn = { x: number; z: number; radius: number; /** 324: the pawn id (the priority rule). */ id?: number };

/**
 * Follow Input type.
 */
export type FollowInput = { moveX: number; moveZ: number; yaw: number };

/**
 * Follow Step type.
 */
export type FollowStep = {
  input: FollowInput;
  status: "running" | "arrived" | "stuck";
  /**
   * 319: `aperture` when the stuck latched at a door strip (the shorter window);
   * 324: `pawn` when a pawn is within the body gap (a dynamic blocker — the
   * brain waits once before replanning, unlike the static geometry).
   */
  reason?: "aperture" | "pawn";
};

/**
 * Follow Options type.
 */
export type FollowOptions = {
  /** Own capsule radius. Default is the arena pawn, 0.5 m. */
  radius?: number;
  /**
   * 257: open door strips the sampled point may cross even when the raster cell
   * is blocked. The caller passes only portals whose gate is `open`.
   */
  passages?: readonly Passage[];
  /** 324: the self's pawn id for the deterministic priority (the lower id leads). */
  selfId?: number;
};

/**
 * 324: the deterministic priority — the lower id leads. The higher id yields;
 * both pawns compute it from the ids alone (no negotiation).
 * @post A pawn with no id (an unknown body) has no priority over the self.
 * @invariant The rule is the lower id, both directions (test: shouldYield_is_the_lower_id_rule).
 */
export function shouldYield(selfId: number | undefined, other: FollowPawn): boolean {
  return selfId !== undefined && other.id !== undefined && other.id < selfId;
}

/**
 * A door crossing passage: a strip around the portal's `at` segment that the
 * follower treats as free even when the raster cell is blocked.
 */
export type Passage = { a: { x: number; z: number }; b: { x: number; z: number }; halfWidth: number };

/**
 * The passage of an open door, using the exact wall gap and a 5 mm inset.
 * @post Undefined when the portal is not a door, or the half-width
 *       `(min(gap, width) − 2·radius)/2 − 0.005` is not positive.
 * @why A 0.25 m raster cannot hold a 0.147 m strip; the point on the strip can.
 *      The 267 matrix used the portal width (1.073) instead of the wall gap
 *      (1.070) and crossed the 30–45° cells with 1 mm; the 5 mm inset pins the
 *      physical gap, never wider.
 * @invariant The passage is never wider than the physical wall gap
 *            (test: portalGap_returns_the_wall_gap_not_the_width).
 */
export function doorPassage(portal: ScenePortal, radius: number, gap: number = portal.width): Passage | undefined {
  if (portal.kind !== "door") return undefined;
  const half = (Math.min(gap, portal.width) - 2 * radius) / 2 - 0.005;
  if (!(half > 1e-9)) return undefined;
  return {
    a: { x: portal.at.a[0], z: portal.at.a[2] },
    b: { x: portal.at.b[0], z: portal.at.b[2] },
    halfWidth: half,
  };
}

/**
 * Door Side type.
 */
export type DoorSide = "in" | "out";

type Point = { x: number; y: number; z: number };

type PathPoint = readonly [number, number, number] | Point;

type Sample = { tick: number; dist: number };

/**
 * Wish toward `target`. Yaw 0 faces world +Z, the same frame `moveIntent` uses.
 * `scale` is the forward fraction the host multiplies by `MOVE_SPEED`.
 * @see moveIntent
 */
export function wishTo(pose: Pose, target: { x: number; z: number }, scale: number): FollowInput {
  const yaw = Math.atan2(target.x - pose.x, target.z - pose.z);
  const { moveX, moveZ } = moveIntent(yaw, scale, 0);
  return { moveX, moveZ, yaw };
}

/**
 * Point 0.3 m outside `doorUseVolume` on `side`, facing the opening.
 * @post `out` is local +Z (in front of the leaf); `in` is local −Z (through
 *       the gap). A pawn radius of 0.5 m at this point overlaps the volume, so
 *       `pickDoorForUse` can hit it.
 */
export function doorStand(
  door: Pick<DoorRuntime, "position" | "yaw" | "hinge" | "size">,
  side: DoorSide,
): { x: number; y: number; z: number; yaw: number } {
  const theta = doorYawRadians(door.yaw);
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  const mid = door.hinge === "left" ? door.size[0] * 0.5 : -door.size[0] * 0.5;
  const localZ = side === "out" ? DOOR_USE_OUTWARD_M + DOOR_STAND_M : -DOOR_GAP_DEPTH_M - DOOR_STAND_M;
  const x = door.position[0] + mid * c + localZ * s;
  const z = door.position[2] - mid * s + localZ * c;
  const cx = door.position[0] + mid * c;
  const cz = door.position[2] - mid * s;
  return { x, y: door.position[1], z, yaw: Math.atan2(cx - x, cz - z) };
}

/**
 * Creates Follower.
 */
export function createFollower(pathIn: readonly PathPoint[], grid: Grid, opts: FollowOptions = {}): {
  step(pose: Pose, others: readonly FollowPawn[], tick: number): FollowStep;
} {
  const path = pathIn.map(asPoint);
  const radius = opts.radius !== undefined && opts.radius > 0 ? opts.radius : 0.5;
  const passages = opts.passages ?? [];
  let index = 0;
  let samples: Sample[] = [];
  let stuck = false;
  let stuckReason: "aperture" | "pawn" | undefined;
  /** +1 passes on the right. Held until the pawn is behind, so a wall edge cannot flip it. */
  let passSign = 0;

  function step(pose: Pose, others: readonly FollowPawn[], tick: number): FollowStep {
    if (path.length === 0) return { input: hold(pose.yaw), status: "arrived" };
    const before = index;
    advance(pose);
    if (index !== before) samples = [];
    const goal = path[path.length - 1]!;
    if (index === path.length - 1 && xz(pose, goal) <= ARRIVE_XZ && Math.abs(pose.y - goal.y) < WAYPOINT_Y) {
      return { input: hold(pose.yaw), status: "arrived" };
    }

    const scale = remaining(pose) <= GOAL_DISTANCE ? GOAL_SCALE : sharpTurn(pose) ? TURN_SCALE : 1;
    const look = lookahead(pose);
    const yaw = Math.atan2(look.x - pose.x, look.z - pose.z);
    const fx = Math.sin(yaw);
    const fz = Math.cos(yaw);
    const rx = -fz;
    const rz = fx;
    const rightBlocked = cellBlocked(grid, pose.x + rx * SIDE_PROBE + fx * 0.3, pose.z + rz * SIDE_PROBE + fz * 0.3);
    const steered = avoid(pose, others, scale, fx, fz, rx, rz, rightBlocked);
    const probeM = Math.max(PROBE, Math.min(LOOKAHEAD, xz(pose, path[index]!)));
    const input = fitWish(pose, yaw, steered.forward, steered.strafe, rightBlocked, probeM);
    noteProgress(pose, tick, others);
    return {
      input,
      status: stuck ? "stuck" : "running",
      ...(stuck && stuckReason !== undefined ? { reason: stuckReason } : {}),
    };
  }

  function advance(pose: Pose): void {
    while (index < path.length - 1) {
      const here = path[index]!;
      const close = xz(pose, here) <= WAYPOINT_XZ && Math.abs(pose.y - here.y) < WAYPOINT_Y;
      if (close || passed(pose)) index += 1;
      else break;
    }
  }

  /** Lookahead cuts a sharp corner outside the 0.5 m ball. The next segment then owns the pose. */
  function passed(pose: Pose): boolean {
    if (index >= path.length - 1) return false;
    const a = path[index]!;
    const b = path[index + 1]!;
    if (Math.abs(pose.y - a.y) >= WAYPOINT_Y && Math.abs(pose.y - b.y) >= WAYPOINT_Y) return false;
    const abx = b.x - a.x;
    const abz = b.z - a.z;
    const len2 = abx * abx + abz * abz;
    if (!(len2 > 1e-8)) return false;
    const t = ((pose.x - a.x) * abx + (pose.z - a.z) * abz) / len2;
    if (!(t > 0)) return false;
    const u = Math.min(t, 1);
    const lateral = Math.hypot(pose.x - (a.x + abx * u), pose.z - (a.z + abz * u));
    return lateral <= WAYPOINT_XZ;
  }

  function remaining(pose: Pose): number {
    let total = xz(pose, path[index]!);
    for (let i = index; i < path.length - 1; i += 1) total += xz(path[i]!, path[i + 1]!);
    return total;
  }

  function sharpTurn(pose: Pose): boolean {
    for (let i = Math.max(1, index); i < path.length - 1; i += 1) {
      const a = path[i - 1]!;
      const b = path[i]!;
      const c = path[i + 1]!;
      const incoming = xz(a, b);
      const outgoing = xz(b, c);
      if (incoming < 1e-6 || outgoing < 1e-6) continue;
      const dot = ((b.x - a.x) / incoming) * ((c.x - b.x) / outgoing) + ((b.z - a.z) / incoming) * ((c.z - b.z) / outgoing);
      const angle = Math.acos(Math.min(1, Math.max(-1, dot)));
      if (angle > TURN_ANGLE && xz(pose, b) <= TURN_DISTANCE) return true;
    }
    return false;
  }

  function lookahead(pose: Pose): { x: number; z: number } {
    let left = LOOKAHEAD;
    let prevX = pose.x;
    let prevZ = pose.z;
    for (let i = index; i < path.length; i += 1) {
      const next = path[i]!;
      const seg = Math.hypot(next.x - prevX, next.z - prevZ);
      if (seg >= left) {
        const t = seg > 0 ? left / seg : 0;
        return { x: prevX + (next.x - prevX) * t, z: prevZ + (next.z - prevZ) * t };
      }
      left -= seg;
      prevX = next.x;
      prevZ = next.z;
    }
    const goal = path[path.length - 1]!;
    return { x: goal.x, z: goal.z };
  }

  function avoid(
    pose: Pose,
    others: readonly FollowPawn[],
    scale: number,
    fx: number,
    fz: number,
    rx: number,
    rz: number,
    rightBlocked: boolean,
  ): { forward: number; strafe: number } {
    let nearest = Infinity;
    let pawn: { d: number; reach: number; along: number; lat: number; radius: number } | undefined;
    for (const other of others) {
      if (!(other.radius > 0) || !Number.isFinite(other.x) || !Number.isFinite(other.z)) continue;
      const dx = other.x - pose.x;
      const dz = other.z - pose.z;
      const d = Math.hypot(dx, dz);
      const reach = AVOID_GAP + radius + other.radius;
      if (!(d < reach) || !(d < nearest)) continue;
      nearest = d;
      pawn = {
        d,
        reach,
        along: dx * fx + dz * fz,
        lat: (pose.x - other.x) * rx + (pose.z - other.z) * rz,
        radius: other.radius,
      };
    }
    if (!pawn || !(pawn.along > -0.25)) {
      passSign = 0;
      return { forward: scale, strafe: 0 };
    }
    if (passSign === 0) passSign = rightBlocked ? -1 : 1;
    const sign = passSign;
    const need = radius + pawn.radius;
    const clear = sign > 0 ? pawn.lat >= need : pawn.lat <= -need;
    if (clear) return { forward: scale, strafe: 0 };
    const cap = AVOID_CAP * scale;
    const push = Math.min(cap, Math.max(0, pawn.reach - pawn.d));
    const taken = cap > 0 ? push / cap : 0;
    return { forward: scale * (1 - taken), strafe: sign * push };
  }

  /**
   * Steer the wish around a blocked cell, following the current segment when the
   * pure-pursuit lookahead would cut a corner.
   * @post The candidate order is forward → current waypoint → both slides → the
   *       back point; when all are blocked the wish is the pure-pursuit
   *       `straight` — the host's collision resolves the contact — so the walk
   *       keeps moving and `step` still reports `stuck` after `STUCK_TICKS`
   *       without progress.
   * @why The 1.2 m pure-pursuit point is on the next segment at a turn, so the
   *      yaw cuts the inside corner across cells the 0.5 m probe never saw (the
   *      248 repro: 7 of 42 ticks in a blocked cell; the live walk contacts).
   *      A 0.25 m probe grid cannot represent a half-radius doorway gap, so the
   *      four candidate directions are tried before the straight fallback; an
   *      open door's free strip is tested as a point, not a raster cell; a
   *      zero wish here is the 133 freeze (goap-tasks-28: 61 stuck vs 3).
   * @invariant A wall-parallel walk and the L corner keep every tick's cell free
   *            (test: follower_stays_out_of_blocked_cells).
   * @invariant A sampled point inside an open door's free strip is not a grid
   *            block (test: follower_crosses_a_0_25_door_with_a_passage).
   */
  function fitWish(pose: Pose, yaw: number, forward: number, strafe: number, rightBlocked: boolean, probeM: number): FollowInput {
    const command = (f: number, s: number): FollowInput => {
      const wish = moveIntent(yaw, f, s);
      return { moveX: wish.moveX, moveZ: wish.moveZ, yaw };
    };
    const insidePassage = (x: number, z: number): boolean => {
      for (const passage of passages) {
        if (segmentDistance(x, z, passage.a, passage.b) <= passage.halfWidth) return true;
      }
      return false;
    };
    const blockedAhead = (candidate: FollowInput): boolean => {
      const mag = Math.hypot(candidate.moveX, candidate.moveZ);
      if (!(mag > 1e-4)) return false;
      const dx = candidate.moveX / mag;
      const dz = candidate.moveZ / mag;
      // Sample the whole near segment, not just its end: a corner's blocked cell
      // can sit between the pose and a free lookahead point (the 248 tick-22
      // case, where 0.5 m is already past the wall corner).
      const far = Math.max(PROBE, probeM);
      for (let dist = PROBE_STEP; dist <= far + 1e-9; dist += PROBE_STEP) {
        const x = pose.x + dx * dist;
        const z = pose.z + dz * dist;
        // 257: an open door's strip is a point passage, not a raster cell.
        if (!insidePassage(x, z) && cellBlocked(grid, x, z)) return true;
      }
      const fx = pose.x + dx * far;
      const fz = pose.z + dz * far;
      if (!insidePassage(fx, fz) && cellBlocked(grid, fx, fz)) return true;
      return false;
    };
    const input = command(forward, strafe);
    if (!blockedAhead(input)) return input;
    // The lookahead is on the next segment at a turn: follow this segment's
    // waypoint until the next one is clear, instead of cutting the corner.
    const here = path[index]!;
    if (xz(pose, here) > 1e-6) {
      const toWaypoint = wishTo(pose, here, 1);
      if (!blockedAhead(toWaypoint)) return toWaypoint;
    }
    const away = strafe !== 0 ? -strafe : rightBlocked ? -AVOID_CAP : AVOID_CAP;
    const slide = command(Math.max(forward, 0.2), away);
    if (!blockedAhead(slide)) return slide;
    const mirror = command(Math.max(forward, 0.2), -away);
    if (!blockedAhead(mirror)) return mirror;
    // A corner switched the waypoint within 0.5 m; when the next segment is not
    // clear yet, step back toward the point we came from (the corner) until it is.
    if (index > 0) {
      const back = path[index - 1]!;
      if (xz(pose, back) > 1e-6) {
        const toBack = wishTo(pose, back, 1);
        if (!blockedAhead(toBack)) return toBack;
      }
    }
    // Every direction is blocked. Keep the pure-pursuit wish: a zero wish
    // stalls the walk, the host's collision has no heading to resolve, and
    // `noteProgress` latches `stuck` — the 133 freeze. The straight wish lets
    // the host resolve the contact and still latches `stuck` when the walk
    // truly does not progress (goap-tasks-28: 61 stuck vs 3 for the hold).
    return command(forward, 0);
  }

  /** 324: is a pawn within the body gap of the pose (a dynamic blocker)? */
  function pawnNear(pose: Pose, others: readonly FollowPawn[]): boolean {
    for (const other of others) {
      if (Math.hypot(pose.x - other.x, pose.z - other.z) <= radius + other.radius + 0.3) return true;
    }
    return false;
  }

  /** 319: is the pose at a door aperture (inside or just short of the strip)? */
  function atAperture(pose: Pose): boolean {
    for (const passage of passages) {
      if (segmentDistance(pose.x, pose.z, passage.a, passage.b) <= passage.halfWidth + 0.6) return true;
    }
    return false;
  }

  function noteProgress(pose: Pose, tick: number, others: readonly FollowPawn[]): void {
    if (stuck) return;
    const aperture = atAperture(pose);
    const dynamic = pawnNear(pose, others);
    const window = aperture ? APERTURE_STUCK_TICKS : STUCK_TICKS;
    const dist = xz(pose, path[index]!);
    samples.push({ tick, dist });
    while (samples.length >= 2 && tick - samples[1]!.tick >= window) samples.shift();
    const anchor = samples[0]!;
    if (tick - anchor.tick >= window && anchor.dist - dist < STUCK_PROGRESS) {
      stuck = true;
      stuckReason = dynamic ? "pawn" : aperture ? "aperture" : undefined;
    }
  }

  return { step };
}

function hold(yaw: number): FollowInput {
  return { moveX: 0, moveZ: 0, yaw };
}

function isPoint(point: PathPoint): point is Point {
  return !Array.isArray(point);
}

function asPoint(point: PathPoint): Point {
  if (!isPoint(point)) return { x: point[0], y: point[1], z: point[2] };
  return point;
}

function xz(a: { x: number; z: number }, b: { x: number; z: number }): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

/** Distance from a point to a segment, clamped at the endpoints (rounded ends). */
function segmentDistance(x: number, z: number, a: { x: number; z: number }, b: { x: number; z: number }): number {
  const abx = b.x - a.x;
  const abz = b.z - a.z;
  const len2 = abx * abx + abz * abz;
  if (!(len2 > 1e-12)) return Math.hypot(x - a.x, z - a.z);
  const t = Math.max(0, Math.min(1, ((x - a.x) * abx + (z - a.z) * abz) / len2));
  return Math.hypot(x - (a.x + abx * t), z - (a.z + abz * t));
}

function cellBlocked(grid: Grid, x: number, z: number): boolean {
  if (!(grid.cell > 0) || grid.w <= 0 || grid.h <= 0) return true;
  const i = Math.floor((x - grid.minX) / grid.cell);
  const j = Math.floor((z - grid.minZ) / grid.cell);
  if (i < 0 || j < 0 || i >= grid.w || j >= grid.h) return true;
  return grid.blocked[j * grid.w + i] !== 0;
}

