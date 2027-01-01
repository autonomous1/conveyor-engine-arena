// ARCHITECTURE: R2 — the 338 target union, the typed NavState, the low-level movement service and the full R1
//   target implementations; the R2d bot-local full-ORCA follower, the fixed-tick velocity book (one per run)
//   and the shared-safety adoption; the 348 315/322 target-machine removal, the 344 fallback deletion and the
//   345 beginUnlock named-side caller stay; the 327 token and the 336 arrival remain; the R3d
//   `standAlt` target is the bot nav target for the shared alternative stand action (a clear
//   point beside the resolved stand); the R5-363 `beginStand` spread→stand fallback (the cover
//   pair's shut-door vertex) stays.
// Wiring: the brain builds one NavState (the low-level state plus the goal/door/sticky/collected accessors) and
//   createNavigator(state); `createLowLevelNav` creates the per-run `VelocityBook` and passes it to the walker;
//   the target machines' `followFor` uses the R2d follower; the two `makeFollow` sites read `doctrine.nav.*`;
//   its STEP_BINDERS map the plan step to NavTarget and call Navigator.navigate; the 327 crossPortal seam
//   (navigate.ts) uses the low-level service; the brain keeps the goal/plan and the one retry; the R3d
//   `standAlt:<key>` plan step maps to the shared alternative stand action's target (the fact key stays the mission key).
// Order: createLowLevelNav -> the target machines -> createNavigator; the brain's accessors keep
//   plan/stand/resolvedStand/sticky/collected in sync.
// Invariants: the R2d functional R2 exit rows (2-bot 2/2/0.714, 8-bot door 6/8/0.34, 8-bot cover 6/8, 16-bot
//   30 s 16/16/25 s 15/16) are the R2 baseline; the R1/R2 target union/typed/one retry/327/336/344/345 stay;
//   the 348 315/322 removal; the 344 fallback deletion and the 345 caller; the R3d alternative stand
//   target is the shared-action stand candidate (not a planner/seam retry); the R5-363 spread→stand
//   fallback fires only when the team-spread walk fails (the single-bot/spread walk is unchanged;
//   test: r5_beginStand_falls_back_to_the_mission_stand); the 469 `beginStand` wedge-arrival guard
//   re-plans one wedge arrival before the press and returns failed on the second (`wedgeRetried`,
//   separate from the press `retried`); no new planner/fallback/tunable beyond the `doctrine.nav`
//   schema keys; no service -> brain runtime import.
import type { BotSession } from "../connection.js";
import type { BrainDoctrine } from "../brain-json.js";
import { navigateCrossPortal, pressDoor, type NavContext } from "./navigate.js";
import { createVelocityBook } from "./velocity.js";
import type { FollowInput, Pose } from "../../../../src/shared/nav/follow.js";
import type { Gate } from "../../../../src/shared/nav/route.js";
import type { ScenePortal } from "../../../../src/shared/scene-graph.js";
import { placeAt, stopOf } from "../../../../src/shared/scene-graph.js";
import type { Stand } from "../../../../src/shared/nav/stand.js";
import type { Plan, WorldState } from "../../../../src/shared/bots/goap.js";
import { pickupBoxSource, capsuleOverlapsAabb, type PickupPlacement } from "../../../../src/shared/pickups.js";
import type { createNavCache } from "../../../../src/shared/nav/legs.js";
import { navBoxes } from "../../../../src/shared/nav/grid.js";
import {
  createDoorThread,
  createWalker,
  landingStand,
  navView,
  shutNearStand,
  standFree,
  cabCentre,
  otherPawns,
  pickupTaken,
  rideExitTarget,
  type LowLevelState,
} from "./move.js";
import { dagColliderFor, noteExceptionTest } from "./dag-collision.js";
import type { Running, TickStatus, UseState, Walk } from "./types.js";

/** 403: a walk returned by the 402 planWedge carries its body-radius first leg. */
type WedgeWalk = Walk & { wedge?: true; clearance?: number };
const isWedge = (walked: Walk | undefined): boolean => walked !== undefined && (walked as WedgeWalk).wedge === true;

/** The current goal's stand (the 338 boundary; the R1c-2a stand state). */
export type NavStand = { key: string; x: number; y: number; z: number; yaw: number };

/** The 338 target union. */
export type NavTarget =
  | { kind: "goTo"; place: string }
  | { kind: "goToDoor"; door: string; place?: string }
  | { kind: "crossPortal"; door: string; place: string }
  | { kind: "standAt"; key: string }
  | { kind: "standAlt"; key: string; x: number; y: number; z: number; yaw: number }
  | { kind: "ride"; direction: "up" | "down"; portal: string }
  | { kind: "rideTo"; shaft: string; stop: string }
  | { kind: "unlock"; door: string }
  | { kind: "pickup"; pickupId: string; movement: "pickup" | "seekHealth" | "reload" }
  | { kind: "walkPoint"; x: number; z: number; movement: "walkPoint" | "takeCover" | "retreat" };

/**
 * The explicit per-run state the 338 target implementations read. The brain
 * fills the low-level subset plus the goal/door/collected state; the fields are
 * the R1c-2a typed contracts (the R1c-2b fallback deletion keeps this shape).
 */
export type NavState = LowLevelState & {
  plan?: Plan;
  stand?: Stand;
  resolvedStand?: NavStand;
  standYawSet?: boolean;
  operatorId?: number;
  sticky?: string;
  collected?: Set<string>;
  resolveStand?: (walked: Walk) => void;
  worldState?: () => WorldState;
};

/** The one movement API the brain may call; a hard failure is the brain's one retry. */
export interface Navigator {
  navigate(target: NavTarget, pose: Pose): Running | undefined;
}

