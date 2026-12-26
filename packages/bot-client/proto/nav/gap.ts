// ARCHITECTURE: The 412 VFH+/follow-the-gap local planner: the free-interval choice toward the subgoal with goal-in-gap steering, hysteresis/commit, the 392 terminal braking, the ORCA peer adjustment and the 415/416 shared planWedge escape; it never opens a door.
// Wiring: created by the 412 gym/probe (`createGapPlanner`); the scan comes from `nav/dag-sensor.ts`; the portal token is the caller's 405 gate.
// Order: the scan feeds the gap choice; the ORCA adjustment follows the VFH choice; the terminal braking caps the speed; a route `start-blocked`/`escapeNow` takes the shared wedge first.
// Invariants: the planner only reports token-wait and never presses/opens a door; no clock or randomness in the plan.
// 412: VFH+/follow-the-gap local planner (the grid-free steering prototype).
//
// Picks a free interval toward the subgoal, with goal-in-gap steering, a
// hysteresis/commit window, a speed cap in narrow gaps, the 392 terminal braking
// law (with a creep floor for the 409 margin), a lightweight ORCA half-plane
// adjustment for peers, and typed failure (no-gap / blocked / token-wait). The
// portal token is the caller's 405 gate; this planner only reports token-wait
// and never opens a door itself.
import { MOVE_ACCEL, MOVE_DT, MOVE_IDLE, MOVE_SPEED } from "../../../../src/shared/movements.js";
import type { DagGap, DagScan } from "./dag-sensor.js";
import type { Pose } from "../../../../src/shared/nav/follow.js";

/** The planner's typed status: go, no-gap, blocked, token-wait or arrived. */
export type GapStatus = "go" | "no-gap" | "blocked" | "token-wait" | "arrived";
/** The ORCA adjustment counters for one command (constraints, contacts, adjusted). */
export type GapOrcaStats = { constraints: number; contacts: number; adjusted: boolean };
/** One steering command: the status, the chosen gap, speed/move/yaw, the reason and the telemetry. */
export type GapCommand = {
  status: GapStatus;
  gap?: DagGap;
  speedScale: number;
  moveX: number;
  moveZ: number;
  yaw: number;
  reason: string;
  /** The gap/edge heading the planner chose before the ORCA adjustment. */
  targetHeading?: number;
  /** The 392 terminal-braking evidence. */
  terminalScale?: number;
  brakeDistanceM?: number;
  orca?: GapOrcaStats;
  /** 415: the 402/403 planWedge start-escape that produced this command. */
  wedge?: GapWedge;
};
/** 415: the shared 402/403 `planWedge` result the gym supplies (the gap planner
 * does not re-derive the wedge; the gym calls the shared helper on the actual
 * host pose). `target` is the clear start (extended 0.2 m per the 403 caller
 * when the extension is clear); `points` is the shared plan's polyline. */
export type GapWedge = {
  ok: boolean;
  reason?: string;
  points?: ReadonlyArray<readonly [number, number, number]>;
  clear?: { x: number; z: number };
  target?: { x: number; z: number };
  placeId?: string;
  maxM?: number;
};
/** The gym's shared planWedge escape for a pose (the 415 start escape). */
export type GapEscape = (pose: Pose) => GapWedge | undefined;
/** The planner construction options: commit/hysteresis, the gap bands, the ORCA/braking tunables, the final-approach and the escape hook. */
export type GapPlannerOptions = {
  commitTicks?: number;
  narrowM?: number;
  slowM?: number;
  arriveM?: number;
  hysteresisRad?: number;
  minGapM?: number;
  /** ORCA neighbour distance (the 392 follower default 3.0 m). */
  peerM?: number;
  timeHorizonS?: number;
  radius?: number;
  /** 409's movement.brakeMarginM; the gym measures the prototype with a creep floor. */
  brakeMarginM?: number;
  maxSpeedMps?: number;
  /** The final-approach allowance: when the goal is within this distance and the
   * goal bearing is clear, the planner steers to the point even if no gap meets
   * `minGapM` (a point goal is not a passage). */
  finalApproachM?: number;
  finalSpeedCap?: number;
  /** The ORCA combined-radius margin over the physical pawn radius. */
  orcaMarginM?: number;
  /** 415: the shared 402/403 planWedge escape (the gym's `planWedge` call at
   * the actual host pose; maxM = the 402/403 movement.dewedgeM 2.0). */
  escape?: GapEscape;
};
/** A peer's planar pose/velocity for the ORCA adjustment. */
export type GapPeer = { x: number; z: number; id?: number; vx?: number; vz?: number; radius?: number };
/** A planar goal point (x, z) for one plan. */
export type GapGoal = { x: number; z: number };
/** The per-plan inputs: the token-wait flag, the observed speed and the 416 start-blocked escapeNow. */
export type GapPlanOptions = {
  tokenWait?: boolean;
  speedMps?: number;
  selfVx?: number;
  selfVz?: number;
  /** 416: the route is `start-blocked` — use the shared planWedge escape now,
   * even when the gap set still has a `go` (the 415's seat 1 route start-blocked
   * fell through to the gap `go` and hit the wall before the wedge fired). */
  escapeNow?: boolean;
};

