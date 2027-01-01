/**
 * Task 329 R1 — the navigation seam's cross-portal macro.
 *
 * The 327 `PortalQueue` and the 328 align search are wrapped here as the first
 * `Navigate` target: `request -> stable slot -> granted -> align -> press ->
 * cross (267 thread) -> clear -> release`. The seam owns the typed failure and
 * the token release; the R3 step runtime owns the one retry per step.
 */
// ARCHITECTURE: The navigation seam's `crossPortal` target and the moved `pressDoor` primitive, with the R2d
//   bot-local follower at the seam's `makeFollow`; the 327 queue, the 328 align and the 267 thread stay.
// Wiring: `brain.ts` builds the `NavContext` (session/doctrine/velocityBook) and its `crossPortal` step binder
//   calls `navigateCrossPortal`; the seam's `makeFollow` uses `createBotFollower` with the context's velocity
//   book and `doctrine.nav.*` tunables; the brain's other door steps still call `pressDoor` from here.
// Order: the context is built after `walkToPoint`/`send` exist and before `STEP_BINDERS`; a step's token is
//   released on its goal completion, its abort, its failure, or its clear (each logs a release reason);
//   the slot phase follows the live queue head (the idempotent request; a live index change re-plans the
//   slot walk from the current pose).
// Invariants: a hard failure releases the token and reports one typed reason; the seam never retries a hard
//   failure internally (the R3 runtime owns the one retry per step); the step reports `committed` for a
//   crossing (the runtime protects it from the four navigation replans); the goal-completion hook
//   releases the token even at the place threshold (the R0 finding 7 leak); the R2 follower/velocity book
//   and the 344/345 target/state contract stay; the R5-365 slot phase re-reads the idempotent
//   `portalQueue.request` each tick and re-plans only on a live index change; no new planner/fallback
//   beyond the `doctrine.nav` schema.
import type { BotSession } from "../connection.js";
import { shutDoorBoxes, type BrainDoctrine } from "../brain-json.js";
import {
  type FollowInput,
  type FollowPawn,
  type Pose,
} from "../../../../src/shared/nav/follow.js";
import { placeAt } from "../../../../src/shared/scene-graph.js";
import { doorInReach } from "../../../../src/shared/doors.js";
import { portalQueue, type PortalGrant } from "../portal-queue.js";
import { collisionBoxes, createDoorThread, doorThreadGeometry, doneClaimKey, portalGap, standFree } from "./move.js";
import { dagColliderFor } from "./dag-collision.js";
import type { Step } from "../brain/runtime.js";
import type { TickStatus, UseState, Walk } from "./types.js";
import { failureLine, type NavFailureReason } from "./failures.js";
import { createBotFollower, type BotFollower } from "./follow.js";
import type { VelocityBook } from "./velocity.js";

/** The seam's shared context: the session, doctrine, log/send/clock and the walk helpers. */
export type NavContext = {
  session: BotSession;
  doctrine: BrainDoctrine;
  clock: () => number;
  log: (line: string) => void;
  send: (input: FollowInput) => void;
  velocityBook: VelocityBook;
  walkToPoint: (
    pose: Pose,
    target: { x: number; y: number; z: number },
    omit: ReadonlySet<string>,
  ) => Walk | undefined;
};

/** The current pose's other pawns, in the follower's input shape. */
function otherPawns(session: BotSession): FollowPawn[] {
  const radius = session.world.pawnRadius;
  return session.world.others().map((pawn) => ({ id: pawn.id, x: pawn.x, z: pawn.z, radius }));
}

/** The follower for one walk (the 327 `makeFollow`; R2 owns the follower itself). */
function makeFollow(
  session: BotSession,
  walked: Walk,
  book: VelocityBook,
  log: (line: string) => void,
  nav: BrainDoctrine["nav"],
  clearance: number,
): BotFollower {
  // 485: the cross-portal follower's log carries the NavTarget/goal (the walk's
  // final point); the 505 standAt legs use the follower's own FOLLOWER trace.
  const goal = walked.points[walked.points.length - 1];
  const target = goal === undefined ? "-" : `${goal[0].toFixed(2)},${goal[2].toFixed(2)}`;
  const followLog = (line: string): void => log(`NAV485 target=${target} ${line}`);
  return createBotFollower(walked.points, {
    radius: session.world.pawnRadius,
    height: session.world.pawnHeight,
    boxes: [...collisionBoxes(session), ...shutDoorBoxes(session)],
    world: session.world,
    collider: dagColliderFor(session.world),
    clearance,
    passages: walked.passages,
    selfId: session.world.self()?.id,
    velocityBook: book,
    log: followLog,
    neighborDistM: nav.neighborDistM,
    timeHorizonS: nav.timeHorizonS,
    portalZoneM: nav.portalZoneM,
    portalSpeedScale: nav.portalSpeedScale,
    stuckTicks: nav.stuckTicks,
    creepFloor: nav.creepFloor,
  });
}