/** The low-level movement API the target implementations and the crossPortal seam call. */
export type LowLevelNav = NavContext & {
  here: () => string | undefined;
  gate: (portal: ScenePortal) => Gate;
  cache: ReturnType<typeof createNavCache>;
  walkPlace: (place: string, pose: Pose) => Walk | undefined;
  walkPoint: (pose: Pose, target: { x: number; y: number; z: number }, omit: ReadonlySet<string>) => Walk | undefined;
  standFor: (doorId: string, want: string | undefined, pose: Pose) => { x: number; y: number; z: number } | undefined;
  followFor: (walked: Walk) => ReturnType<ReturnType<typeof createWalker>["makeFollow"]>;
  threadFor: (geometry: Parameters<typeof createDoorThread>[0]) => ReturnType<typeof createDoorThread>;
  useDoor: (doorId: string, use: UseState, current: Pose, now: number, unlock?: boolean) => TickStatus;
  standFree: typeof standFree;
  landingStand: typeof landingStand;
  shutNearStand: typeof shutNearStand;
};

/**
 * 400: a safe pickup/retrieve stand. The arm/reload items sit against wall
 * faces; the item centre can be inside the follower clearance. Search the
 * item's reach region (capsule radius, no extra clearance), require clearance
 * at pawnRadius + walkClearanceM against the planner's omitted-item view, and
 * choose the clear point with the deepest touch (the point nearest the item).
 * The bot then touches before the follower's 0.2 m arrival tolerance; a point
 * with no clear touching stand returns undefined (the pickup fails rather than
 * walking into the wall).
 */
function pickupSafeStand(
  session: BotSession,
  item: PickupPlacement,
  pose: Pose,
  omit: ReadonlySet<string>,
  clearance: number,
): { x: number; z: number; touch: number; cands: number; nearSource?: string; nearId?: number; nearDist?: number } | undefined {
  const graph = session.world.sceneGraph();
  if (!graph) return undefined;
  const view = navView(session, omit);
  const inflated = { ...view, pawnRadius: view.pawnRadius + clearance };
  const shut = new Set(view.doors.filter((door) => !door.open).map((door) => door.id));
  const boxes = navBoxes(inflated, graph, shut, session.world.cabs?.() ?? []);
  const radius = session.world.pawnRadius;
  const height = session.world.pawnHeight;
  // 520: the static buildings/rooms source is the spatialDAG; the view/boxes
  // above are the exception (props/lifts + shut doors).
  const collider = dagColliderFor(session.world);
  const blocked = (x: number, z: number): boolean => {
    if (collider.staticBlocked(x, pose.y, z, inflated.pawnRadius + 1e-3, inflated.pawnHeight, 0)) return true;
    for (const box of boxes) {
      const hit = capsuleOverlapsAabb(x, pose.y, z, inflated.pawnRadius, inflated.pawnHeight, {
        minX: box.minX,
        maxX: box.maxX,
        minZ: box.minZ,
        maxZ: box.maxZ,
        minY: box.minY ?? -1e9,
        maxY: box.maxY ?? 1e9,
      });
      noteExceptionTest(hit);
      if (hit) return true;
    }
    return false;
  };
  const step = 0.05;
  let best: { x: number; z: number; touch: number } | undefined;
  let cands = 0;
  for (let x = item.minX - radius; x <= item.maxX + radius + 1e-9; x += step) {
    for (let z = item.minZ - radius; z <= item.maxZ + radius + 1e-9; z += step) {
      if (!capsuleOverlapsAabb(x, pose.y, z, radius, height, item)) continue;
      if (blocked(x, z)) continue;
      cands += 1;
      const dx = Math.max(item.minX - x, 0, x - item.maxX);
      const dz = Math.max(item.minZ - z, 0, z - item.maxZ);
      const touch = radius - Math.hypot(dx, dz);
      if (best === undefined || touch > best.touch + 1e-9) best = { x, z, touch };
    }
  }
  if (!best) return undefined;
  // 475: the nearest wall/prop box to the chosen stand (the planner clears the
  // stand at pawnRadius+clearance; the collider/COLLIDE join needs the box id).
  let nearSource: string | undefined;
  let nearId: number | undefined;
  let nearDist: number | undefined;
  // 520: the static DAG surface is the nearest-wall candidate for the static
  // buildings/rooms; the exception loop contributes the lifts (the props were
  // already skipped by the 475 `-box` filter).
  const staticNear = collider.staticNearest(best.x, pose.y, best.z, 5, height, 0);
  if (staticNear !== undefined) {
    nearDist = staticNear.dist;
    nearSource = staticNear.source;
  }
  for (const box of view.aabbs) {
    const source = box.source ?? "";
    if (source.endsWith("-box") || source === "aabb") continue;
    if (omit.has(source)) continue;
    const dx = Math.max(box.minX - best.x, 0, best.x - box.maxX);
    const dz = Math.max(box.minZ - best.z, 0, best.z - box.maxZ);
    const d = Math.hypot(dx, dz);
    if (nearDist === undefined || d < nearDist) {
      nearDist = d;
      nearSource = source;
      nearId = box.id;
    }
  }
  return { ...best, cands, nearSource, nearId, nearDist };
}

/**
 * Build the low-level service for one brain run. `state` is the low-level subset
 * of the typed NavState; the walk helpers are the moved `createWalker` functions;
 * `useDoor` wraps the existing `pressDoor`; `threadFor` is the moved
 * `createDoorThread`. No target-union wiring and no beginDoor rank chain.
 */
