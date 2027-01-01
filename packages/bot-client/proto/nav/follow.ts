// ARCHITECTURE: R2d — the bot-local full ORCA follower with the shared follower safety (shouldYield/probe/slide/contact-hold).
//   A strategy behind the R1 `Navigate` seam, not a new planner: the preferred velocity comes from the
//   path lookahead, ORCA half-planes adjust it against the visible neighbours, and the 327 portal token
//   still owns the capacity-1 door. The robot plans its velocity from the deterministic velocity book
//   (`nav/velocity.ts`) because the bot world exposes no peer velocity. The shared
//   `src/shared/nav/follow.ts` (the host wanderer, its probes/slides and `shouldYield`) is not edited;
//   the R2d re-expresses the shared safety heuristics (shouldYield, the side probe/slide, the contact-hold) alongside the ORCA; the shared file stays read-only. The portal speed cap
//   (the `doctrine.nav.portalZoneM`/`portalSpeedScale` tunables; the R2d defaults 2.5/0.7) is the only
//   door speed effect here; the queue and the typed failure/one-retry contract stay with the 327 token and
//   the service. The 351 migration passes the `doctrine.nav.*` params (the R2d defaults 3.0/2.0/2.5/0.7/40;
//   the bounds in `brain-genome.ts`) at both makeFollow sites; the named constants are the follower fallbacks.
// Wiring: the two R1 `makeFollow` sites (`nav/move.ts` and `nav/navigate.ts`) call `createBotFollower`;
//   the service creates one `VelocityBook` per brain run and passes it to both; the brain log carries the
//   bounded `ORCA` summary (ticks, constraints, accepted, jumps, contacts).
// Order: `observe` the current poses once per step -> advance the path -> arrival (the 336 contract) ->
//   `terminalScale` (the 409 observed brake; the 470 A creep floor above `ARRIVE_XZ`) ->
//   shared shouldYield/avoid -> ORCA half-planes/linearProgram2 -> the full linearProgram3 fallback -> the shared side-probe/slide fitWish -> the local `FollowInput` -> progress/`stuck`.
// Invariants: the `step(pose, others, nowTick)`/`arrived` contract, the 336 `ARRIVE_XZ` arrival, the
//   fixed virtual tick, sorted peer ids, no wall-clock/random reads; no new planner/fallback; the 470 A
//   creep floor is the `doctrine.nav.creepFloor` tunable (the `gap.ts` precedent, default 0.08) and never
//   applies inside `ARRIVE_XZ`; the 409 approach above the floor is unchanged; the 327 token and
//   typed/one-retry stay; ORCA is not a queue.
import { shouldYield, wishTo, type FollowInput, type FollowPawn, type FollowStep, type Passage, type Pose } from "../../../../src/shared/nav/follow.js";
import { INPUT_HZ, moveIntent } from "../../../../src/shared/look.js";
import { MOVE_ACCEL, MOVE_DT, MOVE_IDLE, MOVE_SPEED, MOVE_TICKS } from "../../../../src/shared/movements.js";
import { createVelocityBook, type VelocityBook } from "./velocity.js";
import type { BotWorld } from "../world.js";
import { dagCollStatsSnapshot, dagColliderFor, noteExceptionTest, type DagCollider } from "./dag-collision.js";
import { createDagRangeSensor } from "./dag-sensor.js";
import { createGapPlanner, type GapCommand, type GapPeer } from "./gap.js";
import { planWedge } from "../../../../src/shared/nav/path.js";
import type { Gate } from "../../../../src/shared/nav/route.js";
import type { ScenePortal } from "../../../../src/shared/scene-graph.js";

/** A world collision box for the follower's exact capsule probe. */
export type FollowerBox = {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
  /** 485: the wall/source id when the caller kept it (collisionBoxes now does). */
  source?: string;
};

/** A path point: the R1 `Walk.points` triple or a named point. */
export type BotPathPoint = readonly [number, number, number] | { x: number; y: number; z: number };

/** 393: the internal follower candidate trace, keyed by the self pawn id across the probe/fork boundary. */
const FOLLOWER_TRACE_KEY = Symbol.for("ce.bot.followerTrace");
type FollowerTraceStore = Map<number, string>;
let followerTraceSeq = 0;

function publishFollowerTrace(selfId: number | undefined, line: string): void {
  if (selfId === undefined) return;
  const holder = globalThis as unknown as Record<symbol, FollowerTraceStore | undefined>;
  let store = holder[FOLLOWER_TRACE_KEY];
  if (store === undefined) {
    store = new Map();
    holder[FOLLOWER_TRACE_KEY] = store;
  }
  store.set(selfId, `seq=${++followerTraceSeq} ${line}`);
}

/** The bot-local follower inputs: the capsule radius, portal zone, ORCA tunables and the per-run velocity book. */
export type BotFollowerOptions = {
  /** Own capsule radius; default is the arena pawn. */
  radius?: number;
  /** The capsule height for the exact box probe. */
  height?: number;
  /** The world collision boxes for the exact capsule probe. */
  boxes?: readonly FollowerBox[];
  /** 520: the static-DAG collider for the exact probe/blockedAhead/wall sampler. */
  collider?: DagCollider;
  /** Extra clearance the exact probe keeps beyond the pawn radius (the plan margin). */
  clearance?: number;
  /** Open door strips (the portal speed cap zone). */
  passages?: readonly Passage[];
  /** The self's pawn id for the velocity book. */
  selfId?: number;
  /** The one fixed-tick book per brain run; the service creates it. */
  velocityBook?: VelocityBook;
  /** 486: the world for the grid-free DAG sensor/gap local. */
  world?: BotWorld;
  /** ORCA neighbour range, meters. */
  neighborDistM?: number;
  /** ORCA time horizon, seconds. */
  timeHorizonS?: number;
  /** The portal speed-cap zone, meters. */
  portalZoneM?: number;
  /** The speed scale inside the portal zone. */
  portalSpeedScale?: number;
  /** The no-progress window, ticks. */
  stuckTicks?: number;
  /** The bounded ORCA/velocity summary; the brain log captures it. */
  log?: (line: string) => void;
  /** 409: the named observed-braking margin (m); the doctrine movement.brakeMarginM. */
  brakeMarginM?: number;
  /**
   * 470 A: the short-path creep floor (the `doctrine.nav.creepFloor`; default 0.08).
   * @why the 409 terminal brake zeros the last ~0.5 m and a 0.10–0.30 m start-wedge goal lives
   *      inside that dead zone; the creep floor moves the pawn while the 409 approach stays above it.
   */
  creepFloor?: number;
};

/** 476: the bot-local step also carries the follower's remaining path and terminal scale
 *  (`terminalScale`: the 409/470 A brake + creep floor) for the pickup tick. */
export type BotFollowStep = FollowStep & { rem: number; scale: number };

/** The follower's one step entry point: the ORCA-advised input for the current fixed tick. */
export type BotFollower = {
  step(pose: Pose, others: readonly FollowPawn[], nowTick: number): BotFollowStep;
};