/**
 * Move the door press helper behind the seam (R1). The function is the 327
 * implementation verbatim; the brain's other door steps import it from here.
 * @post `done` when the leaf is open (or the lock is cleared), `failed` on the
 *       use wait; `running` otherwise.
 */
export function pressDoor(
  session: BotSession,
  doorId: string,
  use: UseState,
  pose: Pose,
  now: number,
  send: (command: FollowInput) => void,
  useWaitMs: number,
  unlock: boolean,
): TickStatus {
  const body = session.world.doorBody(doorId);
  const door = session.world.door(doorId);
  if (!body || !door) return "failed";
  // 391: the press is yaw-only (no displacement); the align target owns the position.
  send({ moveX: 0, moveZ: 0, yaw: Math.atan2(body.position[0] - pose.x, body.position[2] - pose.z) });
  const press = (): boolean => session.input.use();
  if (unlock) {
    if (!door.locked && door.open) return "done";
    if (door.locked) {
      if (!use.sent) {
        if (press()) use.sent = true;
        else if (now - use.started > useWaitMs) return "failed";
        return "running";
      }
      if (now - use.started > useWaitMs) return "failed";
      return "running";
    }
    if (door.open) return "done";
    if (!use.second) {
      if (press()) {
        use.second = true;
        use.secondAt = now;
      } else if (now - use.started > useWaitMs) return "failed";
      return "running";
    }
    if (now - use.secondAt > useWaitMs) return "failed";
    return "running";
  }
  if (door.open) return "done";
  if (!use.sent) {
    if (press()) use.sent = true;
    else if (now - use.started > useWaitMs) return "failed";
    return "running";
  }
  if (now - use.started > useWaitMs) return "failed";
  return "running";
}

/**
 * `Navigate({ kind: "crossPortal", doorId, farPlace })`: the 327 macro, wrapped.
 * @post The returned step's `tick` reports `done` only after the clear; it
 *       reports a typed `failure` (and releases the token) on a hard failure.
 *       The `onGoal` hook releases the token when the brain's goal completes at
 *       the place threshold; `onAbort` releases it when the mission ends.
 * @invariant The slot phase follows the live queue head: an index change updates the ticket and
 *            re-plans the slot walk from the current pose (test: r5_crossPortal_slot_follows_the_live_queue_head).
 * @see PortalQueue
 */