type Vec = { x: number; z: number };
type OrcaLine = { point: Vec; direction: Vec };
const RVO_EPSILON = 1e-5;
const vec = (x: number, z: number): Vec => ({ x, z });
const absSq = (a: Vec): number => a.x * a.x + a.z * a.z;
const det = (a: Vec, b: Vec): number => a.x * b.z - a.z * b.x;
const normalize = (a: Vec): Vec => {
  const len = Math.sqrt(absSq(a));
  return len > 0 ? vec(a.x / len, a.z / len) : vec(0, 0);
};

function linearProgram1(lines: readonly OrcaLine[], lineNo: number, radius: number, optVelocity: Vec, directionOpt: boolean): Vec | undefined {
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

function linearProgram2(lines: readonly OrcaLine[], radius: number, optVelocity: Vec, directionOpt: boolean): { velocity: Vec; lineFail: number } {
  let result: Vec;
  if (directionOpt) result = vec(optVelocity.x * radius, optVelocity.z * radius);
  else if (absSq(optVelocity) > radius * radius) {
    const optUnit = normalize(optVelocity);
    result = vec(optUnit.x * radius, optUnit.z * radius);
  } else result = optVelocity;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (det(line.direction, vec(line.point.x - result.x, line.point.z - result.z)) > 0) {
      const tempResult = result;
      const candidate = linearProgram1(lines, i, radius, optVelocity, directionOpt);
      if (candidate === undefined) return { velocity: tempResult, lineFail: i };
      result = candidate;
    }
  }
  return { velocity: result, lineFail: lines.length };
}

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