export function createLowLevelNav(state: NavState): LowLevelNav {
  const velocityBook = createVelocityBook();
  const walker = createWalker({ ...state, velocityBook });
  return {
    velocityBook,
    session: state.session,
    doctrine: state.doctrine,
    clock: state.clock,
    log: state.log,
    send: state.send,
    walkToPoint: walker.walkToPoint,
    here: state.here,
    gate: state.gate,
    cache: state.cache,
    walkPlace: walker.walkToPlace,
    walkPoint: walker.walkToPoint,
    standFor: walker.chooseStand,
    followFor: walker.makeFollow,
    threadFor: createDoorThread,
    useDoor: (doorId, use, current, now, unlock = false) =>
      pressDoor(state.session, doorId, use, current, now, state.send, state.doctrine.movement.useWaitMs, unlock),
    standFree,
    landingStand,
    shutNearStand,
  };
}

/**
 * Build the R1c-2a Navigator for one brain run. The target implementations are
 * the moved begin* machines; the brain's STEP_BINDERS map the plan step to a
 * NavTarget and call `navigate`. The beginDoor rank chain and fallbacks remain.
 */
export function createNavigator(state: NavState): Navigator {
  const { session, doctrine: D, clock, log, send } = state;
  const navCtx = createLowLevelNav(state);

  const beginGoTo = (place: string, pose: Pose): Running | undefined => {
    const walked = navCtx.walkPlace(place, pose);
    if (!walked) return undefined;
    const follow = navCtx.followFor(walked);
    let lastMoveAt = 0;
    let lastX = 0;
    let lastZ = 0;
    // 267: the threading corridor for the walk's open door; drives the wish
    // inside the aperture instead of the follower's 1.2 m pure pursuit.
    let thread = walked.thread ? navCtx.threadFor(walked.thread) : undefined;
    let threadEntered = false;
    let threadTicks = 0;
    return {
      id: `goTo:${place}`,
      kind: "goTo",
      arg: place,
      moving: true,
      started: clock(),
      onDone() {
        state.sticky = undefined;
      },
      tick(current, nowTick, now) {
        if (navCtx.here() === place) return "done";
        if (thread === undefined) {
          if (lastX === 0 && lastZ === 0) { lastX = current.x; lastZ = current.z; lastMoveAt = now; }
          if (Math.hypot(current.x - lastX, current.z - lastZ) > 0.5) {
            lastX = current.x;
            lastZ = current.z;
            lastMoveAt = now;
          }
          // 322: the step watchdog — a wait the follower never reports as stuck
          // (a hold, a gate) must trip here so the first attempt recovers.
          if (lastMoveAt !== 0 && now - lastMoveAt > 10_000) {
            log(`WALK watchdog at=${current.x.toFixed(2)},${current.z.toFixed(2)} no-progress-ms=${Math.round(now - lastMoveAt)}`);
            return "stuck";
          }
        }
        if (thread !== undefined) {
          const t = thread.tick({ x: current.x, z: current.z });
          if (t.failed !== undefined) {
            log(`THREAD fail door=${walked.thread!.doorId} why=${t.failed}`);
            return "stuck";
          }
          if (t.done) {
            if (threadEntered) log(`THREAD exit door=${walked.thread!.doorId} side=far`);
            thread = undefined;
          } else if (t.entered) {
            if (!threadEntered) {
              threadEntered = true;
              log(`THREAD enter door=${walked.thread!.doorId} gap=${walked.thread!.gap.toFixed(3)} half=${walked.thread!.half.toFixed(3)}`);
            }
            threadTicks += 1;
            if (threadTicks % 5 === 1) log(`THREAD tick door=${walked.thread!.doorId} lat=${t.lat.toFixed(3)} strafe=${t.strafe.toFixed(3)} scale=${t.scale.toFixed(2)}`);
            if (t.rethread !== 0 && threadTicks % 5 === 1) log(`THREAD rethread door=${walked.thread!.doorId} n=${t.rethread}`);
            send({ moveX: t.moveX, moveZ: t.moveZ, yaw: t.yaw });
            return "running";
          }
        }
        const step = follow.step(current, otherPawns(session), nowTick);
        send(step.input);

        if (step.status === "arrived") {
          if (navCtx.here() === place) return "done";
          return "failed";
        }
        return "running";
      },
    };
  };

  /**
   * R5 363: the team-spread vertex that cannot be walked falls back to the mission stand point
   * (the cover pair's shut-door vertex); the single-bot/spread walk is unchanged.
   * @invariant A failed spread walk falls back to the mission stand (test: r5_beginStand_falls_back_to_the_mission_stand).
   */
  const beginStand = (key: string, pose: Pose): Running | undefined => {
    const stand = state.stand;
    if (!stand || stand.key !== key) return undefined;
    // 217: do not converge on one point — each team member takes its own vertex.
    const self1 = session.world.self();
    const team1 = self1 ? session.world.teamOf(self1.id) : undefined;
    const teamIds1 = team1 !== undefined
      ? [...session.world.playerIds()]
          .filter((id) => session.world.teamOf(id) === team1 && id !== state.operatorId)
          .sort((a, b) => a - b)
      : [];
    const rank1 = self1 ? teamIds1.indexOf(self1.id) : -1;
    const n1 = teamIds1.length;
    const spread = n1 > 1 && rank1 >= 0
      ? {
          x: stand.x + D.movement.teamSpreadM * Math.cos(D.movement.teamSpreadA + (2 * Math.PI * rank1) / n1),
          y: stand.y,
          z: stand.z + D.movement.teamSpreadM * Math.sin(D.movement.teamSpreadA + (2 * Math.PI * rank1) / n1),
          yaw: stand.yaw,
        }
      : stand;
    log(`STAND key=${key} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} place=${session.world.placeOf(pose)?.id ?? "-"} spread=${spread.x.toFixed(2)},${spread.z.toFixed(2)} stand=${stand.x.toFixed(2)},${stand.z.toFixed(2)} rank=${rank1}/${n1}`);
    let walked = navCtx.walkPoint(pose, spread, new Set());
    // R5 363: the cover bind-failure pair — a team-spread vertex beyond a shut door; fall
    // back to the mission stand point (the spread is unchanged for a single-bot/no-team run).
    if (!walked && (spread.x !== stand.x || spread.z !== stand.z)) walked = navCtx.walkPoint(pose, stand, new Set());
    if (!walked) {
      log(`STAND none key=${key} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} spread=${spread.x.toFixed(2)},${spread.z.toFixed(2)}`);
      return undefined;
    }
    const wedge0 = isWedge(walked);
    log(`STAND walked key=${key} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} kind=${wedge0 ? "wedge" : "plan"} points=${walked.points.length}`);
    // 223: the walk targets the member's own vertex — never the shared point.
    // A wedge is only the start escape, not the resolved stand.
    // 228: the ARRIVAL TEST and the STAND fact must be the same reachable point
    // (the 151 invariant above). 223 made the arrival test the spread vertex
    // while `state.resolvedStand` (the fact) stayed the walk's snapped last point; when
    // `planPath` snaps the vertex, the action finishes 0.35 m from the vertex but
    // the fact (measured at the snap) never latches, so the 1.5 s `threat` tick
    // restarts it (goap-tasks-19: 69 `replan threat` in the 47.63 order, 33-43 s
    // settles; the threat-free 71.31 order settled in 6.7-9.7 s). The seat may
    // stop up to the snap (~1 m) off its vertex; the vertex distinction stands.
    if (!wedge0) state.resolveStand?.(walked);
    let goal = state.resolvedStand ?? spread;
    // At the goal's XZ but off its floor: no walk can finish here. Fail the
    // start so the brain's fail streak returns the mission instead of spinning.
    const here0 = session.world.self();
    if (here0 && Math.hypot(here0.x - goal.x, here0.z - goal.z) <= D.movement.standToleranceM &&
        Math.abs(here0.y - goal.y) > D.movement.standGoalY) return undefined;
    let follow = navCtx.followFor(walked);
    let use: UseState | undefined;
    let phase: "walk" | "press" | "retry" = "walk";
    let doorId = walked.door?.id;
    let retried = false;
    let wedgeRetried = false;
    let stopped = false;
    return {
      id: `standAt:${key}`,
      kind: "standAt",
      arg: key,
      moving: true,
      started: clock(),
      tick(current, nowTick) {
        if (phase === "press" && doorId) {
          use ??= { started: clock(), sent: false, second: false, secondAt: 0 };
          const status = navCtx.useDoor(doorId, use, current, clock(), false);
          if (status === "failed") return "failed";
          if (status === "done") phase = "retry";
          return "running";
        }
        if (phase === "retry") {
          if (retried) return "failed";
          retried = true;
          walked = navCtx.walkPoint(current, spread, new Set());
          if (!walked) return "failed";
          if (!isWedge(walked)) state.resolveStand?.(walked);
          // 228: the re-walk may snap elsewhere; the arrival test follows the fact.
          goal = state.resolvedStand ?? goal;
          follow = navCtx.followFor(walked);
          doorId = walked.door?.id;
          phase = "walk";
          return "running";
        }
        const self = session.world.self();
        if (self && Math.hypot(self.x - goal.x, self.z - goal.z) <= D.movement.standToleranceM) {
          if (Math.abs(self.y - goal.y) > D.movement.standGoalY) return "failed";
          if (!stopped) {
            stopped = true;
            send({ moveX: 0, moveZ: 0, yaw: goal.yaw });
          }
          return "done";
        }
        const step = follow.step(current, otherPawns(session), nowTick);
        send(step.input);
        if (step.status === "stuck") return "stuck";
        if (step.status === "arrived") {
          if (isWedge(walked)) {
            if (wedgeRetried) return "failed";
            wedgeRetried = true;
            walked = navCtx.walkPoint(current, spread, new Set());
            if (!walked) return "failed";
            if (!isWedge(walked)) state.resolveStand?.(walked);
            goal = state.resolvedStand ?? goal;
            follow = navCtx.followFor(walked);
            doorId = walked.door?.id;
            return "running";
          }
          if (doorId) {
            phase = "press";
            return "running";
          }
          if (!stopped) {
            stopped = true;
            send({ moveX: 0, moveZ: 0, yaw: goal.yaw });
          }
          return "done";
        }
        return "running";
      },
    };
  };

  /**
   * R3d — the alternative stand step: a different action/target for the mission STAND goal, a
   * clear point beside the resolved stand. The fact key stays the mission stand's key; the
   * resolvedStand is the alternative walk's snapped end (the worldState latches STAND there).
   * @post `done` within standToleranceM of the alternative stand (and its floor); `stuck`/`failed`.
   */
  const beginStandAlt = (
    key: string,
    target: { x: number; y: number; z: number; yaw: number },
    pose: Pose,
  ): Running | undefined => {
    const stand = state.stand;
    if (!stand || stand.key !== key) return undefined;
    const alt = { x: target.x, y: target.y, z: target.z, yaw: target.yaw };
    log(`STANDALT key=${key} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} target=${alt.x.toFixed(2)},${alt.z.toFixed(2)}`);
    let walked = navCtx.walkPoint(pose, alt, new Set());
    if (!walked) {
      log(`STANDALT none key=${key} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} target=${alt.x.toFixed(2)},${alt.z.toFixed(2)}`);
      return undefined;
    }
    log(`STANDALT walked key=${key} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} kind=${isWedge(walked) ? "wedge" : "plan"} points=${walked.points.length}`);
    if (!isWedge(walked)) state.resolveStand?.(walked);
    let goal = state.resolvedStand ?? alt;
    const here0 = session.world.self();
    if (here0 && Math.hypot(here0.x - goal.x, here0.z - goal.z) <= D.movement.standToleranceM &&
        Math.abs(here0.y - goal.y) > D.movement.standGoalY) return undefined;
    let follow = navCtx.followFor(walked);
    let stopped = false;
    let retried = false;
    return {
      id: `standAlt:${key}`,
      kind: "standAlt",
      arg: key,
      moving: true,
      started: clock(),
      tick(current, nowTick) {
        const self = session.world.self();
        if (self && Math.hypot(self.x - goal.x, self.z - goal.z) <= D.movement.standToleranceM) {
          if (Math.abs(self.y - goal.y) > D.movement.standGoalY) return "failed";
          if (!stopped) {
            stopped = true;
            send({ moveX: 0, moveZ: 0, yaw: goal.yaw });
          }
          return "done";
        }
        const step = follow.step(current, otherPawns(session), nowTick);
        send(step.input);
        if (step.status === "stuck") return "stuck";
        if (step.status === "arrived") {
          if (isWedge(walked)) {
            if (retried) return "failed";
            retried = true;
            walked = navCtx.walkPoint(current, alt, new Set());
            if (!walked) return "failed";
            if (!isWedge(walked)) state.resolveStand?.(walked);
            goal = state.resolvedStand ?? goal;
            follow = navCtx.followFor(walked);
            return "running";
          }
          if (!stopped) {
            stopped = true;
            send({ moveX: 0, moveZ: 0, yaw: goal.yaw });
          }
          return "done";
        }
        return "running";
      },
    };
  };

  const beginRide = (arg: string, pose: Pose, byGoal = false): Running | undefined => {
    const graph = session.world.sceneGraph();
    if (!graph) return undefined;
    let portal: ScenePortal | undefined;
    let reverse = false;
    let from: { shaft: string; index: number } | undefined;
    let to: { shaft: string; index: number } | undefined;
    if (byGoal) {
      const cut = arg.indexOf(":");
      const shaft = cut >= 0 ? arg.slice(0, cut) : "";
      const goalStop = cut >= 0 ? arg.slice(cut + 1) : arg;
      const shaftPlace = graph.placeById.get(shaft) as { stops?: readonly number[] } | undefined;
      if (!shaftPlace?.stops) return undefined;
      const self = session.world.self();
      const here = self ? session.world.placeOf(self)?.id : undefined;
      const hereStop = here ? stopOf(here) : undefined;
      let fromIndex = hereStop?.index;
      if (fromIndex === undefined && self) {
        let best = Infinity;
        for (let i = 0; i < shaftPlace.stops.length; i += 1) {
          const d = Math.abs(shaftPlace.stops[i]! - self.y);
          if (d < best) { best = d; fromIndex = i; }
        }
      }
      if (fromIndex === undefined) return undefined;
      const fromId = `${shaft}@${fromIndex}`;
      portal = graph.portals.find((item) => item.kind === "elevator"
        && ((item.a === fromId && item.b === goalStop) || (item.b === fromId && item.a === goalStop)));
      if (!portal) return undefined;
      reverse = portal.b === fromId;
      from = stopOf(reverse ? portal.b : portal.a);
      to = stopOf(reverse ? portal.a : portal.b);
    } else {
      // `ride:<up|down>:<portalId>`, and live portal ids contain a colon themselves.
      const cut = arg.indexOf(":");
      const direction = cut >= 0 ? arg.slice(0, cut) : "up";
      const portalId = cut >= 0 ? arg.slice(cut + 1) : arg;
      reverse = direction === "down";
      portal = graph.portals.find((item) => item.kind === "elevator" && item.id === portalId);
      if (!portal) return undefined;
      from = stopOf(reverse ? portal.b : portal.a);
      to = stopOf(reverse ? portal.a : portal.b);
    }
    if (!portal || !from || !to || from.shaft !== to.shaft) return undefined;
    const shaftPlace = graph.placeById.get(from.shaft);
    if (!shaftPlace) return undefined;
    const landingAt = reverse ? portal.at.b : portal.at.a;
    const destinationAt = reverse ? portal.at.a : portal.at.b;
    const landing = { x: landingAt[0], y: landingAt[1], z: landingAt[2] };
    const destination = { x: destinationAt[0], y: destinationAt[1], z: destinationAt[2] };
    let phase: "landing" | "summon" | "enter" | "exit" = "landing";
    let waitAt = clock();
    const firstWalk = navCtx.walkPoint(pose, landing, new Set());
    if (!firstWalk) return undefined;
    let follow = navCtx.followFor(firstWalk);
    let exitFollow: ReturnType<typeof navCtx.followFor> | undefined;
    let exitDestination = destination;
    return {
      id: `${byGoal ? "rideTo" : "ride"}:${arg}`,
      kind: byGoal ? "rideTo" : "ride",
      arg: arg,
      moving: true,
      started: clock(),
      tick(current, nowTick, now) {
        const self = session.world.self();
        if (!self) return "running";
        const cab = session.world.cabs().find((item) => item.id === from.shaft);
        const atLanding = Math.hypot(self.x - landing.x, self.z - landing.z) <= D.movement.rideNearM;
        if (phase === "landing") {
          this.moving = true;
          if (atLanding) {
            phase = "summon";
            waitAt = now;
            session.input.callElevator(from.shaft, from.index);
            return "running";
          }
          const step = follow.step(current, otherPawns(session), nowTick);
          send(step.input);
          return step.status === "stuck" ? "stuck" : "running";
        }
        if (phase === "summon") {
          this.moving = false;
          if (cab && cab.at === from.index && cab.phase === "idle") {
            const centre = cabCentre(shaftPlace.polygon, cab.y);
            const enterWalk = navCtx.walkPoint(current, centre, new Set());
            if (!enterWalk) return "failed";
            follow = navCtx.followFor(enterWalk);
            phase = "enter";
            return "running";
          }
          if (now - waitAt > D.movement.rideSummonMs) return "failed";
          return "running";
        }
        if (phase === "enter") {
          this.moving = true;
          if (session.world.placeOf(self)?.id === from.shaft) {
            phase = "exit";
            waitAt = now;
            session.input.callElevator(from.shaft, to.index);
            return "running";
          }
          const step = follow.step(current, otherPawns(session), nowTick);
          send(step.input);
          return step.status === "stuck" ? "stuck" : step.status === "arrived" ? "failed" : "running";
        }
        // Ride, then step out: wait for the destination stop and open doors.
        if (!(cab && cab.at === to.index && cab.phase === "idle")) {
          if (now - waitAt > D.movement.rideWaitMs) return "failed";
          return "running";
        }
        this.moving = true;
        if (!exitFollow) {
          const target = rideExitTarget(session, shaftPlace, from.shaft, landing, destination, cab.y);
          const outWalk = navCtx.walkPoint(current, target, new Set());
          if (!outWalk) return "failed";
          exitFollow = navCtx.followFor(outWalk);
          exitDestination = target;
        }
        if (Math.hypot(self.x - exitDestination.x, self.z - exitDestination.z) <= D.movement.rideNearM) return "done";
        const step = exitFollow.step(current, otherPawns(session), nowTick);
        send(step.input);
        return step.status === "stuck" ? "stuck" : "running";
      },
    };
  };

  const beginDoor = (arg: string, pose: Pose): Running | undefined => {
    // `goToDoor:<door>:<place>` names the side; the door is the part before it.
    // 344: the rank chain and the stand fallbacks are gone — the named side
    // only; a failure is the typed step result the brain's one retry/planner sees.
    const cut = arg.indexOf(":");
    const baseId = cut < 0 ? arg : arg.slice(0, cut);
    // 307: the step may name the door-SET base (`…-22`); the crossings and the
    // body rows use the leaf (`…-22-0`). Resolve the leaf when the base has no body.
    const doorId = session.world.doorBody(baseId) !== undefined
      ? baseId
      : session.world.doorBody(`${baseId}-0`) !== undefined ? `${baseId}-0` : baseId;
    const named = cut < 0 ? undefined : arg.slice(cut + 1);
    const stand = navCtx.standFor(doorId, named, pose);
    if (!stand) return undefined;
    const walked = navCtx.walkPoint(pose, stand, new Set());
    if (!walked) return undefined;
    const follow = navCtx.followFor(walked);
    return {
      id: `goToDoor:${arg}`,
      kind: "goToDoor",
      arg: arg,
      moving: true,
      started: clock(),
      onDone() {
        state.sticky = `door:${doorId}`;
      },
      tick(current, nowTick) {
        const self = session.world.self();
        if (self && Math.hypot(self.x - stand.x, self.z - stand.z) <= 0.3) return "done";
        const step = follow.step(current, otherPawns(session), nowTick);
        send(step.input);
        if (step.status === "stuck") return "stuck";
        if (step.status === "arrived") return "done";
        return "running";
      },
    };
  };

  const beginUnlock = (doorId: string, pose: Pose): Running | undefined => {
    const body = session.world.doorBody(doorId);
    if (!body) return undefined;
    // 345: the named-only 344 standFor needs the bot's current side; the 344
    // fallback deletion left this caller passing undefined, so the unlock faced
    // the door body centre instead of the approach stand.
    const stand = navCtx.standFor(doorId, navCtx.here(), pose);
    const face = stand ?? { x: body.position[0], y: pose.y, z: body.position[2] };
    const use: UseState = { started: clock(), sent: false, second: false, secondAt: 0 };
    const walked = navCtx.walkPoint(pose, { x: face.x, y: face.y, z: face.z }, new Set());
    const follow = walked ? navCtx.followFor(walked) : undefined;
    let armed = false;
    return {
      id: `unlock:${doorId}`,
      kind: "unlock",
      arg: doorId,
      moving: follow !== undefined,
      started: clock(),
      tick(current, nowTick, now) {
        const self = session.world.self();
        const near = !!self && Math.hypot(self.x - face.x, self.z - face.z) <= 0.35;
        if (!near) {
          // 391: no direct wish. The approach is the planned walk; if it
          // cannot plan, hold and let the step time out/fail.
          if (follow) {
            const step = follow.step(current, otherPawns(session), nowTick);
            send(step.input);
            if (step.status === "stuck") return "stuck";
          } else {
            send({ moveX: 0, moveZ: 0, yaw: Math.atan2(face.x - current.x, face.z - current.z) });
          }
          if (now - use.started > 8_000) return "failed";
          return "running";
        }
        if (!armed) {
          armed = true;
          use.started = now;
        }
        return navCtx.useDoor(doorId, use, current, now, true);
      },
    };
  };

  const beginPickup = (pickupId: string, pose: Pose): Running | undefined => {
    const item = session.world.pickupPlacements().find((row) => row.id === pickupId);
    if (!item) return undefined;
    const omit = new Set([pickupBoxSource(pickupId), pickupId]);
    const stand = pickupSafeStand(session, item, pose, omit, D.movement.walkClearanceM);
    if (!stand) {
      log(`pickup: no safe stand for ${pickupId} at=${item.minX.toFixed(2)}..${item.maxX.toFixed(2)},${item.minZ.toFixed(2)}..${item.maxZ.toFixed(2)}`);
      return undefined;
    }
    log(`pickup: safe stand id=${pickupId} at=${stand.x.toFixed(2)},${stand.z.toFixed(2)} touch=${stand.touch.toFixed(2)} clearance=${(session.world.pawnRadius + D.movement.walkClearanceM).toFixed(2)} radius=${session.world.pawnRadius.toFixed(2)} near=${stand.nearSource ?? "-"}#${stand.nearId ?? "-"}@${stand.nearDist !== undefined ? stand.nearDist.toFixed(2) : "-"} cands=${stand.cands} omit=${[...omit].join(",")} item=${item.minX.toFixed(2)}..${item.maxX.toFixed(2)},${item.minZ.toFixed(2)}..${item.maxZ.toFixed(2)}`);
    let walked = navCtx.walkPoint(pose, { x: stand.x, y: pose.y, z: stand.z }, omit);
    if (!walked) {
      log(`pickup: plan none id=${pickupId} target=${stand.x.toFixed(2)},${stand.z.toFixed(2)}`);
      return undefined;
    }
    let walkLen = 0;
    for (let i = 1; i < walked.points.length; i += 1) {
      walkLen += Math.hypot(walked.points[i]![0] - walked.points[i - 1]![0], walked.points[i]![2] - walked.points[i - 1]![2]);
    }
    log(`pickup: plan id=${pickupId} points=${walked.points.length} len=${walkLen.toFixed(2)} wedge=${isWedge(walked) ? 1 : 0} door=${walked.door?.id ?? "-"} target=${stand.x.toFixed(2)},${stand.z.toFixed(2)} start=${pose.x.toFixed(2)},${pose.z.toFixed(2)} ammo=${session.world.ammo()}`);
    const last = walked.points[walked.points.length - 1];
    // @why A plan ending below the item's box (or with the feet above its top)
    //      can never take it; fail now instead of pressing under it for 30 s.
    // A wedge ends at the clear start, not the pickup; the target re-plan checks it.
    if (!isWedge(walked) && last && (last[1] + session.world.pawnHeight < item.minY || last[1] > item.maxY)) {
      log(`pickup: no floor for ${pickupId} (plan ends y=${last[1].toFixed(2)}, item y=${item.minY.toFixed(2)}..${item.maxY.toFixed(2)})`);
      return undefined;
    }
    let follow = navCtx.followFor(walked);
    let waitStart = 0;
    let retried = false;
    let lastPickupAt = 0;
    let lastPickupKey = "";
    const pickupBoxes = (self: Pose): string => {
      const out: string[] = [];
      for (const box of session.world.aabbs) {
        const source = box.source ?? "";
        if (source.endsWith("-box") || source === "aabb") continue;
        if (!capsuleOverlapsAabb(self.x, self.y, self.z, session.world.pawnRadius, session.world.pawnHeight, {
          minX: box.minX, maxX: box.maxX, minY: box.minY ?? 0, maxY: box.maxY ?? 0, minZ: box.minZ, maxZ: box.maxZ,
        })) continue;
        out.push(`${source}#${box.id ?? "-"}`);
      }
      return out.length > 0 ? out.join(",") : "-";
    };
    return {
      id: `pickup:${pickupId}`,
      kind: "pickup",
      arg: pickupId,
      moving: true,
      started: clock(),
      onDone() {
        state.collected?.add(pickupId);
        state.sticky = `pickup:${pickupId}`;
      },
      tick(current, nowTick, now) {
        const self = session.world.self();
        const touching = !!self && capsuleOverlapsAabb(
          self.x, self.y, self.z, session.world.pawnRadius, session.world.pawnHeight, item,
        );
        const step = follow.step(current, otherPawns(session), nowTick);
        const taken = pickupTaken(session, item);
        const boxes = pickupBoxes(current);
        const wait = waitStart ? ((now - waitStart) / 1000).toFixed(2) : "0.00";
        const wedge = isWedge(walked);
        const key = `${touching ? 1 : 0}|${taken ? 1 : 0}|${step.status}|${wedge ? 1 : 0}|${boxes}`;
        if (lastPickupAt === 0 || key !== lastPickupKey || now - lastPickupAt >= 1000) {
          log(`pickup: tick id=${pickupId} at=${current.x.toFixed(2)},${current.z.toFixed(2)} touching=${touching ? 1 : 0} taken=${taken ? 1 : 0} follow=${step.status} wait=${wait} wedge=${wedge ? 1 : 0} rem=${step.rem.toFixed(2)} scale=${step.scale.toFixed(2)} ammo=${session.world.ammo()} boxes=${boxes}`);
          lastPickupAt = now;
          lastPickupKey = key;
        }
        // 408: the gear fact alone is not the settled arrival; the pickup step is
        // done only when the follower has settled on the safe stand. The mission
        // boundary waits for this (brain.ts).
        if (taken && step.status === "arrived" && !wedge) {
          log(`pickup: settled id=${pickupId} at=${current.x.toFixed(2)},${current.z.toFixed(2)} touching=${touching ? 1 : 0} taken=1 follow=${step.status} wait=${wait} wedge=0 rem=${step.rem.toFixed(2)} scale=${step.scale.toFixed(2)} ammo=${session.world.ammo()} boxes=${boxes}`);
          return "done";
        }
        if (step.status === "arrived" && wedge) {
          if (retried) {
            log(`pickup: failed id=${pickupId} why=wedge-retry at=${current.x.toFixed(2)},${current.z.toFixed(2)} touching=${touching ? 1 : 0} taken=${taken ? 1 : 0} follow=${step.status} wait=${wait} wedge=1 rem=${step.rem.toFixed(2)} scale=${step.scale.toFixed(2)} ammo=${session.world.ammo()} boxes=${boxes}`);
            return "failed";
          }
          retried = true;
          walked = navCtx.walkPoint(current, { x: stand.x, y: pose.y, z: stand.z }, omit);
          if (!walked) {
            log(`pickup: failed id=${pickupId} why=rewalk-none at=${current.x.toFixed(2)},${current.z.toFixed(2)} touching=${touching ? 1 : 0} taken=${taken ? 1 : 0} follow=${step.status} wait=${wait} wedge=1 rem=${step.rem.toFixed(2)} scale=${step.scale.toFixed(2)} ammo=${session.world.ammo()} boxes=${boxes}`);
            return "failed";
          }
          follow = navCtx.followFor(walked);
          waitStart = 0;
          return "running";
        }
        // 476: only the arrived wait/settle stops the input. A bare touching while
        // the follower is still running (the item's box edge, far from the safe
        // stand) must not halt the approach or start the 2.0 s pickupWaitMs wait.
        if (step.status === "arrived") {
          if (waitStart === 0) waitStart = now;
          send({ moveX: 0, moveZ: 0, yaw: current.yaw });
          if (now - waitStart > D.movement.pickupWaitMs) {
            log(`pickup: failed id=${pickupId} why=wait-timeout at=${current.x.toFixed(2)},${current.z.toFixed(2)} touching=${touching ? 1 : 0} taken=${taken ? 1 : 0} follow=${step.status} wait=${wait} wedge=${wedge ? 1 : 0} rem=${step.rem.toFixed(2)} scale=${step.scale.toFixed(2)} ammo=${session.world.ammo()} boxes=${boxes}`);
            return "failed";
          }
          return "running";
        }
        send(step.input);
        if (step.status === "stuck") return "stuck";
        return "running";
      },
    };
  };

  const beginWalkPoint = (arg: string, pose: Pose, kind: string): Running | undefined => {
    const [rawX, rawZ] = arg.split(",");
    const x = Number(rawX);
    const z = Number(rawZ);
    if (!Number.isFinite(x) || !Number.isFinite(z)) return undefined;
    const target = { x, y: pose.y, z };
    log(`WALKPOINT kind=${kind} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} target=${x.toFixed(2)},${z.toFixed(2)}`);
    let walked = navCtx.walkPoint(pose, target, new Set());
    if (!walked) {
      log(`WALKPOINT none kind=${kind} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} target=${x.toFixed(2)},${z.toFixed(2)}`);
      return undefined;
    }
    log(`WALKPOINT walked kind=${kind} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} target=${x.toFixed(2)},${z.toFixed(2)} walk=${isWedge(walked) ? "wedge" : "plan"} points=${walked.points.length}`);
    let follow = navCtx.followFor(walked);
    let use: UseState | undefined;
    let phase: "walk" | "press" | "retry" = "walk";
    let doorId = walked.door?.id;
    let retried = false;
    return {
      id: `${kind}:${arg}`,
      kind,
      arg,
      moving: true,
      started: clock(),
      tick(current, nowTick) {
        if (phase === "press" && doorId) {
          use ??= { started: clock(), sent: false, second: false, secondAt: 0 };
          const status = navCtx.useDoor(doorId, use, current, clock(), false);
          if (status === "failed") return "failed";
          if (status === "done") phase = "retry";
          return "running";
        }
        if (phase === "retry") {
          if (retried) return "failed";
          retried = true;
          walked = navCtx.walkPoint(current, target, new Set());
          if (!walked) return "failed";
          follow = navCtx.followFor(walked);
          doorId = walked.door?.id;
          phase = "walk";
          return "running";
        }
        const self = session.world.self();
        if (self && Math.hypot(self.x - x, self.z - z) <= D.movement.arrivalM) return "done";
        const step = follow.step(current, otherPawns(session), nowTick);
        send(step.input);
        if (step.status === "stuck") return "stuck";
        if (step.status === "arrived") {
          if (isWedge(walked)) {
            if (retried) return "failed";
            retried = true;
            walked = navCtx.walkPoint(current, target, new Set());
            if (!walked) return "failed";
            follow = navCtx.followFor(walked);
            doorId = walked.door?.id;
            return "running";
          }
          if (doorId) {
            phase = "press";
            return "running";
          }
          return "done";
        }
        return "running";
      },
    };
  };

  return {
    navigate(target, pose) {
      switch (target.kind) {
        case "goTo":
          return beginGoTo(target.place, pose);
        case "goToDoor": {
          const arg = target.place === undefined ? target.door : `${target.door}:${target.place}`;
          return beginDoor(arg, pose);
        }
        case "crossPortal": {
          const arg = target.place === "" ? target.door : `${target.door}:${target.place}`;
          return navigateCrossPortal(navCtx, `crossPortal:${arg}`, arg, pose, state.operatorId);
        }
        case "standAt":
          return beginStand(target.key, pose);
        case "standAlt":
          return beginStandAlt(target.key, target, pose);
        case "ride":
          return beginRide(`${target.direction}:${target.portal}`, pose);
        case "rideTo":
          return beginRide(`${target.shaft}:${target.stop}`, pose, true);
        case "unlock":
          return beginUnlock(target.door, pose);
        case "pickup": {
          const run = beginPickup(target.pickupId, pose);
          if (run) {
            run.kind = target.movement;
            run.id = `${target.movement}:${target.pickupId}`;
          }
          return run;
        }
        case "walkPoint":
          return beginWalkPoint(`${target.x},${target.z}`, pose, target.movement);
        default:
          return undefined;
      }
    },
  };
}
