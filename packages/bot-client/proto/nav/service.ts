// ARCHITECTURE: R1c-2b — the 338 target union, the typed NavState, the low-level movement service and
//   the full R1 target implementations (goTo/standAt/ride/goToDoor/unlock/pickup/walkPoint/crossPortal).
//   The 344 fallback deletion removed the beginDoor rank chain, the chooseStand named/fallback and the
//   walkToPlace alternate-target/direct-landing/stairwell cases; the 327 token and 336 arrival remain.
// Wiring: the brain builds one NavState (the low-level state plus the goal/door/sticky/collected
//   accessors) and createNavigator(state); its STEP_BINDERS map the plan step to NavTarget and call
//   Navigator.navigate; the 327 crossPortal seam (navigate.ts) uses the low-level service; the brain
//   keeps the goal/plan and the one retry; the host rank chain is gone, the 327 PortalQueue
//   token is the one crossing token; a hard target failure is the typed result the brain retries; the 345
//   beginUnlock caller supplies the bot's current side (`here()`) to the named-only standFor (no fallback).
// Order: createLowLevelNav -> the target machines -> createNavigator; the brain's accessors keep
//   plan/stand/resolvedStand/sticky/collected in sync.
// Invariants: the 344 full R1 gate rows (2-bot/place, 8-bot, 16-bot, cover/room/elevator), alt=0, the
//   fallback branches are deleted; the 345 beginUnlock current-side caller keeps the named-only chooseStand; no
//   new planner/fallback/tunable/JSON/GA key and
//   no service -> brain runtime import; `Running`/`Walk`/`UseState`/`TickStatus` are owned by
//   `nav/types.ts`.
import type { BotSession } from "../connection.js";
import type { BrainDoctrine } from "../brain-json.js";
import { navigateCrossPortal, pressDoor, type NavContext } from "./navigate.js";
import { createVelocityBook } from "./velocity.js";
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
  createDoorThread,
  createWalker,
  landingStand,
  shutNearStand,
  standFree,
  cabCentre,
  otherPawns,
  pickupTaken,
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
        if (blockBackoffUntil !== 0) {
          if (now < blockBackoffUntil) {
            send({ ...moveIntent(blockAway, 1, 0), yaw: blockAway });
            return "running";
          }
          blockBackoffUntil = 0;
        }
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
          if (navCtx.here() === place) return "done";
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
