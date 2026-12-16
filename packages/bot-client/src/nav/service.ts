// ARCHITECTURE: R1c-2a — the 338 target union, the typed NavState and the low-level movement service.
//   Navigator target implementations own the begin* machines (goTo/standAt/ride/goToDoor/unlock/pickup/
//   walkPoint/crossPortal); the beginDoor rank chain and fallbacks remain for R1c-2b (task 344).
// Wiring: the brain builds one NavState (the low-level state plus the goal/door/sticky/collected
//   accessors) and createNavigator(state); its STEP_BINDERS map the plan step to NavTarget and call
//   Navigator.navigate; the 327 crossPortal seam (navigate.ts) uses the low-level service; the brain
//   keeps the goal/plan and the one retry.
// Order: createLowLevelNav -> the target machines -> createNavigator; the brain's accessors keep
//   plan/stand/resolvedStand/doorClaim/sticky/collected in sync.
// Invariants: the 337/341 rows, committedReplans=0, typed=busy:10, navRetries=6 max 1, one crossing,
//   alt=0; the fallback branches remain (task 344); no new planner/fallback/tunable/JSON/GA key and
//   no service -> brain runtime import; `Running`/`Walk`/`UseState`/`TickStatus` are owned by
//   `nav/types.ts`.
import type { BotSession } from "../connection.js";
import type { BrainDoctrine } from "../brain-json.js";
import { navigateCrossPortal, pressDoor, type NavContext } from "./navigate.js";
import type { FollowInput, Pose } from "../../../../src/shared/nav/follow.js";
import { wishTo } from "../../../../src/shared/nav/follow.js";
import type { Gate } from "../../../../src/shared/nav/route.js";
import type { ScenePortal } from "../../../../src/shared/scene-graph.js";
import { placeAt, stopOf } from "../../../../src/shared/scene-graph.js";
import type { Stand } from "../../../../src/shared/nav/stand.js";
import type { Plan, WorldState } from "../../../../src/shared/bots/goap.js";
import { moveIntent } from "../../../../src/shared/look.js";
import { pickupBoxSource, capsuleOverlapsAabb } from "../../../../src/shared/pickups.js";
import type { createNavCache } from "../../../../src/shared/nav/legs.js";
import {
  approachStalled,
  createDoorThread,
  createWalker,
  landingStand,
  shutNearStand,
  standFree,
  cabCentre,
  doneClaimKey,
  nearestFreeCell,
  otherPawns,
  pickupTaken,
  pursuitStalled,
  queueGate,
  rideExitTarget,
  type LowLevelState,
} from "./move.js";
import type { Running, TickStatus, UseState, Walk } from "./types.js";

/** The current goal's stand (the 338 boundary; the R1c-2a stand state). */
export type NavStand = { key: string; x: number; y: number; z: number; yaw: number };

/** The 338 target union. */
export type NavTarget =
  | { kind: "goTo"; place: string }
  | { kind: "goToDoor"; door: string; place?: string }
  | { kind: "crossPortal"; door: string; place: string }
  | { kind: "standAt"; key: string }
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
  doorClaim?: string;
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
 * Build the low-level service for one brain run. `state` is the low-level subset
 * of the typed NavState; the walk helpers are the moved `createWalker` functions;
 * `useDoor` wraps the existing `pressDoor`; `threadFor` is the moved
 * `createDoorThread`. No target-union wiring and no beginDoor rank chain.
 */