/** A compact ORCA (the same half-plane LP as the 392 follower) against the peers. */
function computeOrca(
  pose: Pose,
  selfVelocity: Vec,
  peers: readonly GapPeer[],
  preferred: Vec,
  radius: number,
  maxSpeed: number,
  neighborDist: number,
  timeHorizon: number,
  timeStep: number,
): { velocity: Vec; constraints: number; contacts: number } {
  const lines: OrcaLine[] = [];
  const invTimeHorizon = 1 / timeHorizon;
  const neighborSq = neighborDist * neighborDist;
  let contacts = 0;
  for (const other of peers) {
    if (!Number.isFinite(other.x) || !Number.isFinite(other.z)) continue;
    const relPos = vec(other.x - pose.x, other.z - pose.z);
    const distSq = absSq(relPos);
    if (distSq > neighborSq) continue;
    const otherRadius = other.radius !== undefined && other.radius > 0 ? other.radius : radius;
    const otherVelocity = vec(other.vx ?? 0, other.vz ?? 0);
    const relVel = vec(selfVelocity.x - otherVelocity.x, selfVelocity.z - otherVelocity.z);
    const combined = radius + otherRadius;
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
  if (result.lineFail < lines.length) {
    const fallback = linearProgram3(lines, result.lineFail, maxSpeed, preferred, false, result.velocity);
    velocity = fallback.velocity;
  }
  return { velocity, constraints: lines.length, contacts };
}

function wrapRad(a: number): number {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Create the 412 gap planner.
 * @post The planner holds the commit/hysteresis state across plans; `state()` reports it.
 */
export function createGapPlanner(opts: GapPlannerOptions = {}) {
  const commitTicks = opts.commitTicks ?? 12;
  const narrowM = opts.narrowM ?? 1.2;
  const slowM = opts.slowM ?? 1.2;
  const arriveM = opts.arriveM ?? 0.2;
  const hysteresisRad = opts.hysteresisRad ?? 0.2;
  const minGapM = opts.minGapM ?? 0.85;
  const peerM = opts.peerM ?? 3;
  const timeHorizonS = opts.timeHorizonS ?? 2;
  const radius = opts.radius ?? 0.4;
  const brakeMarginM = opts.brakeMarginM ?? 0.1;
  const maxSpeedMps = opts.maxSpeedMps ?? MOVE_SPEED;
  const finalApproachM = opts.finalApproachM ?? 1.0;
  const finalSpeedCap = opts.finalSpeedCap ?? 0.35;
  const orcaRadius = radius + (opts.orcaMarginM ?? 0.1);
  // The same 409 margin the doctrine carries; the gym's creep floor lets the
  // prototype still settle inside ARRIVE_XZ (see the 412 report).
  const creep = 0.08;
  let lastTarget: number | undefined;
  let lastGap: DagGap | undefined;
  let commitLeft = 0;

  return {
    /** The last chosen target/gap (the gym logs the hysteresis/commit state). */
    state(): { lastTarget: number | undefined; lastGap: DagGap | undefined; commitLeft: number } {
      return { lastTarget, lastGap, commitLeft };
    },
    plan(scan: DagScan, pose: Pose, goal: GapGoal, peers: readonly GapPeer[] = [], planOpts: GapPlanOptions = {}): GapCommand {
      const dist = Math.hypot(goal.x - pose.x, goal.z - pose.z);
      // Work in the fan's pose-relative frame: the sensor's gap angles are in
      // [pose.yaw - half, pose.yaw + half] (unwrapped, possibly past +-pi), while
      // atan2 wraps to (-pi, pi]. Comparing the wrapped goal bearing with the
      // unwrapped fan was the 412 steering bug (a goal across the -pi seam was
      // read as "outside the gap" and the bot took the fan edge).
      const goalRel = scan.goalRelative;
      const yawToGoal = pose.yaw + goalRel;
      if (dist <= arriveM && (planOpts.speedMps ?? 0) <= MOVE_IDLE) {
        return { status: "arrived", speedScale: 0, moveX: 0, moveZ: 0, yaw: pose.yaw, reason: `goal-${dist.toFixed(2)}m`, targetHeading: yawToGoal };
      }
      if (planOpts.tokenWait === true) {
        return { status: "token-wait", speedScale: 0, moveX: 0, moveZ: 0, yaw: yawToGoal, reason: "405-token", targetHeading: yawToGoal };
      }
      // Speed cap: near goal and the 392 terminal stopping law (computed before
      // the gap choice so the final approach uses the same stopping law).
      const near = dist < slowM ? Math.max(0.25, dist / slowM) : 1;
      let terminal = 1;
      let brakeDistanceM = 0;
      if (planOpts.speedMps !== undefined) {
        const decel = MOVE_ACCEL / MOVE_DT;
        brakeDistanceM = Math.max(0, dist - arriveM);
        const observedBrake = Math.max(0, brakeDistanceM - planOpts.speedMps * MOVE_DT - brakeMarginM);
        terminal = Math.min(1, Math.sqrt(2 * decel * observedBrake) / maxSpeedMps);
        // The 409 margin makes the pure stopping law go to zero ~0.5 m short; the
        // prototype creeps the last window so the settle gate is reachable.
        if (dist > arriveM && terminal < creep) terminal = creep;
      } else {
        terminal = near;
      }
      // 415: the shared 402/403 planWedge start-escape (the gym supplies the
      // shared helper; the gap planner does not re-derive a wedge). The escape
      // command is a slow body-radius move to the clear start; the next scan
      // re-plans the route/subgoal.
      const wedgeCommand = (escape: GapWedge): GapCommand => {
        const target = escape.target!;
        const targetHeading = Math.atan2(target.x - pose.x, target.z - pose.z);
        const speedScale = 0.25;
        const preferred = vec(Math.sin(targetHeading) * maxSpeedMps * speedScale, Math.cos(targetHeading) * maxSpeedMps * speedScale);
        const escapeOrca = computeOrca(
          pose,
          vec(planOpts.selfVx ?? 0, planOpts.selfVz ?? 0),
          peers,
          preferred,
          orcaRadius,
          maxSpeedMps * Math.max(speedScale, creep),
          peerM,
          timeHorizonS,
          MOVE_DT,
        );
        const speed = Math.hypot(escapeOrca.velocity.x, escapeOrca.velocity.z);
        return {
          status: "go",
          speedScale,
          moveX: escapeOrca.velocity.x / maxSpeedMps,
          moveZ: escapeOrca.velocity.z / maxSpeedMps,
          yaw: speed > 0.05 ? Math.atan2(escapeOrca.velocity.x, escapeOrca.velocity.z) : targetHeading,
          reason: `wedge ok to=${target.x.toFixed(2)},${target.z.toFixed(2)} place=${escape.placeId ?? "-"} maxM=${escape.maxM?.toFixed(2) ?? "-"}`,
          targetHeading,
          terminalScale: terminal,
          brakeDistanceM,
          orca: {
            constraints: escapeOrca.constraints,
            contacts: escapeOrca.contacts,
            adjusted: Math.hypot(escapeOrca.velocity.x - preferred.x, escapeOrca.velocity.z - preferred.z) > 0.05,
          },
          wedge: escape,
        };
      };
      const tryEscape = (): GapCommand | undefined => {
        const escape = opts.escape?.(pose);
        return escape?.ok && escape.target ? wedgeCommand(escape) : undefined;
      };
      // 416: the route start-blocked is a wedge even if the local gap set has a
      // `go`; escape to the clear start before scoring gaps.
      if (planOpts.escapeNow === true) {
        const escapedNow = tryEscape();
        if (escapedNow) return escapedNow;
      }
      const gaps = scan.free.filter((g) => g.widthM >= minGapM);
      let chosen: { gap?: DagGap; target: number; targetRel: number; width: number } | undefined;
      let finalApproach = false;
      if (gaps.length === 0) {
        // A point goal inside a corner can have no passage gap >= minGapM while the
        // goal bearing is still clear. Steer the last window to the point itself.
        if (dist <= finalApproachM && scan.goalClearM !== undefined && scan.goalClearM > dist - 0.02) {
          chosen = { target: yawToGoal, targetRel: goalRel, width: Number.POSITIVE_INFINITY };
          finalApproach = true;
          lastTarget = yawToGoal;
        } else {
          const escaped = tryEscape();
          if (escaped) return escaped;
          const widest = scan.free.reduce((m, g) => Math.max(m, g.widthM), 0);
          return {
            status: "no-gap",
            speedScale: 0,
            moveX: 0,
            moveZ: 0,
            yaw: yawToGoal,
            reason: `no gap >= ${minGapM.toFixed(2)}m (widest ${widest.toFixed(2)}m)`,
            targetHeading: yawToGoal,
            terminalScale: terminal,
            brakeDistanceM,
          };
        }
      }

      // Goal-in-gap: if the goal bearing is inside the gap, steer to it (kept off
      // the edges); otherwise steer to the gap edge nearest the goal. This is the
      // 412 fix for the old WIP's "gap centre" chooser, which in an open hall took
      // the fan centre (the current heading) and ignored a goal behind the bot.
      let narrow = 1;
      if (!finalApproach) {
        const scored: Array<{ gap: DagGap; target: number; targetRel: number; error: number; score: number; width: number }> = [];
        for (const gap of gaps) {
          const fromRel = gap.from - pose.yaw;
          const toRel = gap.to - pose.yaw;
          const span = toRel - fromRel;
          const inset = Math.min(0.2, Math.max(0, span * 0.2));
          let targetRel: number;
          if (goalRel >= fromRel && goalRel <= toRel) {
            targetRel = clamp(goalRel, fromRel + inset, toRel - inset);
          } else if (goalRel < fromRel) {
            targetRel = fromRel + inset;
          } else {
            targetRel = toRel - inset;
          }
          const target = pose.yaw + targetRel;
          const error = Math.abs(wrapRad(targetRel - goalRel));
          const lastRel = lastTarget !== undefined ? wrapRad(lastTarget - pose.yaw) : undefined;
          const containsLast = lastRel !== undefined && lastRel >= fromRel && lastRel <= toRel;
          const score = error + (containsLast ? -hysteresisRad : 0);
          scored.push({ gap, target, targetRel, error, score, width: gap.widthM });
        }
        scored.sort((a, b) => a.score - b.score || a.error - b.error || a.gap.from - b.gap.from);
        let best = scored[0]!;
        // Commit to the previous gap for a short window; switch only if it is gone
        // or the new gap is materially better (the local-minima hysteresis).
        const lastRelNow = lastTarget !== undefined ? wrapRad(lastTarget - pose.yaw) : undefined;
        if (commitLeft > 0 && lastRelNow !== undefined && scored.length > 1) {
          const keep = scored.find((row) => lastRelNow >= row.gap.from - pose.yaw && lastRelNow <= row.gap.to - pose.yaw);
          if (keep && best.score >= keep.score - 0.5) {
            best = keep;
          }
        }
        const chosenFromRel = best.gap.from - pose.yaw;
        const chosenToRel = best.gap.to - pose.yaw;
        if (lastRelNow !== undefined && lastRelNow >= chosenFromRel && lastRelNow <= chosenToRel) commitLeft = Math.max(0, commitLeft - 1);
        else commitLeft = commitTicks;
        chosen = best;
        lastTarget = best.target;
        lastGap = best.gap;
        narrow = best.gap.widthM < narrowM ? 0.55 : 1;
      }
      if (!chosen) {
        return { status: "no-gap", speedScale: 0, moveX: 0, moveZ: 0, yaw: yawToGoal, reason: "no-gap", targetHeading: yawToGoal, terminalScale: terminal, brakeDistanceM };
      }
      const speedScale = Math.min(narrow, terminal, finalApproach ? finalSpeedCap : 1);
      const preferred = vec(Math.sin(chosen.target) * maxSpeedMps * speedScale, Math.cos(chosen.target) * maxSpeedMps * speedScale);
      const orca = computeOrca(
        pose,
        vec(planOpts.selfVx ?? 0, planOpts.selfVz ?? 0),
        peers,
        preferred,
        orcaRadius,
        maxSpeedMps * Math.max(speedScale, creep),
        peerM,
        timeHorizonS,
        MOVE_DT,
      );
      const adjusted = Math.hypot(orca.velocity.x - preferred.x, orca.velocity.z - preferred.z) > 0.05;
      const speed = Math.hypot(orca.velocity.x, orca.velocity.z);
      const moveX = orca.velocity.x / maxSpeedMps;
      const moveZ = orca.velocity.z / maxSpeedMps;
      const velocityHeading = speed > 0.05 ? Math.atan2(orca.velocity.x, orca.velocity.z) : chosen.target;
      const blockedByPeers = speed < creep * maxSpeedMps * 0.5 && orca.constraints > 0;
      if (blockedByPeers) {
        const escaped = tryEscape();
        if (escaped) return escaped;
        return {
          status: "blocked",
          gap: chosen.gap,
          speedScale: 0,
          moveX: 0,
          moveZ: 0,
          yaw: chosen.target,
          reason: `orca-block constraints=${orca.constraints} contacts=${orca.contacts}`,
          targetHeading: chosen.target,
          terminalScale: terminal,
          brakeDistanceM,
          orca: { constraints: orca.constraints, contacts: orca.contacts, adjusted },
        };
      }
      return {
        status: "go",
        gap: chosen.gap,
        speedScale,
        moveX,
        moveZ,
        yaw: velocityHeading,
        reason: finalApproach
          ? `final-approach dist=${dist.toFixed(2)} clear=${scan.goalClearM?.toFixed(2) ?? "-"} orca=${adjusted ? "adj" : "raw"} n=${orca.constraints}`
          : `gap=${chosen.target.toFixed(2)} raw=${chosen.gap!.centre.toFixed(2)} width=${chosen.gap!.widthM.toFixed(2)} commit=${commitLeft} orca=${adjusted ? "adj" : "raw"} n=${orca.constraints}`,
        targetHeading: chosen.target,
        terminalScale: terminal,
        brakeDistanceM,
        orca: { constraints: orca.constraints, contacts: orca.contacts, adjusted },
      };
    },
    reset(): void {
      lastTarget = undefined;
      lastGap = undefined;
      commitLeft = 0;
    },
  };
}