/** Switch to the next waypoint inside this XZ distance (the R1 path contract). */
const WAYPOINT_XZ = 0.5;
/** And only when the feet are this close in Y. */
const WAYPOINT_Y = 0.6;
/** Pure-pursuit point, meters along the remaining path. */
const LOOKAHEAD = 1.2;
/** Slow inside this distance of a sharp corner. */
const TURN_DISTANCE = 1.5;
const TURN_ANGLE = (60 * Math.PI) / 180;
/** Half speed on a corner (the R1 contract). */
const TURN_SCALE = 0.5;
/** Declare the goal once the feet are inside this ball (the 336 arrival contract). */
const ARRIVE_XZ = 0.2;
/**
 * 470 A: the default short-path creep floor (the `gap.ts` precedent). The 409 terminal brake
 * (`brakeMarginM` 0.5) zeros the last ~0.5 m; a 0.10–0.30 m start-wedge goal lives inside that dead
 * zone. Creep the arrival window so the pawn still moves; the 409 approach is above the floor.
 */
const CREEP_FLOOR = 0.08;
/** 392: the at-rest confirmation is the host's full braking window. */
const SETTLE_TICKS = Math.max(1, Math.ceil((MOVE_TICKS * MOVE_DT) * INPUT_HZ));
/** The no-progress window and threshold. */
const STUCK_PROGRESS = 0.25;
const APERTURE_STUCK_TICKS = 20;
/** The R2 named constants (the review §3 starting defaults). */
export const NEIGHBOR_DIST_M = 3.0;
/** The ORCA time horizon default, seconds (the doctrine overrides it). */
export const TIME_HORIZON_S = 2.0;
/** The portal speed-cap zone default, meters. */
export const PORTAL_ZONE_M = 2.5;
/** The follower speed scale inside the portal zone. */
export const PORTAL_SPEED_SCALE = 0.7;
/** The follower no-progress window, ticks. */
export const STUCK_TICKS = 40;
/** The shared follower's proven safety constants (R2d): the side-push gap/cap, the probes, the side probe. */
const AVOID_GAP = 1.5;
const AVOID_CAP = 0.6;
const PROBE = 0.5;
const PROBE_STEP = 0.25;
const SIDE_PROBE = 0.6;
const RVO_EPSILON = 1e-5;

type Vec = { x: number; z: number };
type OrcaLine = { point: Vec; direction: Vec };
type Point = { x: number; y: number; z: number };
type OrcaResult = { velocity: Vec; constraints: number; accepted: number; lp3: number; full: number; contacts: number };

const vec = (x: number, z: number): Vec => ({ x, z });
const absSq = (a: Vec): number => a.x * a.x + a.z * a.z;
const det = (a: Vec, b: Vec): number => a.x * b.z - a.z * b.x;
const normalize = (a: Vec): Vec => {
  const len = Math.sqrt(absSq(a));
  return len > 0 ? vec(a.x / len, a.z / len) : vec(0, 0);
};
const xz = (a: { x: number; z: number }, b: { x: number; z: number }): number => Math.hypot(a.x - b.x, a.z - b.z);
const asPoint = (p: BotPathPoint): Point => ('x' in p ? { x: p.x, y: p.y, z: p.z } : { x: p[0], y: p[1], z: p[2] });
const hold = (yaw: number): FollowInput => ({ moveX: 0, moveZ: 0, yaw });

/** The ORCA half-plane linear program (RVO2's `linearProgram1`). */
function linearProgram1(
  lines: readonly OrcaLine[],
  lineNo: number,
  radius: number,
  optVelocity: Vec,
  directionOpt: boolean,
): Vec | undefined {
  const line = lines[lineNo]!;
  const dotProduct = line.point.x * line.direction.x + line.point.z * line.direction.z;
  const discriminant = dotProduct * dotProduct + radius * radius - absSq(line.point);
  if (discriminant < 0) return undefined;
  const sqrtDiscriminant = Math.sqrt(discriminant);
  let tLeft = -dotProduct - sqrtDiscriminant;
  let tRight = -dotProduct + sqrtDiscriminant;
  for (let i = 0; i < lineNo; i += 1) {
    const lineI = lines[i]!;
    const denominator = det(line.direction, lineI.direction);
    const numerator = det(vec(lineI.point.x - line.point.x, lineI.point.z - line.point.z), lineI.direction);
    if (Math.abs(denominator) <= RVO_EPSILON) {
      if (numerator < 0) return undefined;
      continue;
    }
    const t = numerator / denominator;
    if (denominator >= 0) tRight = Math.min(tRight, t);
    else tLeft = Math.max(tLeft, t);
    if (tLeft > tRight) return undefined;
  }
  if (directionOpt) {
    if (optVelocity.x * line.direction.x + optVelocity.z * line.direction.z > 0) {
      return vec(line.point.x + line.direction.x * tRight, line.point.z + line.direction.z * tRight);
    }
    return vec(line.point.x + line.direction.x * tLeft, line.point.z + line.direction.z * tLeft);
  }
  const t = line.direction.x * (optVelocity.x - line.point.x) + line.direction.z * (optVelocity.z - line.point.z);
  if (t < tLeft) return vec(line.point.x + line.direction.x * tLeft, line.point.z + line.direction.z * tLeft);
  if (t > tRight) return vec(line.point.x + line.direction.x * tRight, line.point.z + line.direction.z * tRight);
  return vec(line.point.x + line.direction.x * t, line.point.z + line.direction.z * t);
}

/** The nearest velocity to `optVelocity` satisfying the half-planes (RVO2's `linearProgram2`). */
function linearProgram2(
  lines: readonly OrcaLine[],
  radius: number,
  optVelocity: Vec,
  directionOpt: boolean,
): { velocity: Vec; lineFail: number } {
  let result: Vec;
  if (directionOpt) {
    result = vec(optVelocity.x * radius, optVelocity.z * radius);
  } else if (absSq(optVelocity) > radius * radius) {
    const optUnit = normalize(optVelocity);
    result = vec(optUnit.x * radius, optUnit.z * radius);
  } else {
    result = optVelocity;
  }
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (det(line.direction, vec(line.point.x - result.x, line.point.z - result.z)) > 0) {
      const tempResult = result;
      const candidate = linearProgram1(lines, i, radius, optVelocity, directionOpt);
      if (candidate === undefined) {
        result = tempResult;
        return { velocity: result, lineFail: i };
      }
      result = candidate;
    }
  }
  return { velocity: result, lineFail: lines.length };
}

/** The full ORCA feasibility fallback (RVO2's `linearProgram3`): when the nearest velocity violates a
 * later half-plane, project the previous lines through the current one and re-solve. */