export function createLowLevelNav(state: NavState): LowLevelNav {
  const walker = createWalker(state);
  return {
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
    const firstWalk = navCtx.walkPlace(place, pose);
    if (!firstWalk) return undefined;
    let walked: Walk = firstWalk;
    let phase: "walk" | "use" = "walk";
    let use: UseState | undefined;
    let follow = navCtx.followFor(walked);
    // 314: the walk stall — a plain goTo had no recovery, so a wall corner made the
    // GOAP re-plan the same route (313-arm/312-cover: 0/7 staged, seats on the hall
    // corners). Same path/net window as the door approach, then a de-wedge / re-plan.
    const WALK_STALL_MS = 6_000;
    const walkSamples: Array<{ x: number; z: number; at: number }> = [];
    let walkReroutes = 0;
    let dewedge: { x: number; z: number } | undefined;
    let dewedgeTicks = 0;
    // 315: bot-bot contact arbitration. Two seats converging on one door both
    // pushed, oscillated and `stuck` (the operator's replan hypothesis). The higher
    // id yields for ~0.4 s (a rule both pawns can compute), the lower proceeds.
    let yieldLogged = false;
    // 322: the hold has a budget — a stationary teammate near the door otherwise
    // freezes the step forever (the operator's stop + re-issue workaround).
    let holdStartedAt = 0;
    let blockBackoffUntil = 0;
    let blockAway = 0;
    let blockRetried = false;
    let lastMoveAt = 0;
    let lastX = 0;
    let lastZ = 0;
    // 267: the threading corridor for the walk's open door; drives the wish
    // inside the aperture instead of the follower's 1.2 m pure pursuit.
    let thread = walked.thread ? navCtx.threadFor(walked.thread) : undefined;
    let threadEntered = false;
    let threadTicks = 0;
    // 297: a press that never opens the door (no door frame) used to fail the
    // step after one 1 s window. Re-send the use once before giving up; the
    // retry is logged so a genuinely stuck door stays visible.
    let pressTries = 0;
    const releaseDoor = (): void => {
      if (!state.doorClaim) return;
      log(`door claim=${state.doorClaim} owner=${session.world.self()?.id ?? "?"} event=released`);
      session.claims.release(state.doorClaim);
      state.doorClaim = undefined;
    };
    return {
      id: `goTo:${place}`,
      kind: "goTo",
      arg: place,
      moving: phase === "walk",
      started: clock(),
      onDone() {
        state.sticky = undefined;
      },
      tick(current, nowTick, now) {
        if (phase === "walk" && !walked.doorId && navCtx.here() === place) {
          releaseDoor();
          return "done";
        }
        if (blockBackoffUntil !== 0) {
          if (now < blockBackoffUntil) {
            send({ ...moveIntent(blockAway, 1, 0), yaw: blockAway });
            return "running";
          }
          blockBackoffUntil = 0;
        }
        if (dewedge !== undefined && dewedgeTicks > 0) {
          dewedgeTicks -= 1;
          const yawD = Math.atan2(dewedge.x - current.x, dewedge.z - current.z);
          send({ ...moveIntent(yawD, 1, 0), yaw: yawD });
          if (Math.hypot(dewedge.x - current.x, dewedge.z - current.z) < 0.4) dewedge = undefined;
          return "running";
        }
        if (phase === "walk" && thread === undefined && dewedge === undefined) {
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
          // 315: contact arbitration — a teammate inside the capsule is a squeeze;
          // the higher id gives way (a lateral step) for 0.4 s.
          {
            const selfP = session.world.self();
            const near = selfP === undefined ? undefined : session.world.others()
              .filter((p) => p.id !== selfP.id && Math.hypot(p.x - current.x, p.z - current.z) < 1.2)
              .sort((l, r) => l.id - r.id)[0];
            if (selfP !== undefined && near !== undefined) {
              if (selfP.id > near.id) {
                // 322: 3 s budget, then proceed anyway (the watchdog covers the rest).
                if (holdStartedAt === 0) holdStartedAt = now;
                if (now - holdStartedAt < 3_000) {
                  send({ moveX: 0, moveZ: 0, yaw: current.yaw });
                  if (!yieldLogged) {
                    yieldLogged = true;
                    log(`WALK contact other=${near.id} at=${current.x.toFixed(2)},${current.z.toFixed(2)} yield=1`);
                  }
                  return "running";
                }
                holdStartedAt = 0;
              } else {
                holdStartedAt = 0;
                if (!yieldLogged) {
                  yieldLogged = true;
                  log(`WALK contact other=${near.id} at=${current.x.toFixed(2)},${current.z.toFixed(2)} yield=0`);
                }
              }
            } else {
              yieldLogged = false;
              holdStartedAt = 0;
            }
          }
          walkSamples.push({ x: current.x, z: current.z, at: now });
          while (walkSamples.length > 2 && now - walkSamples[0]!.at > 7_000) walkSamples.shift();
          if (walkReroutes < 3 && pursuitStalled(walkSamples, now, WALK_STALL_MS, 3, 0.5)) {
            walkReroutes += 1;
            walkSamples.length = 0;
            const g = walked.grid;
            const cell = nearestFreeCell(g, current.x, current.z, 1.5, current.y);
            log(`WALK noprogress at=${current.x.toFixed(2)},${current.z.toFixed(2)} reroute=${cell ? "dewedge" : "replan"}`);
            if (cell) {
              dewedge = { x: cell.x, z: cell.z };
              dewedgeTicks = 15;
              return "running";
            }
            const rewalked = navCtx.walkPlace(place, current);
            if (rewalked) {
              walked = rewalked;
              follow = navCtx.followFor(rewalked);
              thread = rewalked.thread ? navCtx.threadFor(rewalked.thread) : undefined;
            }
            return "running";
          }
        }
        if (phase === "use" && walked.doorId && use) {
          this.moving = false;
          if (!use.sent) log(`DOOROPEN id=${walked.doorId} at=${current.x.toFixed(2)},${current.z.toFixed(2)} reason=claim ms=0`);
          const status = navCtx.useDoor(walked.doorId, use, current, now, false);
          // One retry only: the fork's `pressTries < 2` allowed two, contradicting
          // its own "re-send the use once" comment and the task's bound.
          if (status === "failed" && pressTries < 1) {
            pressTries += 1;
            log(`PRESS retry door=${walked.doorId} try=${pressTries}`);
            use = { started: now, sent: false, second: false, secondAt: 0 };
            return "running";
          }
          return status;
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
        if (step.status === "stuck") {
          // 322: a blocking teammate gets ONE bounded back-off before `stuck`
          // (a replan would take the same blocked route: the endless-replan loop).
          if (blockBackoffUntil !== 0 && now < blockBackoffUntil) return "running";
          blockBackoffUntil = 0;
          const selfB = session.world.self();
          const blocker = selfB === undefined ? undefined : session.world.others()
            .filter((p) => p.id !== selfB.id && Math.hypot(p.x - current.x, p.z - current.z) < 1.5)
            .sort((l, r) => l.id - r.id)[0];
          if (blocker !== undefined && !blockRetried) {
            blockRetried = true;
            blockBackoffUntil = now + 600;
            blockAway = Math.atan2(current.x - blocker.x, current.z - blocker.z);
            send({ ...moveIntent(blockAway, 1, 0), yaw: blockAway });
            log(`WALK blocked other=${blocker.id} at=${current.x.toFixed(2)},${current.z.toFixed(2)} backoff=1`);
            return "running";
          }
          return "stuck";
        }
        if (step.status === "arrived") {
          if (walked.doorId) {
            phase = "use";
            this.moving = false;
            use = { started: now, sent: false, second: false, secondAt: 0 };
            return "running";
          }
          if (navCtx.here() === place) {
            releaseDoor();
            return "done";
          }
          return "failed";
        }
        return "running";
      },
    };
  };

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
    let walked = navCtx.walkPoint(pose, spread, new Set());
    if (!walked) return undefined;
    // 223: the walk targets the member's own vertex — never the shared point.
    // 228: the ARRIVAL TEST and the STAND fact must be the same reachable point
    // (the 151 invariant above). 223 made the arrival test the spread vertex
    // while `state.resolvedStand` (the fact) stayed the walk's snapped last point; when
    // `planPath` snaps the vertex, the action finishes 0.35 m from the vertex but
    // the fact (measured at the snap) never latches, so the 1.5 s `threat` tick
    // restarts it (goap-tasks-19: 69 `replan threat` in the 47.63 order, 33-43 s
    // settles; the threat-free 71.31 order settled in 6.7-9.7 s). The seat may
    // stop up to the snap (~1 m) off its vertex; the vertex distinction stands.
    state.resolveStand?.(walked);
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
    let stopped = false;
    // 322: the stand approach's hold budget (a stationary teammate near the slot
    // must not freeze it forever).
    let standHoldAt = 0;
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
          state.resolveStand?.(walked);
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
        // 322: a teammate standing on the vertex — accept arrival within 1.5 m
        // instead of circling the blocker forever (the operator's circle).
        if (phase === "walk") {
          const selfO = session.world.self();
          const taken = selfO !== undefined && session.world.others()
            .some((p) => p.id !== selfO.id && Math.hypot(p.x - goal.x, p.z - goal.z) < 1.5);
          if (taken && Math.hypot(current.x - goal.x, current.z - goal.z) < 1.6) {
            if (!stopped) {
              stopped = true;
              send({ moveX: 0, moveZ: 0, yaw: goal.yaw });
              log(`stand taken at=${current.x.toFixed(2)},${current.z.toFixed(2)} goal=${goal.x.toFixed(2)},${goal.z.toFixed(2)}`);
            }
            return "done";
          }
        }
        // 315: the stand approach arbitrates too — two seats heading to adjacent
        // slots met head-on and circled (team b). The higher id sidesteps right.
        {
          const selfC = session.world.self();
          const nearC = selfC === undefined ? undefined : session.world.others()
            .filter((p) => p.id !== selfC.id && Math.hypot(p.x - current.x, p.z - current.z) < 1.2)
            .sort((l, r) => l.id - r.id)[0];
          if (selfC !== undefined && nearC !== undefined && selfC.id > nearC.id) {
            const nowS = clock();
            if (standHoldAt === 0) standHoldAt = nowS;
            if (nowS - standHoldAt < 3_000) {
              send({ moveX: 0, moveZ: 0, yaw: current.yaw });
              return "running";
            }
            standHoldAt = 0;
          }
        }
        const step = follow.step(current, otherPawns(session), nowTick);
        send(step.input);
        if (step.status === "stuck") return "stuck";
        if (step.status === "arrived") {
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
    // 213: the named place is the stand side — never the nearest/current side.
    const cut = arg.indexOf(":");
    const baseId = cut < 0 ? arg : arg.slice(0, cut);
    // 307: the step may name the door-SET base (`…-22`); the crossings and the
    // body rows use the leaf (`…-22-0`). Resolve the leaf when the base has no body.
    const doorId = session.world.doorBody(baseId) !== undefined
      ? baseId
      : session.world.doorBody(`${baseId}-0`) !== undefined ? `${baseId}-0` : baseId;
    const named = cut < 0 ? undefined : arg.slice(cut + 1);
    let stand = navCtx.standFor(doorId, named, pose);
    if (!stand) return undefined;
    // 269: a shut leaf must be pressed from the pawn's side. The plan can name the
    // far side (the -0-7 step names the hall while the pawn is outside); the walk
    // to that stand then has to cross the shut leaf (path=no-portal) and wedges.
    {
      const graph0 = session.world.sceneGraph();
      const row0 = session.world.door(doorId);
      const self0 = session.world.self();
      const herePlace = self0 ? session.world.placeOf(self0)?.id : undefined;
      const standPlace = graph0 ? placeAt(graph0, stand.x, stand.y, stand.z).id : undefined;
      if (row0 && !row0.open && graph0 && herePlace !== undefined && standPlace !== undefined && standPlace !== herePlace) {
        const near = navCtx.standFor(doorId, herePlace, pose);
        const nearPlace = near ? placeAt(graph0, near.x, near.y, near.z).id : undefined;
        const nearStand = navCtx.shutNearStand(!row0.open, herePlace, standPlace, near, nearPlace);
        if (nearStand) {
          log(`STAND door=${doorId} at=${nearStand.x.toFixed(2)},${nearStand.z.toFixed(2)} place=${herePlace} why=shut-near-side`);
          stand = nearStand;
        }
      }
    }
    // 287: the approach stand must be capsule-clear at the walk margin. The
    // b1-5 default stand is not (the 285 253-stuck loop), so fall to the landing
    // stand; the STAND line names both points and the result.
    const standClearAt = (p: { x: number; y: number; z: number }): boolean =>
      navCtx.standFree(session, p.x, p.z, p.y, D.movement.walkClearanceM);
    let standClear = standClearAt(stand);
    let standWhy = "-";
    const graph287 = session.world.sceneGraph();
    if (!standClear && graph287) {
      const landing = navCtx.landingStand(session, doorId, placeAt(graph287, stand.x, stand.y, stand.z).id);
      if (landing) {
        stand = landing;
        standClear = standClearAt(stand);
        standWhy = "landing";
      }
    }
    // 218: the leader takes the near stand; the followers wait 2 m behind it so
    // they cannot crowd the doorway and stall the leader.
    const self0 = session.world.self();
    const team0 = self0 ? session.world.teamOf(self0.id) : undefined;
    const ids0 = team0 !== undefined
      ? [...session.world.playerIds()].filter((id) => session.world.teamOf(id) === team0 && id !== state.operatorId).sort((a, b) => a - b)
      : [];
    const rank0 = self0 ? ids0.indexOf(self0.id) : -1;
    let queue = stand;
    let nearStand = stand;
    if (rank0 > 0) {
      const body0 = session.world.doorBody(doorId);
      if (body0) {
        const dx = stand.x - body0.position[0];
        const dz = stand.z - body0.position[2];
        const len = Math.hypot(dx, dz) || 1;
        const dist = D.movement.teamQueueM * rank0;
        const nx = dx / len;
        const nz = dz / len;
        // 222: the queue is behind the door (normal); the follower's own near
        // offset is sideways (tangent) so it never walks back to the leader's stand.
        queue = { x: stand.x + nx * dist, y: stand.y, z: stand.z + nz * dist };
        nearStand = { x: stand.x - nz * dist, y: stand.y, z: stand.z + nx * dist };
      }
    }
    const graph = session.world.sceneGraph();
    const standPlace = graph ? placeAt(graph, stand.x, stand.y, stand.z).id : "?";
    const self = session.world.self();
    const here = self ? session.world.placeOf(self)?.id : undefined;
    const team = self ? session.world.teamOf(self.id) : undefined;
    const teamIds = team !== undefined
      ? [...session.world.playerIds()]
          .filter((id) => session.world.teamOf(id) === team && id !== state.operatorId)
          .sort((a, b) => a - b)
      : [];
    const rank = self ? teamIds.indexOf(self.id) : -1;
    const leaderId = teamIds[0];
    const isLeader = self !== undefined && self.id === leaderId;
    const claimKey = `door:${team ?? "-"}:${doorId}`;
    // 287: the crossing's release marker. The seat that crosses acquires
    // `door:<team>:<door>:done:<rank>`; the next rank reads it. Unlike the 285
    // position check it survives a step re-creation and a late follower.
    const doneKey = (r: number): string => doneClaimKey(team, doorId, r);
    const stepStarted = clock();
    /** 246 instrumentation: the door step lifecycle, with the failure branch named. */
    const doorStep = (phase: "start" | "done" | "failed", why: string, at?: Pose): void => {
      const s1 = session.world.self();
      const pl = s1 ? session.world.placeOf(s1)?.id ?? "?" : "?";
      log(`DOORSTEP seat=${s1?.id ?? "?"} rank=${rank} door=${doorId} named=${named ?? "-"} side=${here !== undefined && standPlace === here ? "near" : "far"} phase=${phase} why=${why} at=${at ? `${at.x.toFixed(2)},${at.z.toFixed(2)}` : "-"} place=${pl} dt=${((clock() - stepStarted) / 1000).toFixed(2)}`);
    };
    if (isLeader) session.claims.acquire(claimKey, D.team.doorClaimTtlMs);
    let owned = false;
    let ownedLogged = false;
    // 245: rank-chain the claim. A follower only contends for the door once the
    // previous rank's pawn has owned and released it; without this the step that
    // happens to be created first owns the first-come claim and the queue
    // inverts. `queueGate` keeps the report's two 12 s timeout branches.
    let prevSeen = false;
    let gateWait = 0;
    // 259: latch the 12 s timeout line; run 29 logged it every tick.
    let timeoutLogged = false;
    // 287: the claim release is logged once per seat.
    let releaseLogged = false;
    // 325b: a queue-mate in the capsule is a hold, not a path failure. Bounded
    // by `queueHoldMs` so a genuinely blocked queue still fails and replans.
    let contactHoldAt = 0;
    let contactHoldLogged = false;
    // 325b: the previous rank still owns the stand; step up only once it has left
    // (bounded by `queueHoldMs`).
    let standWaitAt = 0;
    let standHoldLogged = false;
    const prevId = rank > 0 ? teamIds[rank - 1] : undefined;
    const releaseClaim = (): void => {
      if (state.doorClaim !== claimKey) return;
      log(`door claim=${claimKey} owner=${session.world.self()?.id ?? "?"} event=released reason=door-step-done`);
      session.claims.release(claimKey);
      state.doorClaim = undefined;
    };
    log(`STAND seat=${self?.id ?? "?"} door=${doorId} stand=${stand.x.toFixed(2)},${stand.z.toFixed(2)} near=${nearStand.x.toFixed(2)},${nearStand.z.toFixed(2)} queue=${queue.x.toFixed(2)},${queue.z.toFixed(2)} clear=${standClear ? 1 : 0} why=${standWhy}`);
    log(`door ${doorId} named=${named ?? "-"} stand=${standPlace} side=${here !== undefined && standPlace === here ? "near" : "far"} claim=${claimKey} lead=${leaderId ?? "-"} rank=${rank}`);
    /** 245 instrumentation: the queue/step-up geometry, per seat, once per phase. */
    const queueLine = (phase: string, at?: Pose): void => {
      const body1 = session.world.doorBody(doorId);
      const self1 = session.world.self();
      const dx1 = stand.x - (body1?.position[0] ?? 0);
      const dz1 = stand.z - (body1?.position[2] ?? 0);
      const len1 = Math.hypot(dx1, dz1) || 1;
      const dDoor = Math.hypot(stand.x - (body1?.position[0] ?? 0), stand.z - (body1?.position[2] ?? 0));
      log(`QUEUE seat=${self1?.id ?? "?"} rank=${rank} phase=${phase} door=${body1 ? `${body1.position[0].toFixed(2)},${body1.position[2].toFixed(2)}` : "?"} n=${(dx1 / len1).toFixed(3)},${(dz1 / len1).toFixed(3)} stand=${stand.x.toFixed(2)},${stand.z.toFixed(2)} queue=${queue.x.toFixed(2)},${queue.z.toFixed(2)} near=${nearStand.x.toFixed(2)},${nearStand.z.toFixed(2)} dDoor=${dDoor.toFixed(2)}${at ? ` at=${at.x.toFixed(2)},${at.z.toFixed(2)}` : ""}`);
    };
    /**
     * 325b: the wait/queue walk must not turn a queue-mate in the capsule into a
     * `stuck` (the outer avoid-retry leaves the queue and the seat churns on the
     * walls). Hold in place for at most `queueHoldMs`, then let the caller fail.
     * @post True when a teammate is within the contact radius and the hold has
     *       budget left; sends a zero wish (the host holds the last input).
     */
    const holdOnContact = (current: Pose, now: number): boolean => {
      const mate = otherPawns(session).some((pawn) => Math.hypot(pawn.x - current.x, pawn.z - current.z) < 1.2);
      if (!mate) {
        contactHoldAt = 0;
        return false;
      }
      if (contactHoldAt === 0) contactHoldAt = now;
      if (now - contactHoldAt >= D.movement.queueHoldMs) return false;
      send({ moveX: 0, moveZ: 0, yaw: current.yaw });
      if (!contactHoldLogged) {
        contactHoldLogged = true;
        log(`QUEUE wait seat=${session.world.self()?.id ?? "?"} rank=${rank} at=${current.x.toFixed(2)},${current.z.toFixed(2)} hold=1`);
      }
      return true;
    };
    queueLine("create");
    let walked = navCtx.walkPoint(pose, queue, new Set());
    if (!walked) {
      // 261: the rank-2/3 queue point can be unreachable (run 29/259: rank 3 in
      // a building, rank 2 target-blocked); the 264 live proof is stand-first
      // (the near stand only if the stand itself cannot plan).
      walked = navCtx.walkPoint(pose, stand, new Set()) ?? navCtx.walkPoint(pose, nearStand, new Set());
      if (walked) log(`STAND door=${doorId} at=${stand.x.toFixed(2)},${stand.z.toFixed(2)} place=${standPlace} queue=${queue.x.toFixed(2)},${queue.z.toFixed(2)} why=queue-unreachable`);
    }
    if (!walked) {
      doorStep("failed", "walk");
      return undefined;
    }
    doorStep("start", "create", pose);
    // 269: if the pawn's own cell is blocked, the follower cannot leave it (the
    // -0-7 stuck pose -22.25,27.28). A short host-resolved de-wedge moves it to
    // the nearest free cell before the follower resumes.
    let dewedge: { x: number; z: number } | undefined;
    {
      const g = walked.grid;
      const i = Math.floor((pose.x - g.minX) / g.cell);
      const j = Math.floor((pose.z - g.minZ) / g.cell);
      const blocked = i < 0 || j < 0 || i >= g.w || j >= g.h || g.blocked[j * g.w + i] !== 0;
      if (blocked) {
        dewedge = nearestFreeCell(g, pose.x, pose.z, 1.5, pose.y);
        log(`APPROACH door=${doorId} pose=${pose.x.toFixed(2)},${pose.z.toFixed(2)} startBlocked=1 dewedge=${dewedge ? `${dewedge.x.toFixed(2)},${dewedge.z.toFixed(2)}` : "none"}`);
      }
    }
    let dewedgeTicks = dewedge ? 15 : 0;
    let follow = navCtx.followFor(walked);
    // 308: the approach's stall window. The walk to the queue/stand re-plans to the
    // same corner every 200 ms and the seat slides on the hall wall for tens of
    // seconds (307-match9: 46 s to stage; 4-20 collisions/seat). The queue/gate WAIT
    // is not a stall — `waitingGate` suppresses the window there.
    const STALL_WIN_MS = 6_000;
    const stallSamples: Array<{ d: number; at: number }> = [];
    let reroutes = 0;
    let waitingGate = false;
    let atQueue = rank0 > 0;
    return {
      id: `goToDoor:${arg}`,
      kind: "goToDoor",
      arg: arg,
      moving: true,
      started: clock(),
      onDone() {
        state.sticky = `door:${doorId}`;
        // 287: record the crossing for the next rank (the TTL covers a slow walk).
        session.claims.acquire(doneKey(rank), D.team.doneClaimTtlMs);
      },
      tick(current, nowTick, now) {
        waitingGate = false;
        if (dewedge !== undefined && dewedgeTicks > 0) {
          const dg = walked!.grid;
          const di = Math.floor((current.x - dg.minX) / dg.cell);
          const dj = Math.floor((current.z - dg.minZ) / dg.cell);
          const stillBlocked = di < 0 || dj < 0 || di >= dg.w || dj >= dg.h || dg.blocked[dj * dg.w + di] !== 0;
          if (!stillBlocked) {
            dewedgeTicks = 0;
          } else {
            dewedgeTicks -= 1;
            const yaw = Math.atan2(dewedge.x - current.x, dewedge.z - current.z);
            send({ ...moveIntent(yaw, 1, 0), yaw });
            return "running";
          }
        }
        // 308: the approach stall — distance closure to the stand/queue point.
        if (!waitingGate) {
          const lastPoint = walked!.points[walked!.points.length - 1];
          const tgt = lastPoint ? { x: lastPoint[0], z: lastPoint[2] } : stand;
          const dNow = Math.hypot(current.x - tgt.x, current.z - tgt.z);
          stallSamples.push({ d: dNow, at: now });
          while (stallSamples.length > 2 && now - stallSamples[0]!.at > STALL_WIN_MS) stallSamples.shift();
          const firstS = stallSamples[0]!;
          if (reroutes < 3 && dNow > 1 && now - firstS.at >= STALL_WIN_MS && approachStalled(stallSamples, now, STALL_WIN_MS, 0.5)) {
            reroutes += 1;
            stallSamples.length = 0;
            const target = reroutes % 2 === 1 ? nearStand : stand;
            const rewalked = navCtx.walkPoint(current, target, new Set());
            log(`door noprogress at=${current.x.toFixed(2)},${current.z.toFixed(2)} d=${dNow.toFixed(2)} best=${Math.min(...[dNow]).toFixed(2)} win=${(STALL_WIN_MS / 1000).toFixed(1)}`);
            if (rewalked) {
              walked = rewalked;
              follow = navCtx.followFor(rewalked);
              log(`door reroute to=${target.x.toFixed(2)},${target.z.toFixed(2)} why=${reroutes % 2 === 1 ? "side" : "waypoint"}`);
            } else {
              log(`door reroute to=${target.x.toFixed(2)},${target.z.toFixed(2)} why=no-plan`);
            }
          }
        }
        const self = session.world.self();
        if (!owned) {
          const row0 = session.world.claims().get(claimKey);
          const gate = queueGate(rank, prevId, row0?.owner, prevSeen, gateWait, now, D.movement.queueHoldMs);
          prevSeen = gate.prevSeen;
          gateWait = gate.gateWait;
          // 287: the release is the previous rank's done CLAIM (host table). It
          // survives a step re-creation and a follower that starts late; the hold
          // clock still only names the hold.
          const prevDone = rank > 0 ? session.world.claims().get(doneKey(rank - 1)) !== undefined : false;
          if (prevDone && !gate.pass && !releaseLogged) {
            releaseLogged = true;
            const rel = session.world.self();
            log(`QUEUE release seat=${rel?.id ?? "?"} rank=${rank} via=claim key=${doneKey(rank - 1)}`);
          }
          if (gate.timeout !== undefined && !timeoutLogged && !prevDone) {
            timeoutLogged = true;
            const hold = session.world.self();
            log(`QUEUE hold seat=${hold?.id ?? "?"} rank=${rank} at=${hold ? `${hold.x.toFixed(1)},${hold.z.toFixed(1)}` : "?"} reason=${gate.timeout}`);
          }
          if (!gate.pass && !prevDone) {
            waitingGate = true;
            const stepGate = follow.step(current, otherPawns(session), nowTick);
            send(stepGate.input);
            if (stepGate.status === "stuck") {
              if (holdOnContact(current, now)) return "running";
              releaseClaim();
              return "stuck";
            }
            return "running";
          }
          const row = row0;
          // 227: the leader retries too. The host table is first-come
          // (`claims.ts` ignores a claim while another pawn owns the key); a
          // follower whose beginDoor ran first can hold the door, and the old
          // `!isLeader` guard left the leader waiting on its own follower's
          // whole mission. 225: seat 1 (leader) stalled 160 s at the hall door
          // and only the `stuck` recovery at 162.5 s freed it.
          if (row === undefined) session.claims.acquire(claimKey, D.team.doorClaimTtlMs);
          owned = self !== undefined && session.world.claims().get(claimKey)?.owner === self.id;
          if (owned && !ownedLogged) {
            ownedLogged = true;
            log(`door claim=${claimKey} owner=${self?.id ?? "?"} rank=${rank} event=acquired`);
          }
          if (!owned) {
            const step = follow.step(current, otherPawns(session), nowTick);
            send(step.input);
            if (step.status === "stuck") {
              if (holdOnContact(current, now)) return "running";
              releaseClaim();
              return "stuck";
            }
            // 216/217: the gate holds at the near side until the leader passes and
            // releases; then the next follower owns and the step completes.
            return "running";
          }
          state.doorClaim = claimKey;
        }
        if (atQueue && rank0 > 0 && (self === undefined || Math.hypot(self.x - queue.x, self.z - queue.z) > D.movement.queueArrivalM)) {
          const stepQueue = follow.step(current, otherPawns(session), nowTick);
          send(stepQueue.input);
          if (stepQueue.status === "stuck") {
            if (holdOnContact(current, now)) return "running";
            releaseClaim();
            return "stuck";
          }
          return "running";
        }
        if (atQueue && rank0 > 0) {
          // 325b: do not step onto the stand while the previous rank is still on
          // it. The 325-pin run's lead pressed from the stand while rank 1
          // stepped up into it (16 s to walk 3 m, `WALK contact other=14` on the
          // lead) and the lead gave up `no-plan:unknown`.
          // `otherPawns` is a follow probe (x/z/radius only) — the id lookup needs
          // the world rows, or `prevNear` is silently always false (325-queue: rank
          // 1 stepped onto the lead's stand and the lead then stuck at the door).
          const prevPawn = prevId === undefined ? undefined : session.world.others().find((pawn) => pawn.id === prevId);
          const prevNear = prevPawn !== undefined && Math.hypot(prevPawn.x - stand.x, prevPawn.z - stand.z) <= D.movement.teamQueueM;
          if (prevNear) {
            if (standWaitAt === 0) standWaitAt = now;
            if (now - standWaitAt < D.movement.queueHoldMs) {
              send({ moveX: 0, moveZ: 0, yaw: current.yaw });
              if (!standHoldLogged) {
                standHoldLogged = true;
                log(`QUEUE stand-wait seat=${session.world.self()?.id ?? "?"} rank=${rank} prev=${prevId} at=${current.x.toFixed(2)},${current.z.toFixed(2)}`);
              }
              return "running";
            }
          } else {
            standWaitAt = 0;
          }
          // 245: step up along the door normal to the stand itself. The tangent
          // offset fanned the line sideways (rank 2 landed in the hall wall) and
          // let a follower finish beside the leader instead of behind it.
          queueLine("stepup", current);
          const near = navCtx.walkPoint(current, stand, new Set());
          if (!near) {
            doorStep("failed", "step-up", current);
            return "failed";
          }
          follow = navCtx.followFor(near);
          atQueue = false;
          return "running";
        }
        if (self && Math.hypot(self.x - stand.x, self.z - stand.z) <= 0.3) {
          releaseClaim();
          doorStep("done", "-", current);
          return "done";
        }
        const step = follow.step(current, otherPawns(session), nowTick);
        send(step.input);
        if (step.status === "stuck") return "stuck";
        if (step.status === "arrived") {
          releaseClaim();
          doorStep("done", "-", current);
          return "done";
        }
        return "running";
      },
    };
  };

  const beginUnlock = (doorId: string, pose: Pose): Running | undefined => {
    const body = session.world.doorBody(doorId);
    if (!body) return undefined;
    const stand = navCtx.standFor(doorId, undefined, pose);
    const face = stand ?? { x: body.position[0], y: pose.y, z: body.position[2] };
    const use: UseState = { started: clock(), sent: false, second: false, secondAt: 0 };
    let armed = false;
    return {
      id: `unlock:${doorId}`,
      kind: "unlock",
      arg: doorId,
      moving: false,
      started: clock(),
      tick(current, _tick, now) {
        const self = session.world.self();
        const near = !!self && Math.hypot(self.x - face.x, self.z - face.z) <= 0.35;
        if (!near) {
          send(wishTo(current, face, 1));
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
    const center = {
      x: (item.minX + item.maxX) / 2,
      y: pose.y,
      z: (item.minZ + item.maxZ) / 2,
    };
    const omit = new Set([pickupBoxSource(pickupId), pickupId]);
    const walked = navCtx.walkPoint(pose, center, omit);
    if (!walked) return undefined;
    const last = walked.points[walked.points.length - 1];
    // @why A plan ending below the item's box (or with the feet above its top)
    //      can never take it; fail now instead of pressing under it for 30 s.
    if (last && (last[1] + session.world.pawnHeight < item.minY || last[1] > item.maxY)) {
      log(`pickup: no floor for ${pickupId} (plan ends y=${last[1].toFixed(2)}, item y=${item.minY.toFixed(2)}..${item.maxY.toFixed(2)})`);
      return undefined;
    }
    const follow = navCtx.followFor(walked);
    let waitStart = 0;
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
        if (pickupTaken(session, item)) return "done";
        const self = session.world.self();
        const touching = !!self && capsuleOverlapsAabb(
          self.x, self.y, self.z, session.world.pawnRadius, session.world.pawnHeight, item,
        );
        const step = follow.step(current, otherPawns(session), nowTick);
        if (step.status === "arrived" || touching) {
          if (waitStart === 0) waitStart = now;
          send(wishTo(current, center, touching ? 0.35 : 1));
          if (now - waitStart > D.movement.pickupWaitMs) return "failed";
          return step.status === "stuck" ? "stuck" : "running";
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
    let walked = navCtx.walkPoint(pose, target, new Set());
    if (!walked) return undefined;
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
          return navigateCrossPortal(navCtx, `crossPortal:${arg}`, arg, pose);
        }
        case "standAt":
          return beginStand(target.key, pose);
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