export function navigateCrossPortal(
  ctx: NavContext,
  id: string,
  arg: string,
  pose: Pose,
  operatorId?: number,
): Step | undefined {
  const { session, doctrine: D, clock, log, send, walkToPoint } = ctx;
  const cut = arg.indexOf(":");
  const doorId = cut < 0 ? arg : arg.slice(0, cut);
  const farPlace = cut < 0 ? undefined : arg.slice(cut + 1);
  const body = session.world.doorBody(doorId);
  const graph = session.world.sceneGraph();
  const portal = graph?.portals.find((row) => row.kind === "door" && (row.door ?? row.id) === doorId);
  const selfNow = session.world.self();
  if (!body || !graph || !portal || !selfNow) {
    log(`NAV fail seat=${selfNow?.id ?? "?"} door=${doorId} reason=no-path`);
    return undefined;
  }
  const here = session.world.placeOf(selfNow)?.id;
  const nearPlace = here === portal.a ? portal.a : here === portal.b ? portal.b : undefined;
  if (nearPlace === undefined) {
    log(`NAV fail seat=${selfNow.id} door=${doorId} reason=no-path`);
    return undefined;
  }
  const farSide = nearPlace === portal.a ? portal.b : portal.a;
  if (farPlace !== undefined && farPlace !== farSide) {
    log(`NAV fail seat=${selfNow.id} door=${doorId} reason=no-path`);
    return undefined;
  }
  const a = portal.at.a;
  const b = portal.at.b;
  const len = Math.hypot(b[0] - a[0], b[2] - a[2]);
  if (!(len > 1e-6)) {
    log(`NAV fail seat=${selfNow.id} door=${doorId} reason=blocked`);
    return undefined;
  }
  const ux = (b[0] - a[0]) / len;
  const uz = (b[2] - a[2]) / len;
  // Near-side sign of the aperture axis at the creation pose.
  const side = (selfNow.x - body.position[0]) * ux + (selfNow.z - body.position[2]) * uz <= 0 ? 1 : -1;
  const signed = (x: number, z: number): number => ((x - body.position[0]) * ux + (z - body.position[2]) * uz) * side;
  const sA = signed(a[0], a[2]);
  const at = (s: number): { x: number; y: number; z: number } => {
    const delta = s - sA;
    return { x: a[0] + ux * side * delta, y: pose.y, z: a[2] + uz * side * delta };
  };
  // 328: stand as close to the leaf as the capsule allows before pressing —
  // the use volume is only 0.75 m on some doors' approach side, so a fixed
  // offset can press from outside its reach (the -0-7 leaf never opened).
  const align = (() => {
    for (let s = -0.5; s >= -1.5; s -= 0.1) {
      const p = at(s);
      if (placeAt(graph, p.x, p.y, p.z).id !== nearPlace) continue;
      if (standFree(session, p.x, p.z, p.y, D.movement.walkClearanceM)) return p;
    }
    return at(-1.45);
  })();
  // Keep-right of the approach direction (f = u*side): right = (f.z, -f.x).
  const rx = uz * side;
  const rz = -ux * side;
  /** The stable queue slot for a ticket index: a line behind the alignment, keep-right. */
  const slotAt = (index: number): { x: number; y: number; z: number } => {
    const back = 1.2 + 2.0 * index;
    return { x: align.x - ux * side * back + rx * 0.5, y: pose.y, z: align.z - uz * side * back + rz * 0.5 };
  };
  const clear = at(1.5);
  const gap = portalGap(session.world.aabbs, portal, { x: body.position[0], z: body.position[2] }, log) ?? portal.width;
  const threadGeom = doorThreadGeometry({
    doorId,
    atA: a,
    atB: b,
    wall: { x: body.position[0], z: body.position[2] },
    gap,
    radius: session.world.pawnRadius,
    from: { x: pose.x, z: pose.z },
  });
  if (!threadGeom) {
    log(`NAV fail seat=${selfNow.id} door=${doorId} reason=blocked`);
    return undefined;
  }
  const thread = createDoorThread(threadGeom);
  const selfId = selfNow.id;
  const team = session.world.teamOf?.(selfId);
  // 404: the team lead (lowest self id, operator excluded) takes the exit token first.
  // A follower does not request until the previous rank's done claim exists; the done
  // marker is written at the crossing. The old host doorClaim stays deleted.
  const teamIds = team === undefined
    ? []
    : [...session.world.playerIds()]
        .filter((bid) => session.world.teamOf?.(bid) === team && bid !== operatorId)
        .sort((left, right) => left - right);
  const teamRank = teamIds.indexOf(selfId);
  const rank = teamRank >= 0 ? teamRank : 0;
  const prevId = rank > 0 ? teamIds[rank - 1] : undefined;
  const prevDoneKey = team !== undefined && rank > 0 ? doneClaimKey(team, doorId, rank - 1) : undefined;
  const priority = -rank;
  const gateWaitMs = D.movement.queueHoldMs;
  const gateReady = (): boolean =>
    rank === 0 || prevDoneKey === undefined || session.world.claims().get(prevDoneKey) !== undefined;
  const gateAt = clock();
  const gate = gateReady();
  let ticket: PortalGrant = gate ? portalQueue.request(doorId, selfId, priority) : { index: 0, granted: false };
  let waitStart = gate && !ticket.granted ? clock() : 0;
  let waitS = 0;
  let traversalStart: number | undefined = ticket.granted ? clock() : undefined;
  let doneClaimed = false;
  let phase: "gate" | "slot" | "align" | "press" | "cross" | "clear" = gate ? "slot" : "gate";
  let follow: BotFollower | undefined;
  let use: UseState | undefined;
  let released = false;
  const phaseSeen = new Set<string>();
  const phaseLog = (name: string, extra = ""): void => {
    if (phaseSeen.has(name)) return;
    phaseSeen.add(name);
    log(`CROSS seat=${selfId} door=${doorId} phase=${name}${extra}`);
  };
  const started = clock();
  const release = (reason: string): void => {
    if (released) return;
    released = true;
    portalQueue.release(doorId, selfId);
    // R3 evidence: the token release path on every exit (completion, failure, abort).
    log(`CROSS seat=${selfId} door=${doorId} phase=release reason=${reason}`);
  };
  const claimDone = (observedPhase: string, at: Pose): void => {
    if (doneClaimed || team === undefined || teamRank < 0) return;
    doneClaimed = true;
    const key = doneClaimKey(team, doorId, rank);
    session.claims.acquire(key, D.team.doneClaimTtlMs);
    log(`CROSS seat=${selfId} door=${doorId} phase=doneClaim rank=${rank} key=${key} place=${farSide} observed=${observedPhase} at=${at.x.toFixed(2)},${at.z.toFixed(2)}`);
  };
  const planSlot = (from: Pose, index = ticket.index): void => {
    const w = walkToPoint(from, slotAt(index), new Set());
    follow = w ? makeFollow(session, w, ctx.velocityBook, ctx.log, ctx.doctrine.nav, ctx.doctrine.movement.walkClearanceM) : undefined;
  };
  if (phase !== "gate") {
    planSlot(pose);
    log(`CROSS seat=${selfId} door=${doorId} phase=request index=${ticket.index} slot=${slotAt(ticket.index).x.toFixed(2)},${slotAt(ticket.index).z.toFixed(2)} team=${team ?? "-"} rank=${rank} priority=${priority} gate=${rank === 0 ? "rank0" : "done"} granted=${ticket.granted ? 1 : 0}`);
  } else {
    phaseLog("gate", ` rank=${rank} prev=${prevId ?? "-"} key=${prevDoneKey ?? "-"} timeoutMs=${gateWaitMs}`);
  }
  log(`ALIGNTARGET seat=${selfId} door=${doorId} target=${align.x.toFixed(2)},${align.z.toFixed(2)} nearPlace=${nearPlace} slot0=${slotAt(0).x.toFixed(2)},${slotAt(0).z.toFixed(2)} slot1=${slotAt(1).x.toFixed(2)},${slotAt(1).z.toFixed(2)} body=${body.position[0].toFixed(2)},${body.position[2].toFixed(2)} portalA=${a[0].toFixed(2)},${a[2].toFixed(2)} leaf=${doorId.slice(doorId.lastIndexOf("-"))} team=${team ?? "-"} rank=${rank}`);
  log(`CROSSDOOR seat=${selfId} door=${doorId} leaf=${doorId.slice(doorId.lastIndexOf("-"))} team=${team ?? "-"} rank=${rank} priority=${priority} near=${nearPlace} far=${farSide} from=${pose.x.toFixed(2)},${pose.z.toFixed(2)} align=${align.x.toFixed(2)},${align.z.toFixed(2)}`);

  let step: Step;
  let gateTicks = 0;
  let alignTicks = 0;
  let lastAlignStatus: string | undefined;
  let lastAlignFollow: string | undefined;
  let lastWalk: { status: string; reason?: "aperture" | "pawn"; plan: string } = { status: "none", plan: "none" };
  let walkPlan = "none";
  let alignWedgeRetried = false;
  const fail = (reason: NavFailureReason, detail: string): TickStatus => {
    if (step.failure === undefined) {
      step.failure = reason;
      log(failureLine(selfId, doorId, { reason, detail }));
    }
    release("fail");
    return "failed";
  };
  step = {
    id,
    kind: "crossPortal",
    arg,
    moving: true,
    started,
    // The crossPortal macro owns the queue request/token from creation; the runtime
    // protects a committed crossing from the four navigation replans.
    committed: true,
    onGoal: () => {
      if (released) return;
      const cur = session.world.self();
      const curPlace = cur ? session.world.placeOf(cur)?.id : undefined;
      const atClear = cur !== undefined && curPlace !== undefined && curPlace !== nearPlace && signed(cur.x, cur.z) >= 1.5;
      if (!atClear) {
        log(`CROSS seat=${selfId} door=${doorId} phase=goal-hold reason=not-clear place=${curPlace ?? "-"}`);
        return;
      }
      release("goal");
      log(`CROSS seat=${selfId} door=${doorId} phase=done reason=goal wait=${waitS.toFixed(2)}s t=${((clock() - started) / 1000).toFixed(2)}s`);
    },
    onAbort: () => {
      if (released) return;
      release("abort");
      log(`CROSS seat=${selfId} door=${doorId} phase=aborted reason=mission-end wait=${waitS.toFixed(2)}s t=${((clock() - started) / 1000).toFixed(2)}s`);
    },
    tick(current, tickNo, now) {
      // 405: the crossing marker is the far-side place change at any phase.
      if (!doneClaimed && (session.world.placeOf(current)?.id ?? "") === farSide) claimDone(phase, current);
      portalQueue.expire(now, D.team.doorClaimTtlMs);
      const grantedNow = portalQueue.granted(doorId, selfId);
      if (grantedNow) portalQueue.touch(doorId, selfId, now);
      if (grantedNow && traversalStart === undefined) {
        traversalStart = now;
        log(`CROSS seat=${selfId} door=${doorId} phase=traversal at=${((now - started) / 1000).toFixed(2)}s stepStart=${started.toFixed(0)} grantAt=${now.toFixed(0)}`);
      }
      if (traversalStart !== undefined && now - traversalStart > 30_000) {
        return fail("timeout", `traversal=${((now - traversalStart) / 1000).toFixed(2)}s`);
      }
      /** Walk to `target`; "arrived" is the arrival, the caller changes phase. */
      const walk = (target: { x: number; y: number; z: number }): TickStatus | "arrived" => {
        if (!follow) {
          const w = walkToPoint(current, target, new Set());
          if (!w) {
            walkPlan = "none";
            lastWalk = { status: "failed", plan: walkPlan };
            return "failed";
          }
          follow = makeFollow(session, w, ctx.velocityBook, ctx.log, ctx.doctrine.nav, ctx.doctrine.movement.walkClearanceM);
          let len = 0;
          for (let i = 1; i < w.points.length; i += 1) {
            const a0 = w.points[i - 1]!;
            const b0 = w.points[i]!;
            len += Math.hypot(b0[0] - a0[0], b0[2] - a0[2]);
          }
          const end = w.points[w.points.length - 1]!;
          walkPlan = `len=${len.toFixed(2)} end=${end[0].toFixed(2)},${end[2].toFixed(2)} dag=1`;
        }
        const stepTick = follow.step(current, otherPawns(session), tickNo);
        send(stepTick.input);
        const status = stepTick.status === "stuck" ? "stuck" : stepTick.status === "arrived" ? "arrived" : "running";
        lastWalk = { status, ...(stepTick.reason === undefined ? {} : { reason: stepTick.reason }), plan: walkPlan };
        if (stepTick.status === "arrived") return "arrived";
        return stepTick.status === "stuck" ? "stuck" : "running";
      };
      if (phase === "gate") {
        // 405: a strict rank gate. The previous rank's done is required; the
        // queueHoldMs expiry fails the step with token-timeout and never requests
        // the team token out of rank. The runtime's one retry may re-create the step.
        // 419: the rank-1 gate wait is at the rank queue slot/keep-right
        // (slotAt(rank), the rank slot behind the rank-0's slotAt(0)), not at the
        // door/aperture; the rank-0's align stays clear. The 405 team gate/token/
        // done and the no-early-request rule are preserved.
        const ready = gateReady();
        if (!ready) {
          if (now - gateAt < gateWaitMs) {
            if (!follow) planSlot(current, rank);
            const status = walk(slotAt(rank));
            if (status === "stuck") follow = undefined;
            if (status === "failed") return fail("busy", "gate-slot");
            step.moving = false;
            gateTicks += 1;
            if (gateTicks % 10 === 1) {
              log(`CROSS seat=${selfId} door=${doorId} phase=gate rank=${rank} prev=${prevId ?? "-"} key=${prevDoneKey ?? "-"} slot=${slotAt(rank).x.toFixed(2)},${slotAt(rank).z.toFixed(2)} wait=${((now - gateAt) / 1000).toFixed(2)}s`);
            }
            return "running";
          }
          // 473: the rank prerequisite is an ordering preference, not the
          // serialization (the queue is); after the hold without the predecessor's
          // done claim, abandon it and join the normal token queue.
          log(`CROSS seat=${selfId} door=${doorId} phase=gate rank=${rank} prev=${prevId ?? "-"} key=${prevDoneKey ?? "-"} gate=abandoned wait=${((now - gateAt) / 1000).toFixed(2)}s`);
        }
        ticket = portalQueue.request(doorId, selfId, priority);
        waitStart = ticket.granted ? 0 : now;
        log(`CROSS seat=${selfId} door=${doorId} phase=request index=${ticket.index} slot=${slotAt(ticket.index).x.toFixed(2)},${slotAt(ticket.index).z.toFixed(2)} rank=${rank} priority=${priority} gate=done granted=${ticket.granted ? 1 : 0} wait=${((now - gateAt) / 1000).toFixed(2)}s`);
        planSlot(current);
        phase = "slot";
        return "running";
      }
      if (phase === "slot") {
        // R5 365: the queue slot follows the live head. The ticket was requested once at the
        // step creation; its index went stale as the queue advanced (the 8-bot door's last
        // tickets sat 15+ m behind the align while holding the door's FIFO position). The
        // idempotent request returns the live index; a change re-plans the slot walk closer.
        const live = portalQueue.request(doorId, selfId, priority);
        if (live.index !== ticket.index) {
          ticket = live;
          follow = undefined;
          planSlot(current);
        }
        if (!portalQueue.granted(doorId, selfId)) {
          const status = walk(slotAt(ticket.index));
          if (status === "failed") return fail("busy", "slot");
          // A stuck slot walk is a mate's plan-time box: hold and re-plan from
          // the current pose next tick (the mate ahead moves when granted).
          if (status === "stuck") follow = undefined;
          step.moving = false;
          return "running";
        }
        if (waitStart !== 0) {
          waitS = (now - waitStart) / 1000;
          log(`CROSS seat=${selfId} door=${doorId} phase=granted wait=${waitS.toFixed(2)}s index=${ticket.index}`);
          waitStart = 0;
        }
        phase = "align";
        follow = undefined;
      }
      if (phase === "align") {
        step.moving = true;
        const hadFollow = follow !== undefined;
        const status = walk(align);
        alignTicks += 1;
        const dist = Math.hypot(current.x - align.x, current.z - align.z);
        const willReset = status === "failed" || status === "stuck";
        const followState = willReset ? (hadFollow ? "reset" : "none") : follow ? "kept" : "none";
        const changed = status !== lastAlignStatus || followState !== lastAlignFollow;
        if (changed || alignTicks % 10 === 1) {
          const near = otherPawns(session)
            .map((pawn) => ({ id: pawn.id, d: Math.hypot(pawn.x - align.x, pawn.z - align.z) }))
            .sort((left, right) => left.d - right.d)
            .slice(0, 3)
            .map((row) => `${row.id ?? "?"}@${row.d.toFixed(1)}`)
            .join(",");
          log(`ALIGN seat=${selfId} door=${doorId} tick=${tickNo} at=${current.x.toFixed(2)},${current.z.toFixed(2)} target=${align.x.toFixed(2)},${align.z.toFixed(2)} dist=${dist.toFixed(2)} status=${status} follow=${followState} reason=${lastWalk.reason ?? "-"} plan=${lastWalk.plan} index=${ticket.index} granted=${portalQueue.granted(doorId, selfId) ? 1 : 0} slot1=${slotAt(1).x.toFixed(2)},${slotAt(1).z.toFixed(2)} others=${near || "-"} leaf=${doorId.slice(doorId.lastIndexOf("-"))} rank=${rank} team=${team ?? "-"}`);
        }
        lastAlignStatus = status;
        lastAlignFollow = followState;
        phaseLog("align", ` at=${align.x.toFixed(2)},${align.z.toFixed(2)} pose=${current.x.toFixed(2)},${current.z.toFixed(2)} status=${status} index=${ticket.index} granted=${portalQueue.granted(doorId, selfId) ? 1 : 0}`);
        // 336: the follower's `arrived` is the align arrival contract. The align
        // target sits up to ~0.2 m beyond the path's snapped end (planPath snaps
        // the goal to a free cell), and the follower's own 0.2 m arrival ball
        // stops the bot at ~0.36 m from the target. The old `dist <= 0.35` gate
        // rejected a legitimate arrival: the 1-bot control stopped at exactly
        // 0.35 (pass) and the 2-bot at 0.36 (fail by 0.01 m). Do not add a
        // second distance gate here; the follower's `arrived` is the arrival.
        // 464: the 409 follower's arrival can stop short of the align (the align
        // target sits up to ~0.5 m beyond the reachable/snapped cell and the
        // 0.2 m arrival ball stops ~0.36 m out); the real gate the host's
        // `tryUseDoor` reads is the door's use volume (`doorInReach`). If the
        // pawn's capsule already overlaps it, press instead of waiting for
        // `arrived` — the "move into the door's use volume and use" contract.
        const inUse = doorInReach(body, {
          // 465: the shared PawnBody carries the self identity/alive flags; the
          // use-volume test reads only the capsule (x/y/z/radius/height).
          id: selfId,
          x: current.x,
          y: current.y,
          z: current.z,
          radius: session.world.pawnRadius,
          height: session.world.pawnHeight,
          alive: true,
        });
        const walkLenMatch = /len=([0-9.]+)/.exec(lastWalk.plan);
        const walkLen = walkLenMatch ? Number(walkLenMatch[1]) : 0;
        // 480 B: the 469 guard's scope extended to the crossPortal align — an
        // arrived on a wedge shorter than the 0.2 m arrival re-plans the slot
        // once instead of pressing from the host face.
        if (status === "arrived" && walkLen > 0 && walkLen < 0.2 && !alignWedgeRetried) {
          alignWedgeRetried = true;
          log(`CROSS seat=${selfId} door=${doorId} phase=align-wedge at=${current.x.toFixed(2)},${current.z.toFixed(2)} len=${walkLen.toFixed(2)} retry=1`);
          follow = undefined;
          planSlot(current);
          return "running";
        }
        if (status === "arrived" || inUse) {
          if (inUse && status !== "arrived") {
            log(`ALIGN-USE seat=${selfId} door=${doorId} at=${current.x.toFixed(2)},${current.z.toFixed(2)} dist=${dist.toFixed(2)} status=${status}`);
          }
          phase = "press";
          use = { started: now, sent: false, second: false, secondAt: 0 };
          return "running";
        }
        if (status === "failed") phaseLog("align-fail");
        if (willReset) follow = undefined;
        return "running";
      }
      if (phase === "press") {
        step.moving = false;
        phaseLog("press");
        const status = pressDoor(
          session, doorId, use ?? { started: now, sent: false, second: false, secondAt: 0 },
          current, now, send, D.movement.useWaitMs, false,
        );
        if (status === "running") return "running";
        if (status === "failed") return fail("door-shut", "press");
        phase = "cross";
        return "running";
      }
      if (phase === "cross") {
        step.moving = true;
        phaseLog("cross");
        const t = thread.tick({ x: current.x, z: current.z });
        if (t.failed !== undefined) return fail("blocked", t.failed);
        if (t.done) {
          phase = "clear";
          follow = undefined;
          return "running";
        }
        if (!t.entered) {
          const status = walk(at(-1.0));
          if (status === "failed" || status === "stuck") follow = undefined;
          return "running";
        }
        send({ moveX: t.moveX, moveZ: t.moveZ, yaw: t.yaw });
        return "running";
      }
      step.moving = true;
      const status = walk(clear);
      const crossed = (session.world.placeOf(current)?.id ?? "") !== nearPlace && signed(current.x, current.z) >= 1.5;
      if (status === "arrived" || crossed || status === "failed" || status === "stuck") {
        release("clear");
        log(`CROSS seat=${selfId} door=${doorId} phase=done wait=${waitS.toFixed(2)}s t=${((now - started) / 1000).toFixed(2)}s`);
        return "done";
      }
      return "running";
    },
  };
  return step;
}