function linearProgram3(
  lines: readonly OrcaLine[],
  beginLine: number,
  radius: number,
  optVelocity: Vec,
  directionOpt: boolean,
  result: Vec,
): { velocity: Vec; lineFail: number; used: number } {
  let velocity = result;
  let distance = 0;
  let used = 0;
  for (let i = beginLine; i < lines.length; i += 1) {
    const lineI = lines[i]!;
    if (det(lineI.direction, vec(lineI.point.x - velocity.x, lineI.point.z - velocity.z)) > distance) {
      const projLines: OrcaLine[] = [];
      for (let j = 0; j < i; j += 1) {
        const lineJ = lines[j]!;
        const determinant = det(lineI.direction, lineJ.direction);
        let projLine: OrcaLine;
        if (Math.abs(determinant) <= RVO_EPSILON) {
          if (lineI.direction.x * lineJ.direction.x + lineI.direction.z * lineJ.direction.z > 0) continue;
          projLine = {
            point: vec(0.5 * (lineI.point.x + lineJ.point.x), 0.5 * (lineI.point.z + lineJ.point.z)),
            direction: normalize(vec(lineJ.direction.x - lineI.direction.x, lineJ.direction.z - lineI.direction.z)),
          };
        } else {
          const detPoint = det(lineJ.direction, vec(lineI.point.x - lineJ.point.x, lineI.point.z - lineJ.point.z));
          projLine = {
            point: vec(
              lineI.point.x + (detPoint / determinant) * lineI.direction.x,
              lineI.point.z + (detPoint / determinant) * lineI.direction.z,
            ),
            direction: normalize(vec(lineJ.direction.x - lineI.direction.x, lineJ.direction.z - lineI.direction.z)),
          };
        }
        projLines.push(projLine);
      }
      const tempVelocity = velocity;
      const projected = linearProgram2(projLines, radius, optVelocity, directionOpt);
      used += 1;
      if (projected.lineFail >= projLines.length) velocity = projected.velocity;
      else velocity = tempVelocity;
      distance = det(lineI.direction, vec(lineI.point.x - velocity.x, lineI.point.z - velocity.z));
    }
  }
  return { velocity, lineFail: lines.length, used };
}

/**
 * The full ORCA: build the reciprocal half-planes against the visible neighbours, take the nearest
 * feasible velocity to the preferred one (`linearProgram2`), and run the `linearProgram3` feasibility
 * fallback when the partial result violates a later half-plane. The report names the LP counts.
 */
function computeOrca(
  pose: Pose,
  selfVelocity: Vec,
  others: readonly FollowPawn[],
  peerVelocity: (id: number | undefined) => Vec,
  preferred: Vec,
  radius: number,
  maxSpeed: number,
  neighborDist: number,
  timeHorizon: number,
  timeStep: number,
): OrcaResult {
  const lines: OrcaLine[] = [];
  const invTimeHorizon = 1 / timeHorizon;
  const neighborSq = neighborDist * neighborDist;
  let contacts = 0;
  for (const other of others) {
    if (!(other.radius > 0) || !Number.isFinite(other.x) || !Number.isFinite(other.z)) continue;
    const relPos = vec(other.x - pose.x, other.z - pose.z);
    const distSq = absSq(relPos);
    if (distSq > neighborSq) continue;
    const otherVelocity = peerVelocity(other.id);
    const relVel = vec(selfVelocity.x - otherVelocity.x, selfVelocity.z - otherVelocity.z);
    const combined = radius + other.radius;
    const combinedSq = combined * combined;
    const line: OrcaLine = { point: vec(0, 0), direction: vec(0, 0) };
    if (distSq > combinedSq) {
      const w = vec(relVel.x - invTimeHorizon * relPos.x, relVel.z - invTimeHorizon * relPos.z);
      const wLenSq = absSq(w);
      const dot = w.x * relPos.x + w.z * relPos.z;
      if (dot < 0 && dot * dot > combinedSq * wLenSq) continue;
      contacts += 1;
      const leg = Math.sqrt(Math.max(0, distSq - combinedSq));
      if (det(relPos, w) > 0) {
        line.direction = normalize(vec(relPos.x * leg - relPos.z * combined, relPos.x * combined + relPos.z * leg));
      } else {
        line.direction = normalize(vec(relPos.x * leg + relPos.z * combined, -relPos.x * combined + relPos.z * leg));
      }
      const dotVel = relVel.x * line.direction.x + relVel.z * line.direction.z;
      const u = vec(dotVel * line.direction.x - relVel.x, dotVel * line.direction.z - relVel.z);
      line.point = vec(selfVelocity.x + 0.5 * u.x, selfVelocity.z + 0.5 * u.z);
    } else {
      contacts += 1;
      const invTimeStep = 1 / timeStep;
      const w = vec(relVel.x - invTimeStep * relPos.x, relVel.z - invTimeStep * relPos.z);
      const wLen = Math.sqrt(absSq(w));
      const unitW = wLen > 0 ? vec(w.x / wLen, w.z / wLen) : vec(0, 0);
      line.direction = vec(unitW.z, -unitW.x);
      const u = vec((combined * invTimeStep - wLen) * unitW.x, (combined * invTimeStep - wLen) * unitW.z);
      line.point = vec(selfVelocity.x + 0.5 * u.x, selfVelocity.z + 0.5 * u.z);
    }
    lines.push(line);
  }
  const result = linearProgram2(lines, maxSpeed, preferred, false);
  let velocity = result.velocity;
  let accepted = result.lineFail < lines.length ? result.lineFail : lines.length;
  let lp3 = 0;
  let full = 0;
  if (result.lineFail < lines.length) {
    const fallback = linearProgram3(lines, result.lineFail, maxSpeed, preferred, false, result.velocity);
    velocity = fallback.velocity;
    lp3 = fallback.used;
    full = 1;
    accepted = lines.length;
  }
  return { velocity, constraints: lines.length, accepted, lp3, full, contacts };
}

function segmentDistance(x: number, z: number, a: { x: number; z: number }, b: { x: number; z: number }): number {
  const abx = b.x - a.x;
  const abz = b.z - a.z;
  const len2 = abx * abx + abz * abz;
  if (!(len2 > 1e-8)) return Math.hypot(x - a.x, z - a.z);
  const t = Math.max(0, Math.min(1, ((x - a.x) * abx + (z - a.z) * abz) / len2));
  return Math.hypot(x - (a.x + abx * t), z - (a.z + abz * t));
}

/**
 * Build the bot-local follower for one walk. The path is the planned route and the peers are the ORCA
 * constraints; every obstacle probe is an exact capsule/AABB test, with the 486 DAG sensor/gap local
 * replacing the removed occupancy grid.
 */
export function createBotFollower(pathIn: readonly BotPathPoint[], opts: BotFollowerOptions = {}): BotFollower {
  const path = pathIn.map(asPoint);
  const radius = opts.radius !== undefined && opts.radius > 0 ? opts.radius : 0.5;
  const height = opts.height !== undefined && opts.height > 0 ? opts.height : 1.8;
  const boxes = opts.boxes ?? [];
  // 520: the static buildings/rooms source is the DAG collider; the boxes are
  // the AABB exception (lifts + shut doors at the follower's sites).
  const collider = opts.collider ?? (opts.world !== undefined ? dagColliderFor(opts.world) : undefined);
  const clearance = opts.clearance !== undefined && opts.clearance >= 0 ? opts.clearance : 0;
  const probeRadius = radius + clearance;
  const passages = opts.passages ?? [];
  const book = opts.velocityBook ?? createVelocityBook();
  const neighborDist = opts.neighborDistM ?? NEIGHBOR_DIST_M;
  const timeHorizon = opts.timeHorizonS ?? TIME_HORIZON_S;
  const portalZone = opts.portalZoneM ?? PORTAL_ZONE_M;
  const portalSpeedScale = opts.portalSpeedScale ?? PORTAL_SPEED_SCALE;
  const stuckTicks = opts.stuckTicks ?? STUCK_TICKS;
  const brakeMarginM = opts.brakeMarginM !== undefined && opts.brakeMarginM >= 0 ? opts.brakeMarginM : 0.5;
  const creepFloor = opts.creepFloor !== undefined && opts.creepFloor >= 0 ? opts.creepFloor : CREEP_FLOOR;
  const selfId = opts.selfId;
  const log = opts.log;
  /** +1 passes on the right (the shared R1 safety); held until the pawn is behind. */
  let passSign = 0;
  let index = 0;
  let samples: Array<{ tick: number; dist: number }> = [];
  let stuck = false;
  let stuckReason: "aperture" | "pawn" | undefined;
  let settleTicks = 0;
  let fitLog = "";
  let ticks = 0;
  let constraints = 0;
  let accepted = 0;
  let lp3 = 0;
  let full = 0;
  let contacts = 0;
  const world = opts.world;
  let gapMode = false;
  let gapHeading: number | undefined;
  const sceneGraph = world?.sceneGraph();
  const gapSensor = world
    ? createDagRangeSensor(world, {
      mode: "sliding",
      cacheScope: "per-bot",
      rays: 24,
      fovDeg: 200,
      rangeM: 12,
      lookaheadM: 0.8,
      rayBudget: 12,
      saccadeRays: 12,
      tickMs: 50,
    })
    : undefined;
  const gapPlanner = world
    ? createGapPlanner({
      radius,
      minGapM: radius * 2 + 0.05,
      narrowM: radius * 2 + 0.4,
      arriveM: 0.2,
      brakeMarginM: 0.1,
      peerM: neighborDist,
      timeHorizonS: timeHorizon,
      maxSpeedMps: MOVE_SPEED,
      escape: (at) => {
        if (!sceneGraph) return undefined;
        const view = {
          aabbs: world.aabbs.filter((box) => {
            const source = box.source ?? "";
            return !(source.endsWith("-box") || source === "aabb");
          }),
          doors: world.doors().flatMap((state) => {
            const body = world.doorBody(state.id);
            return body ? [{ ...body, open: state.open, locked: state.locked }] : [];
          }),
          pawnRadius: world.pawnRadius,
          pawnHeight: world.pawnHeight,
        };
        const gate = (portal: ScenePortal): Gate => {
          if (portal.kind !== "door") return "open";
          const base = portal.door ?? portal.id;
          const state = world.door(base) ?? world.door(`${base}-0`);
          if (!state) {
            if (world.door(`${base}-0`) !== undefined) return "closed-unlocked";
            return portal.locked === true ? "locked" : "closed-unlocked";
          }
          if (state.open) return "open";
          if (state.locked) return "locked";
          return "closed-unlocked";
        };
        const wedge = planWedge(sceneGraph, at, gate, {
          view,
          cabs: world.cabs(),
          clearance,
          maxM: 2.0,
        });
        if (!wedge.ok) return { ok: false, reason: wedge.reason, maxM: 2.0 };
        const clear = wedge.points[wedge.points.length - 1]!;
        const prev = wedge.points[wedge.points.length - 2] ?? at;
        let target = { x: clear[0], z: clear[2] };
        const dx = clear[0] - prev[0];
        const dz = clear[2] - prev[2];
        const len = Math.hypot(dx, dz);
        if (len > 1e-6) {
          const ext = { x: clear[0] + (dx / len) * 0.2, z: clear[2] + (dz / len) * 0.2 };
          const same = world.placeOf({ x: ext.x, y: at.y, z: ext.z })?.id === wedge.placeId;
          if (same && !exactBlocked(ext.x, at.y, ext.z)) target = ext;
        }
        return {
          ok: true,
          points: wedge.points,
          clear: { x: clear[0], z: clear[2] },
          target,
          placeId: wedge.placeId,
          maxM: 2.0,
        };
      },
    })
    : undefined;

  // 485: the proto wall-contact/stuck classifier (diagnostic only; no input change).
  // The command-suite's COLLIDE/CONTACT sampler is the probe; this is the bot's own
  // exact capsule/contact face, the direct-vs-graze wish test, the plan segment/goal,
  // the contact/still/stuck clocks and the follower scalars carried in the FOLLOWER trace.
  const tickMs485 = 1000 / INPUT_HZ;
  type WallInfo485 = {
    source: string;
    face: string;
    nx: number;
    nz: number;
    dist: number;
    pen: number;
    probePen: number;
    into: number;
    direct: boolean;
    graze: boolean;
  };
  let wallInfo485: WallInfo485 | undefined;
  let wallSince485: number | undefined;
  let stillSince485 = 0;
  let lastPose485: { x: number; z: number } | undefined;
  let stuckSince485: number | undefined;
  let lastStuck485 = false;
  function boxSource485(box: FollowerBox): string {
    if (typeof box.source === "string" && box.source.length > 0) return box.source;
    if (world) {
      for (const a of world.aabbs) {
        if (a.minX === box.minX && a.maxX === box.maxX && a.minZ === box.minZ && a.maxZ === box.maxZ) {
          const s = (a as { source?: string }).source;
          if (s !== undefined && s.length > 0) return s;
        }
      }
    }
    return "box";
  }
  /** 509: the nearest wall at the current pose; the away normal (from the wall to the self). */
  function wallNear485(pose: Pose, probe: number): { source: string; nx: number; nz: number; dist: number; face: string } | undefined {
    let best: { source: string; nx: number; nz: number; dist: number; face: string } | undefined;
    // 520: the static DAG surface competes with the exception boxes.
    const staticHit = collider?.staticNearest(pose.x, pose.y, pose.z, probe, height, 0.05);
    if (staticHit !== undefined) {
      best = { source: staticHit.source, nx: staticHit.nx, nz: staticHit.nz, dist: staticHit.dist, face: staticHit.face };
    }
    for (const box of boxes) {
      if (box.maxY <= pose.y + 0.05 || box.minY >= pose.y + height) {
        noteExceptionTest(false);
        continue;
      }
      const cx = Math.max(box.minX, Math.min(pose.x, box.maxX));
      const cz = Math.max(box.minZ, Math.min(pose.z, box.maxZ));
      const dx = pose.x - cx;
      const dz = pose.z - cz;
      const dist = Math.hypot(dx, dz);
      const hit = dist <= probe + 1e-9;
      noteExceptionTest(hit);
      if (!hit) continue;
      if (best === undefined || dist < best.dist) {
        const face = pose.x <= box.minX ? "-x" : pose.x >= box.maxX ? "+x" : pose.z <= box.minZ ? "-z" : pose.z >= box.maxZ ? "+z" : "inside";
        best = { source: boxSource485(box), nx: dist > 1e-6 ? dx / dist : 0, nz: dist > 1e-6 ? dz / dist : 0, dist, face };
      }
    }
    return best;
  }
  function stillAt485(pose: Pose, nowTick: number): void {
    if (lastPose485 === undefined || Math.hypot(pose.x - lastPose485.x, pose.z - lastPose485.z) > 0.01) {
      lastPose485 = { x: pose.x, z: pose.z };
      stillSince485 = nowTick;
    }
  }
  function contactAt485(pose: Pose, nowTick: number, moveX: number, moveZ: number): void {
    let best: { source: string; cx: number; cz: number; dist: number; face: string } | undefined;
    // 520: the static DAG surface competes with the exception boxes.
    const staticHit = collider?.staticNearest(pose.x, pose.y, pose.z, probeRadius, height, 0.05);
    if (staticHit !== undefined) {
      best = {
        source: staticHit.source,
        cx: pose.x - staticHit.nx * staticHit.dist,
        cz: pose.z - staticHit.nz * staticHit.dist,
        dist: staticHit.dist,
        face: staticHit.face,
      };
    }
    for (const box of boxes) {
      if (box.maxY <= pose.y + 0.05 || box.minY >= pose.y + height) {
        noteExceptionTest(false);
        continue;
      }
      const cx = Math.max(box.minX, Math.min(pose.x, box.maxX));
      const cz = Math.max(box.minZ, Math.min(pose.z, box.maxZ));
      const dist = Math.hypot(pose.x - cx, pose.z - cz);
      const hit = dist <= probeRadius + 1e-9;
      noteExceptionTest(hit);
      if (!hit) continue;
      if (best === undefined || dist < best.dist) {
        const face = pose.x <= box.minX ? "-x" : pose.x >= box.maxX ? "+x" : pose.z <= box.minZ ? "-z" : pose.z >= box.maxZ ? "+z" : "inside";
        best = { source: boxSource485(box), cx, cz, dist, face };
      }
    }
    if (best === undefined) {
      if (wallInfo485 !== undefined && log !== undefined) {
        log(`WALL end source=${wallInfo485.source} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} t=${nowTick}`);
      }
      wallInfo485 = undefined;
      wallSince485 = undefined;
      return;
    }
    const dx = pose.x - best.cx;
    const dz = pose.z - best.cz;
    const nx = best.dist > 1e-6 ? dx / best.dist : 0;
    const nz = best.dist > 1e-6 ? dz / best.dist : 0;
    const mag = Math.hypot(moveX, moveZ);
    const into = mag > 1e-4 ? (moveX / mag) * nx + (moveZ / mag) * nz : 0;
    const source = best.source;
    const direct = best.dist <= radius + 0.02 && into < -0.15;
    const graze = !direct && best.dist <= probeRadius + 0.02;
    const next: WallInfo485 = {
      source,
      face: best.face,
      nx,
      nz,
      dist: best.dist,
      pen: Math.max(0, radius - best.dist),
      probePen: Math.max(0, probeRadius - best.dist),
      into,
      direct,
      graze,
    };
    if (wallInfo485 === undefined || wallInfo485.source !== source || wallInfo485.face !== best.face) {
      if (log !== undefined) {
        log(`WALL start source=${source} face=${best.face} normal=${nx.toFixed(2)},${nz.toFixed(2)} dist=${best.dist.toFixed(3)} pen=${next.pen.toFixed(3)} probePen=${next.probePen.toFixed(3)} into=${into.toFixed(2)} direct=${direct ? 1 : 0} graze=${graze ? 1 : 0} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} t=${nowTick}`);
      }
      wallSince485 = nowTick;
    }
    wallInfo485 = next;
    if (wallSince485 === undefined) wallSince485 = nowTick;
  }
  function wallTrace485(nowTick: number): string {
    const wall = wallInfo485;
    const goal = path.length > 0 ? path[path.length - 1] : undefined;
    const prev = path.length > 0 ? path[Math.max(0, Math.min(index, path.length - 1) - 1)] : undefined;
    const cur = path.length > 0 ? path[Math.min(index, path.length - 1)] : undefined;
    const goalText = goal === undefined ? "-" : `${goal.x.toFixed(2)},${goal.z.toFixed(2)}`;
    const segText = prev === undefined || cur === undefined
      ? "-"
      : `${prev.x.toFixed(2)},${prev.z.toFixed(2)}>${cur.x.toFixed(2)},${cur.z.toFixed(2)}`;
    return (
      `wall=${wall?.source ?? "-"} face=${wall?.face ?? "-"} wallN=${wall ? `${wall.nx.toFixed(2)},${wall.nz.toFixed(2)}` : "-"} ` +
      `pen=${(wall?.pen ?? 0).toFixed(3)} probePen=${(wall?.probePen ?? 0).toFixed(3)} into=${(wall?.into ?? 0).toFixed(2)} ` +
      `direct=${wall?.direct ? 1 : 0} graze=${wall?.graze ? 1 : 0} ` +
      `contactMs=${wallSince485 !== undefined ? ((nowTick - wallSince485) * tickMs485).toFixed(0) : "0"} ` +
      `stillMs=${((nowTick - stillSince485) * tickMs485).toFixed(0)} ` +
      `stuckMs=${stuckSince485 !== undefined ? ((nowTick - stuckSince485) * tickMs485).toFixed(0) : "0"} ` +
      `creep=${creepFloor.toFixed(2)} goal=${goalText} seg=${segText}`
    );
  }

  /** The 391 exact capsule probe over the static DAG and the exception boxes. */
  function exactBlocked(x: number, y: number, z: number): boolean {
    // 520: the static buildings/rooms source is the DAG (the same 0.05 m y
    // tolerance as the 485/509 box probe); the exception AABBs stay.
    if (collider !== undefined && collider.staticBlocked(x, y, z, probeRadius, height, 0.05)) return true;
    for (const box of boxes) {
      if (box.maxY <= y + 0.05 || box.minY >= y + height) {
        noteExceptionTest(false);
        continue;
      }
      const nx = x < box.minX ? box.minX : x > box.maxX ? box.maxX : x;
      const nz = z < box.minZ ? box.minZ : z > box.maxZ ? box.maxZ : z;
      const dx = x - nx;
      const dz = z - nz;
      const hit = dx * dx + dz * dz <= probeRadius * probeRadius;
      noteExceptionTest(hit);
      if (hit) return true;
    }
    return false;
  }

  /** True when the straight segment to the next node is capsule-clear. */
  function straightClearTo(pose: Pose, target: { x: number; y: number; z: number }): boolean {
    if (world) {
      const a = world.placeOf({ x: pose.x, y: pose.y, z: pose.z })?.id;
      const b = world.placeOf({ x: target.x, y: target.y, z: target.z })?.id;
      if (a !== undefined && b !== undefined && a !== b) return false;
    }
    const dx = target.x - pose.x;
    const dz = target.z - pose.z;
    const dy = target.y - pose.y;
    const dist = Math.hypot(dx, dz);
    if (dist < 1e-6) return true;
    for (let d = 0.1; d <= dist + 1e-9; d += 0.1) {
      const t = Math.min(1, d / dist);
      if (exactBlocked(pose.x + dx * t, pose.y + dy * t, pose.z + dz * t)) return false;
    }
    return true;
  }

  /** The DAG sensor/gap command toward one waypoint (the grid-free local). */
  function gapCommand(
    pose: Pose,
    goal: { x: number; z: number },
    others: readonly FollowPawn[],
    escapeNow: boolean,
  ): GapCommand | undefined {
    if (!gapSensor || !gapPlanner) return undefined;
    const selfV = book.selfVelocity();
    const speedMps = Math.hypot(selfV.x, selfV.z);
    const scan = gapSensor.scan(pose, goal, { speedMps, plannedHeading: gapHeading });
    const peers: GapPeer[] = others.map((other) => {
      const v = book.velocityOf(other.id);
      return { x: other.x, z: other.z, id: other.id, radius: other.radius, vx: v.x, vz: v.z };
    });
    const cmd = gapPlanner.plan(scan, pose, goal, peers, {
      speedMps,
      selfVx: selfV.x,
      selfVz: selfV.z,
      escapeNow,
    });
    gapHeading = cmd.targetHeading;
    return cmd;
  }

  function advance(pose: Pose): void {
    while (index < path.length - 1) {
      const here = path[index]!;
      const close = xz(pose, here) <= WAYPOINT_XZ && Math.abs(pose.y - here.y) < WAYPOINT_Y;
      if (close || passed(pose)) index += 1;
      else break;
    }
  }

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

  function nearPortal(pose: Pose): boolean {
    for (const passage of passages) {
      if (segmentDistance(pose.x, pose.z, passage.a, passage.b) <= portalZone) return true;
    }
    return false;
  }

  function atAperture(pose: Pose): boolean {
    for (const passage of passages) {
      if (segmentDistance(pose.x, pose.z, passage.a, passage.b) <= passage.halfWidth + 0.6) return true;
    }
    return false;
  }

  function pawnNear(pose: Pose, others: readonly FollowPawn[]): boolean {
    for (const other of others) {
      if (Math.hypot(pose.x - other.x, pose.z - other.z) <= radius + other.radius + 0.3) return true;
    }
    return false;
  }

  function noteProgress(pose: Pose, tick: number, others: readonly FollowPawn[], blocked: boolean): void {
    if (stuck) return;
    // 510: a clear/avoidance fit (forward/slide/mirror/back/gap) is not the
    // follower's stuck; the 485/509 STUCK episodes were the no-progress to the
    // path point while the follower was still commanding a clear/avoidance
    // motion. Only a blocked fit (hold:blocked) can set the stuck now.
    if (!blocked) {
      samples = [];
      return;
    }
    const aperture = atAperture(pose);
    const dynamic = pawnNear(pose, others);
    const window = aperture ? APERTURE_STUCK_TICKS : stuckTicks;
    const dist = xz(pose, path[index]!);
    samples.push({ tick, dist });
    while (samples.length >= 2 && tick - samples[1]!.tick >= window) samples.shift();
    const anchor = samples[0]!;
    if (tick - anchor.tick >= window && anchor.dist - dist < STUCK_PROGRESS) {
      stuck = true;
      stuckReason = dynamic ? "pawn" : aperture ? "aperture" : undefined;
    }
  }

  /**
   * The shared follower's proven side-push safety (R2d): the nearest pawn inside the body gap pushes
   * the wish laterally; the 324 `shouldYield` priority lets the lower id lead (the higher id yields).
   */
  function avoid(
    pose: Pose,
    others: readonly FollowPawn[],
    scale: number,
    fx: number,
    fz: number,
    rx: number,
    rz: number,
    rightBlocked: boolean,
  ): { forward: number; strafe: number; yielded: boolean } {
    let nearest = Infinity;
    let pawn: { d: number; reach: number; along: number; lat: number; radius: number; other: FollowPawn } | undefined;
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
        other,
      };
    }
    if (!pawn || !(pawn.along > -0.25)) {
      passSign = 0;
      return { forward: scale, strafe: 0, yielded: false };
    }
    // R2d: the shared 324 priority — the lower id leads; the higher id yields (the side push).
    if (!shouldYield(selfId, pawn.other)) {
      passSign = 0;
      return { forward: scale, strafe: 0, yielded: false };
    }
    if (passSign === 0) passSign = rightBlocked ? -1 : 1;
    const sign = passSign;
    const need = radius + pawn.radius;
    const clear = sign > 0 ? pawn.lat >= need : pawn.lat <= -need;
    if (clear) return { forward: scale, strafe: 0, yielded: true };
    const cap = AVOID_CAP * scale;
    const push = Math.min(cap, Math.max(0, pawn.reach - pawn.d));
    const taken = cap > 0 ? push / cap : 0;
    return { forward: scale * (1 - taken), strafe: sign * push, yielded: true };
  }

  /**
   * The shared follower's safe steering (391): every candidate must pass the clearance probe
   * against the raster and open-door strips; if none is clear it holds and reports blocked so
   * the step returns stuck (no unchecked straight wish).
   */
  function fitWish(
    pose: Pose,
    yaw: number,
    forward: number,
    strafe: number,
    rightBlocked: boolean,
    probeM: number,
    others: readonly FollowPawn[],
  ): { input: FollowInput; blocked: boolean } {
    const attempts: string[] = [];
    const command = (f: number, s: number): FollowInput => {
      const wish = moveIntent(yaw, f, s);
      return { moveX: wish.moveX, moveZ: wish.moveZ, yaw };
    };
    const blockedAhead = (candidate: FollowInput): boolean => {
      const mag = Math.hypot(candidate.moveX, candidate.moveZ);
      if (!(mag > 1e-4)) return false;
      const dx = candidate.moveX / mag;
      const dz = candidate.moveZ / mag;
      const far = Math.max(PROBE, probeM);
      // 391: exact capsule-vs-AABB clearance at 0.1 m (no occupancy grid).
      // 520: the static DAG is the static collision source too, so probe when the
      // DAG exists even when the exception list is empty.
      if (boxes.length > 0 || (collider !== undefined && collider.chunks > 0)) {
        for (let dist = 0.1; dist <= far + 1e-9; dist += 0.1) {
          if (exactBlocked(pose.x + dx * dist, pose.y, pose.z + dz * dist)) return true;
        }
      }
      return false;
    };
    // 509: if the current capsule is already penetrating a wall by >5 cm, back
    // out along the wall normal before any path/gap command. The 6 cm probe
    // backout was too aggressive (it broke the path progress); the exact gap
    // clearance guard below is the primary fix, this is the residual backout.
    const wallHere = wallNear485(pose, Math.max(0, radius - 0.05));
    if (wallHere !== undefined) {
      const awayInput: FollowInput = { moveX: wallHere.nx, moveZ: wallHere.nz, yaw };
      if (Math.hypot(awayInput.moveX, awayInput.moveZ) > 1e-4 && !blockedAhead(awayInput)) {
        fitLog = "backout:clear";
        return { input: awayInput, blocked: false };
      }
      attempts.push("backout:blocked");
    }
    if (gapMode) {
      const target = path[index]!;
      if (!straightClearTo(pose, target)) {
        const gap = gapCommand(pose, target, others, false);
        if (gap) {
          const gapInput: FollowInput =
            gap.status === "arrived" ? hold(pose.yaw) : { moveX: gap.moveX, moveZ: gap.moveZ, yaw: gap.yaw };
          // 509: the gap `go` must pass the same exact-clearance guard; the
          // 485's 0.157 m penetrations were the unguarded gap `go` at the wall.
          if (gap.status === "arrived" || !blockedAhead(gapInput)) {
            fitLog = `gap=${gap.status} target=${target.x.toFixed(2)},${target.z.toFixed(2)} ${gap.reason}`;
            return { input: gapInput, blocked: false };
          }
          attempts.push("gap:blocked");
        }
      }
      gapMode = false;
    }
    const input = command(forward, strafe);
    if (!blockedAhead(input)) {
      fitLog = `${attempts.length > 0 ? `${attempts.join(",")},` : ""}forward:clear`;
      return { input, blocked: false };
    }
    attempts.push("forward:blocked");
    const here = path[index]!;
    if (xz(pose, here) > 1e-6) {
      const toWaypoint = wishTo(pose, here, 1);
      if (!blockedAhead(toWaypoint)) {
        fitLog = `${attempts.length > 0 ? `${attempts.join(",")},` : ""}waypoint:clear`;
        return { input: toWaypoint, blocked: false };
      }
      attempts.push("waypoint:blocked");
    }
    const away = strafe !== 0 ? -strafe : rightBlocked ? -AVOID_CAP : AVOID_CAP;
    const slide = command(Math.max(forward, 0.2), away);
    if (!blockedAhead(slide)) {
      fitLog = `${attempts.length > 0 ? `${attempts.join(",")},` : ""}slide:clear`;
      return { input: slide, blocked: false };
    }
    attempts.push("slide:blocked");
    const mirror = command(Math.max(forward, 0.2), -away);
    if (!blockedAhead(mirror)) {
      fitLog = `${attempts.length > 0 ? `${attempts.join(",")},` : ""}mirror:clear`;
      return { input: mirror, blocked: false };
    }
    attempts.push("mirror:blocked");
    if (index > 0) {
      const back = path[index - 1]!;
      if (xz(pose, back) > 1e-6) {
        const toBack = wishTo(pose, back, 1);
        if (!blockedAhead(toBack)) {
          fitLog = `${attempts.length > 0 ? `${attempts.join(",")},` : ""}back:clear`;
          return { input: toBack, blocked: false };
        }
        attempts.push("back:blocked");
      }
    }
    // 486: the DAG sensor/gap local replaces the grid's last-resort hold.
    if (gapSensor && gapPlanner) {
      gapMode = true;
      const target = path[index]!;
      const gap = gapCommand(pose, target, others, true);
      if (gap) {
        const gapInput: FollowInput =
          gap.status === "arrived" ? hold(pose.yaw) : { moveX: gap.moveX, moveZ: gap.moveZ, yaw: gap.yaw };
        if (gap.status === "arrived" || !blockedAhead(gapInput)) {
          fitLog = `${attempts.length > 0 ? `${attempts.join(",")},` : ""}gap=${gap.status} target=${target.x.toFixed(2)},${target.z.toFixed(2)} ${gap.reason}`;
          return { input: gapInput, blocked: false };
        }
        attempts.push("gap:blocked");
      }
      gapMode = false;
    }
    fitLog = `${attempts.length > 0 ? `${attempts.join(",")},` : ""}hold:blocked`;
    return { input: hold(yaw), blocked: true };
  }

  /**
   * 520: the per-seat periodic DAGCOLL summary (file-only: the command host's
   * log writes non-milestone lines to the command-suite log, not the console).
   * `seat` is the follower's self pawn id; the command-suite's `shell[index]`
   * prefix identifies the shell seat. The static counters are the whole
   * bot-client process (one command host per worker in the 512/16-worker shell).
   */
  function logDagColl(): void {
    if (log === undefined) return;
    const s = dagCollStatsSnapshot();
    const regions = world?.regions?.();
    const regionRadius = regions?.radius;
    log(
      `DAGCOLL seat=${selfId ?? "-"} calls=${s.calls} staticHits=${s.staticHits} exception=${s.exception} ` +
        `staticAabbReads=${s.staticAabbReads} exceptionAabbReads=${s.exceptionAabbReads} ms=${s.ms.toFixed(1)} ` +
        `chunks=${collider?.chunks ?? 0} dag=${collider?.dag !== undefined ? 1 : 0} hash=${world?.spatialDagHash?.() ?? "-"} ` +
        `regions=${world?.regionsHash?.() ?? "-"} regionsRadius=${regionRadius !== undefined ? regionRadius : "-"} ` +
        `static=${s.staticClassified} exceptionBoxes=${s.exceptionClassified} props=${s.props} lifts=${s.lifts} ` +
        `generic=${s.generic} unnamed=${s.unnamed} exceptionHits=${s.exceptionHits} ` +
        `standFree=${s.standFree} collisionBoxes=${s.collisionBoxes} navView=${s.navView}`,
    );
  }

  function logSummary(pose: Pose): void {
    if (log === undefined) return;
    log(
      `ORCA ticks=${ticks} constraints=${constraints} accepted=${accepted} lp3=${lp3} full=${full} jumps=${book.jumps} contacts=${contacts} ` +
        `params=nD=${neighborDist}/tH=${timeHorizon}/pZ=${portalZone}/pS=${portalSpeedScale}/sT=${stuckTicks} ` +
        `path=${Math.min(index + 1, path.length)}/${path.length} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)}`,
    );
  }

  /** The 520 periodic DAGCOLL cadence (10 s at the 20 Hz input tick). */
  const DAGCOLL_LOG_TICKS = 200;

  /** 393: the nearest peer velocity-book values inside the ORCA neighbour range. */
  function peerTrace(pose: Pose, others: readonly FollowPawn[]): string {
    const rows: Array<{ id: number; d: number; v: Vec }> = [];
    for (const other of others) {
      if (other.id === undefined || other.id === selfId) continue;
      if (!Number.isFinite(other.x) || !Number.isFinite(other.z)) continue;
      const d = Math.hypot(other.x - pose.x, other.z - pose.z);
      if (!(d <= neighborDist)) continue;
      rows.push({ id: other.id, d, v: book.velocityOf(other.id) });
    }
    rows.sort((a, b) => a.d - b.d);
    const text = rows.slice(0, 4).map((row) => `${row.id}:${row.d.toFixed(1)}:${row.v.x.toFixed(2)},${row.v.z.toFixed(2)}`).join(";");
    return text.length > 0 ? text : "-";
  }

  /** 392: cap the wish speed from the remaining path and the host's stopping law. */
  function terminalScale(pose: Pose): number {
    // 408: close the approach on the host's observed state. The allowed speed is the
    // stopping law for what is actually left, and the host's next tick at the observed
    // self speed is reserved before braking (the observed input/inertia, not only the
    // planned remaining).
    const selfV = book.selfVelocity();
    const selfMps = Math.hypot(selfV.x, selfV.z) * INPUT_HZ;
    const decel = MOVE_ACCEL / MOVE_DT;
    const rem = remaining(pose);
    const brakeDistance = Math.max(0, rem - ARRIVE_XZ);
    const observedBrake = Math.max(0, brakeDistance - selfMps * MOVE_DT - brakeMarginM);
    const allowed = Math.sqrt(2 * decel * observedBrake);
    const scale = Math.min(1, allowed / MOVE_SPEED);
    return rem > ARRIVE_XZ && scale < creepFloor ? creepFloor : scale;
  }

  function settled(pose: Pose, nowTick: number): boolean {
    // 392: book.observe was called at the top of step; this is the sampled self
    // speed for the current virtual tick, not the desired velocity.
    void pose;
    void nowTick;
    const v = book.selfVelocity();
    // VelocityBook is per virtual tick; MOVE_IDLE is m/s at MOVE_DT.
    return Math.hypot(v.x, v.z) <= MOVE_IDLE * MOVE_DT;
  }

  function step(pose: Pose, others: readonly FollowPawn[], nowTick: number): BotFollowStep {
    ticks += 1;
    if (ticks % DAGCOLL_LOG_TICKS === 0) logDagColl();
    book.observe(nowTick, { id: opts.selfId, x: pose.x, z: pose.z }, others);
    const selfV = book.selfVelocity();
    const selfMps = Math.hypot(selfV.x, selfV.z) * INPUT_HZ;
    const peers = peerTrace(pose, others);
    const traceBase = (pp: string, extra: string): string =>
      `self=${selfId ?? "-"} tick=${nowTick} path=${path.length === 0 ? "0/0" : `${index + 1}/${path.length}`} ` +
      `at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} pp=${pp} selfV=${selfV.x.toFixed(2)},${selfV.z.toFixed(2)} ` +
      `selfMps=${selfMps.toFixed(2)} peers=${peers} ${extra} ${wallTrace485(nowTick)}`;
    stillAt485(pose, nowTick);
    const atRest = settled(pose, nowTick);
    if (path.length === 0) {
      settleTicks = atRest ? settleTicks + 1 : 0;
      publishFollowerTrace(selfId, traceBase("-", `fit=empty settle=${atRest ? 1 : 0} settleTicks=${settleTicks}`));
      if (settleTicks >= SETTLE_TICKS) return { input: hold(pose.yaw), status: "arrived", rem: 0, scale: 1 };
      return { input: hold(pose.yaw), status: "running", rem: 0, scale: 1 };
    }
    const before = index;
    advance(pose);
    if (index !== before) samples = [];
    const goal = path[path.length - 1]!;
    if (index === path.length - 1 && xz(pose, goal) <= ARRIVE_XZ && Math.abs(pose.y - goal.y) < WAYPOINT_Y) {
      settleTicks = atRest ? settleTicks + 1 : 0;
      publishFollowerTrace(
        selfId,
        traceBase(`${goal.x.toFixed(2)},${goal.z.toFixed(2)}`, `fit=goal settle=${atRest ? 1 : 0} settleTicks=${settleTicks}`),
      );
      if (settleTicks >= SETTLE_TICKS) {
        settleTicks = 0;
        logSummary(pose);
        return { input: hold(pose.yaw), status: "arrived", rem: remaining(pose), scale: terminalScale(pose) };
      }
      return { input: hold(pose.yaw), status: "running", rem: remaining(pose), scale: terminalScale(pose) };
    }
    settleTicks = 0;
    const scale = Math.min(terminalScale(pose), sharpTurn(pose) ? TURN_SCALE : 1);
    const look = lookahead(pose);
    const yaw = Math.atan2(look.x - pose.x, look.z - pose.z);
    const fx = Math.sin(yaw);
    const fz = Math.cos(yaw);
    const rx = -fz;
    const rz = fx;
    const rightBlocked = exactBlocked(pose.x + rx * SIDE_PROBE + fx * 0.3, pose.y, pose.z + rz * SIDE_PROBE + fz * 0.3);
    const steered = avoid(pose, others, scale, fx, fz, rx, rz, rightBlocked);
    const maxSpeed = MOVE_SPEED * scale * (nearPortal(pose) ? portalSpeedScale : 1);
    const preferred = vec(
      (rx * steered.strafe + fx * steered.forward) * MOVE_SPEED,
      (rz * steered.strafe + fz * steered.forward) * MOVE_SPEED,
    );
    const selfVelocity = book.selfVelocity();
    const orca = computeOrca(
      pose,
      selfVelocity,
      others,
      (id) => book.velocityOf(id),
      preferred,
      radius,
      maxSpeed,
      neighborDist,
      timeHorizon,
      1 / INPUT_HZ,
    );
    constraints += orca.constraints;
    accepted += orca.accepted;
    lp3 += orca.lp3;
    full += orca.full;
    contacts += orca.contacts;
    const forward = (orca.velocity.x * fx + orca.velocity.z * fz) / MOVE_SPEED;
    const strafe = (orca.velocity.x * rx + orca.velocity.z * rz) / MOVE_SPEED;
    const probeM = Math.max(PROBE, Math.min(LOOKAHEAD, xz(pose, path[index]!)));
    const fitted = fitWish(pose, yaw, forward, strafe, rightBlocked, probeM, others);
    noteProgress(pose, nowTick, others, fitted.blocked);
    contactAt485(pose, nowTick, fitted.input.moveX, fitted.input.moveZ);
    if (stuck && !lastStuck485) {
      stuckSince485 = nowTick;
      if (log !== undefined) {
        log(`STUCK start reason=${stuckReason ?? "-"} wall=${wallInfo485?.source ?? "-"} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} t=${nowTick} rem=${remaining(pose).toFixed(2)} scale=${scale.toFixed(2)} fit=${fitLog}`);
      }
    }
    if (!stuck && lastStuck485) {
      if (log !== undefined) {
        log(`STUCK end wall=${wallInfo485?.source ?? "-"} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} t=${nowTick} durationMs=${stuckSince485 !== undefined ? ((nowTick - stuckSince485) * tickMs485).toFixed(0) : "0"} rem=${remaining(pose).toFixed(2)} scale=${scale.toFixed(2)}`);
      }
      stuckSince485 = undefined;
    }
    lastStuck485 = stuck;
    const pathPoint = path[index]!;
    publishFollowerTrace(
      selfId,
      traceBase(
        `${pathPoint.x.toFixed(2)},${pathPoint.z.toFixed(2)}`,
        `look=${look.x.toFixed(2)},${look.z.toFixed(2)} rem=${remaining(pose).toFixed(2)} scale=${scale.toFixed(2)} ` +
          `fit=${fitLog} fwd=${forward.toFixed(2)} str=${strafe.toFixed(2)} ` +
          `steer=${steered.forward.toFixed(2)},${steered.strafe.toFixed(2)} yield=${steered.yielded ? 1 : 0} rb=${rightBlocked ? 1 : 0} ` +
          `max=${maxSpeed.toFixed(2)} req=${preferred.x.toFixed(2)},${preferred.z.toFixed(2)} ` +
          `cmd=${orca.velocity.x.toFixed(2)},${orca.velocity.z.toFixed(2)} n=${orca.constraints} acc=${orca.accepted} ` +
          `lp3=${orca.lp3} full=${orca.full} contact=${orca.contacts} stuck=${stuck ? 1 : 0} ` +
          `input=${fitted.input.moveX.toFixed(2)},${fitted.input.moveZ.toFixed(2)} blocked=${fitted.blocked ? 1 : 0}`,
      ),
    );
    if (fitted.blocked) {
      if (ticks % STUCK_TICKS === 0) logSummary(pose);
      return { input: fitted.input, status: "stuck", rem: remaining(pose), scale };
    }
    if (stuck || ticks % STUCK_TICKS === 0) logSummary(pose);
    return { input: fitted.input, status: stuck ? "stuck" : "running", rem: remaining(pose), scale, ...(stuck && stuckReason !== undefined ? { reason: stuckReason } : {}) };
  }

  return { step };
}
