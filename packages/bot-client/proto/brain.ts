/**
 * 20 Hz executor. A GOAP plan becomes a route, a grid path, and world-space inputs.
 * Node-free: the same loop can run in the browser. The CLI owns sockets and argv.
 */
// ARCHITECTURE: The bot executor: goal claim, GOAP plan, route, walk, use, ride, pickup, and attack state machine; a team order pins one exit door and the pursuit/point walks are clearance-clamped.
// Wiring: runMission/runBrain from the CLI and live tests; it drives BotSession input/world; an advisory (team) order also reads world.teamOf/playerIds to choose one door; `navState` is the per-run `NavState` (the low-level state plus the stand/resolvedStand/sticky/collected accessors, the `resolveStand`/`worldState` callbacks and the typed plan), `createNavigator(navState)` is the movement API, the `STEP_BINDERS` map the plan step to `NavTarget` and call `navigator.navigate`, and the `onGoal`/`onAbort` hooks release the crossing token; the R3/R3b `StepRuntime` (`brain/runtime.ts`) resolves each plan step (one instance per action/target across replans, the committed-crossing suppression/guard, the target-change cancellation and the shared failed/stuck one retry), and the R3d planner response waits a bounded cooldown after an exhausted action/target, blocks that action for the run and lets the planner choose a different action (the alternative stand); the `returnFire` binder and the attack stay; the 344 host-claim/rank-chain/fallback branches are deleted; the 351 R2 follower/velocity book run behind the service (one book per run) and read the `doctrine.nav` tunables; the 348 315/322 target-machine avoidance is removed.
// Order: a step result is handled before a new plan — failed and stuck share the runtime's one
//   retry (the second result returns to the planner); an exhausted resolve waits the bounded
//   cooldown, blocks the action/target for the run and lets the planner choose a different action
//   (the alternative stand); then the committed-crossing suppression holds the four protected
//   triggers while a committed crossing is active, and the mission's watch replans on a
//   door/pickup change, the 1 Hz threat watch, or the 5 s safety, and only safety/threat take the
//   warm budget. The replan does not recreate an unchanged step; the runtime resolves
//   keep/cancel/create (an exhausted entry persists for the run).
// Invariants: A pursue plan is rebuilt on `doctrine.pursuit.driftM` target drift or `replanMs`; the straight line is the fallback;
//   the retreat plans one cover/away point, replans only on stuck/a cover LOS failure, and holds when no
//   point plans; the stand fact and the stand walk measure one plan-resolved goal, y included;
//   every plan-step kind has one binder in STEP_BINDERS, and a step's kind/arg are set by its
//   binder, never re-parsed from the id; a `safety` plan gets `doctrine.plan.planBudgetMs`, a missed warm
//   attempt retries once at `coldPlanBudgetMs`, and a `threat` plan gets
//   `threatPlanBudgetMs`; the combat ladder plans through
//   combatGoals/chooseCombatGoal with the combat actions (test: combat_ladder_matrices);
//   a non-combat mission goal plans with the shared `actions` and
//   `estimateSeconds` alone; only a `threatDown`/combat goal uses the combat
//   action set and `max(estimate, combatHeuristic)`; a goal whose first step the binder could
//   not create twice is demoted for the next plan, while an exhausted action/target (the shared
//   one retry spent) waits the bounded cooldown, is blocked for the run and lets the planner
//   choose a different action/target (the alternative stand; the same id is never re-created and
//   the goal is not demoted to `no plan`);
//   a failed or stuck step gets one retry on the shared runtime budget and the second result
//   returns to the planner (the runtime refuses an exhausted action/target until the plan
//   chooses another); a finished crossing is
//   not reversed within 10 s; the direct-steering attack paths slide along a wall (cornered →
//   straight → hold); every non-moving attack branch sends a zero wish (the
//   host holds the last input frame); the pursuit/retreat goal is clamped to its
//   last clear point (the first point is always kept); a team order exits one
//   door (the pinned `teamDoorId`, matched to its hall); the forced march step
//   is built from the same pin in the same invocation (door + the pawn's own
//   place, far side = the plan's destination; no far-side door → no step); a
//   plain walk watchdogs 10 s; the walk leg grid is
//   0.1 on a door route and 0.25 otherwise;
//   the crossing guard arms on the far-side place change; the runtime keeps a same
//   action/target instance across a safety/threat/door/pickup replan, and while a committed
//   crossing is active the runtime suppresses those four triggers before the planner (the
//   old 213/220/221/259 guards do not return); a non-protected/target change cancels the
//   step and releases the token; a door thread enters within 1.5 m
//   of the wall plane and exits 0.25 m past it with a 0.4 m centerline
//   lookahead, a 0.27 scale and no side probes/slide/avoid; a 20-tick stall
//   backs off 0.5 m and re-threads at most 3 times; the passage half-width is
//   the exact wall gap minus the 5 mm inset; a blocked start cell is de-wedged
//   to the nearest free cell before the follower resumes;
//   the walk legs are built at `WALK_GRID_CELL` (0.25 m) with point passages
//   for open door strips; the door/point approach stays at `APPROACH_GRID_CELL`
//   (0.1 m) so a 0.147 m strip has a free cell centre; the route/leg grids stay
//   0.25 m (the portal crosses the door);
//   the walk clearance, the probes, the claim TTLs and the
//   waits are read from the resolved doctrine (`D.<group>.<key>`), never as a
//   local literal (the R3c/R3d POC's `EXHAUSTED_WAIT_MS` and `ALT_STAND_PENALTY_M` are the
//   proposed `doctrine.plan.exhaustedWaitMs` and `doctrine.plan.altStandPenaltyM` until the
//   coder migration adds the keys);
//   every plan/replan/safety/deadline decision reads the injected
//   clock (`opts.now`, default `Date.now`) and the seven wall-clock sites stay
//   wall-clock (the claim deadlines, `waitForGraph`, the grid trace, `sleepRest`);
//   the attack's no-fire set is the self and the operator — a friend is kept out by
//   the enemies set/corridor, not this backstop (test: the_305_no_fire_set_is_the_self_and_the_operator);
//   a pursue that slides 6 s under 0.5 net/path aborts as no-progress
//   (test: pursuitStalled_fires_on_a_corner_slide); a door-set id resolves to its
//   leaf when the base has no body;
//   the R2 follower's ORCA/shared safety and the per-run velocity book run behind the two makeFollow sites and
//   read `doctrine.nav.*`; the R2d functional rows are the R2 baseline while the R1 rows remain the R1
//   baseline; the R1 target union/typed/one retry/327/336 and the 344/345 contract stay;
//   one brain file travels with each session/run — no process-global doctrine/policy.
import type { BotCtx } from "../../../src/shared/bots/actions.js";
import { createBotContext, estimateSeconds, goTo, groundActions, pickup, placeOfPickup } from "../../../src/shared/bots/actions.js";
import type { Action, Fact, Goal, Plan, PlanOptions, WorldState } from "../../../src/shared/bots/goap.js";
import { chooseGoal, plan } from "../../../src/shared/bots/goap.js";
import { AT, buildWorldState, STAND, type WorldSnapshot } from "../../../src/shared/bots/state.js";
import { reach, standAt, type StandGoal } from "../../../src/shared/bots/goals.js";
import { EYE_HEIGHT, INPUT_HZ, moveIntent } from "../../../src/shared/look.js";
import { MOVE_SPEED, type FloorBox } from "../../../src/shared/movements.js";
import { createFollower, doorStand, wishTo, type FollowInput, type FollowPawn, type Passage, type Pose } from "../../../src/shared/nav/follow.js";
import { buildGrid, findLocalPath, navBoxes, specForPlace, type Grid } from "../../../src/shared/nav/grid.js";
import { createNavCache } from "../../../src/shared/nav/legs.js";
import { planPath } from "../../../src/shared/nav/path.js";
import { resolveStand, type DoorView, type Stand } from "../../../src/shared/nav/stand.js";
import { planRoute, type Gate, type PortalPreference } from "../../../src/shared/nav/route.js";
import { capsuleOverlapsAabb, pickupBoxSource, type PickupPlacement } from "../../../src/shared/pickups.js";
import { placeAt, stopOf, type SceneGraph, type ScenePortal } from "../../../src/shared/scene-graph.js";
import type { BotSession } from "./connection.js";
import type { Mission } from "./missions.js";
import { createMotionPredictor } from "./predict.js";
import { createNavigator, type NavStand, type NavTarget, type Navigator, type NavState } from "./nav/service.js";
import type { Running, TickStatus, Walk, UseState, DoorThreadGeometry, DoorThreadStep, Triple } from "./nav/types.js";
import {
  APPROACH_GRID_CELL,
  WALK_GRID_CELL,
  THREAD_LOOKAHEAD,
  THREAD_SPEED_SCALE,
  THREAD_ENTER_M,
  THREAD_EXIT_M,
  THREAD_MAX_RETHREAD,
  THREAD_MIN_HALF,
  bakedRegions,
  createDoorThread,
  doorGate,
  doorThreadGeometry,
  gridFor,
  navView,
  otherPawns,
  pickupTaken,
  placeY,
  portalGap,
  pursuitStalled,
  standFree,
  triple,
  walkCell,
} from "./nav/move.js";
import type { NavFailureReason } from "./nav/failures.js";
import { createStepRuntime, type Step } from "./brain/runtime.js";
export { PROTECTED_REPLANS, createStepRuntime, isCrossingStep, type Step } from "./brain/runtime.js";
export type { Running, TickStatus, Walk, UseState, DoorThreadGeometry, DoorThreadStep } from "./nav/types.js";
export {
  APPROACH_GRID_CELL,
  WALK_GRID_CELL,
  THREAD_LOOKAHEAD,
  THREAD_SPEED_SCALE,
  THREAD_ENTER_M,
  THREAD_EXIT_M,
  THREAD_MAX_RETHREAD,
  THREAD_MIN_HALF,
  approachStalled,
  createDoorThread,
  doneClaimKey,
  doorThreadGeometry,
  gridFor,
  landingStand,
  nearestFreeCell,
  portalGap,
  pursuitStalled,
  queueGate,
  shutNearStand,
  standFree,
  walkCell,
} from "./nav/move.js";
import {
  DEFAULT_DOCTRINE,
  observeCombat,
  policyActions,
  policyFacts,
  policyGoals,
  threatWatchKey,
  type BrainDoctrine,
  type BrainPolicy,
  type HpClock,
  type PolicyObservation,
} from "./brain-json.js";
import { hasLineOfSightDag } from "../../../src/shared/hitscan.js";
import { nearestCover } from "../../../src/shared/bots/cover.js";

const STEP_MS = 1000 / INPUT_HZ;
/** A pawn this far above its place's base stands on a raised surface (a crate top). */
/** Walk speed the follower's inputs produce: `wishTo`/`moveIntent` scale 1 at the host's MOVE_SPEED. */
const PURSUE_SPEED = MOVE_SPEED;
/**
 * Extra walk-grid radius on the attack's point walks (`planPursuit`/`planToPoint`).
 * @why 281: the resolved pose sits at `pawnRadius` (`dist 0.392–0.408`), so a
 *      zero-margin grid lets the follower's chord graze the face; 6 cm keeps a
 *      clear cell off it without narrowing the 1.073 m door leaf.
 * @internal Exported for test/bot-grid-cell.test.ts.
 * @invariant The walk margin is 6 cm and the default 0 keeps every other grid
 *            (test: walk_clearance_widens_the_grid_radius).
 */
export const WALK_CLEARANCE = DEFAULT_DOCTRINE.movement.walkClearanceM;
/**
 * R3c/R3d — the bounded wait after an exhausted action/target before the planner chooses its
 * different-action response (the alternative stand).
 * @why The runtime's shared failed/stuck one retry is spent; the wait lets the crowd clear,
 *      then the planner re-plans with the exhausted action filtered out and picks a different
 *      action/target (the alternative stand), instead of demoting the goal to `no plan`
 *      (code 2). The one-retry stays per action/target across the run; the same id is never
 *      re-created (no clear/same-id re-approach).
 * @invariant The wait is bounded by this constant; the exhausted action/target is blocked for
 *            the run (test lands: the 353 coder migration).
 * Proposed coder key: `doctrine.plan.exhaustedWaitMs` (default 1500; bounds 500–5000; step 250).
 */
const EXHAUSTED_WAIT_MS = 1_500;
/**
 * R3d — the alternative stand action: a distinct action id/target for the mission STAND goal, a
 * clear stand point beside the resolved stand. The penalty makes the planner prefer the primary
 * `standAt` action; after the primary's one-retry is exhausted (the action is blocked), the
 * alternative is the only stand action. The min/scale mirror the shared `standAt` action
 * (MIN_M 0.5 m, WALK_MPS 4) which the coder's shared half can reuse.
 * @invariant The alternative is a different action id/target with its own one-retry; the primary
 *            is never re-created (test lands: the 353 coder migration).
 * Proposed coder key: `doctrine.plan.altStandPenaltyM` (default 1.0; bounds 0.25–5.0; step 0.25).
 */
const ALT_STAND_PENALTY_M = 1.0;
const ALT_STAND_MIN_M = 0.5;
const ALT_STAND_MPS = 4;

/**
 * R3d — a second stand action for the mission `STAND: key` goal: a clear stand point beside the
 * resolved stand, a distinct action id/target the planner can choose after the primary action's
 * one-retry exhausts.
 * @post The action's id is `standAlt:<key>`; eff `STAND: key`; pre `at: stand.place`; the cost is
 *       the primary's route cost plus ALT_STAND_PENALTY_M so the planner prefers the primary.
 */
function alternativeStandAction(stand: Stand): Action<BotCtx> {
  const metres = (s: WorldState, ctx: BotCtx): number => ctx.routeCost(String(s[AT]), stand.place, s);
  return {
    id: `standAlt:${stand.key}`,
    pre: { [AT]: stand.place },
    eff: { [STAND]: stand.key },
    usable: (s, ctx) => s[STAND] !== stand.key && Number.isFinite(metres(s, ctx)),
    cost: (s, ctx) => (Math.max(ALT_STAND_MIN_M, metres(s, ctx)) + ALT_STAND_PENALTY_M) / ALT_STAND_MPS,
  };
}

/**
 * R3d — the alternative stand point: the nearest clear point in the same place, 0.4–1.0 m from
 * the resolved stand (a different stand/approach within the stand's walk-snap tolerance).
 * @post Undefined when no ring point is clear and in the stand's place.
 */
function alternativeStandPoint(
  session: BotSession,
  graph: SceneGraph,
  stand: Stand,
  clearance: number,
): { x: number; y: number; z: number; yaw: number } | undefined {
  const radii = [0.4, 0.6, 0.8, 1.0];
  const steps = 16;
  for (const radius of radii) {
    for (let i = 0; i < steps; i += 1) {
      const angle = (2 * Math.PI * i) / steps;
      const x = stand.x + Math.cos(angle) * radius;
      const z = stand.z + Math.sin(angle) * radius;
      if (placeAt(graph, x, stand.y, z)?.id !== stand.place) continue;
      if (!standFree(session, x, z, stand.y, clearance)) continue;
      return { x, y: stand.y, z, yaw: stand.yaw };
    }
  }
  return undefined;
}
const NO_GRAPH = "no scene graph (token lacks scene-graph scope?)";
// The executor timers, pursuit cadence, engagement band, retreat thresholds,
// stand/door/arrival tolerances, team spacing, the walk clearance, the queue
// hold/arrival, the probes, the claim TTLs, the waits and the plan budgets are
// doctrine (brain-json.ts DEFAULT_DOCTRINE; tasks 235/288). P0's defaults are
// exactly the constants this block used to hold; every reader below goes through
// `D.<group>.<key>`, and `WALK_CLEARANCE` is only the default's alias for the
// grid test. `DOOR_REACH 1.5` was already dead in the base tree (no reader) and
// is kept as `movement.doorReachM` unread — a finding.

/**
 * Mission tuning: timeout, local prediction, log sinks, planner expansion caps,
 * and the per-plan budget.
 */
export type BrainOptions = {
  /**
   * The clock for every plan/replan/safety/deadline decision. Default Date.now.
   * @why 291: the GA must replay the same decisions under one clock; a caller that
   *      omits it gets the wall clock (the default path is byte-equivalent).
   */
  now?: () => number;
  timeoutMs?: number;
  /** Integrate inputs locally. Default on. The browser client stays as it is. */
  predictOwned?: boolean;
  log?: (line: string) => void;
  error?: (line: string) => void;
  onTick?: () => void;
  /** Passed to `plan`. A huge expand budget still stops at `timeoutMs`. */
  maxExpand?: number;
  maxEvaluations?: number;
  /** Per-plan budget in ms. Default 250; the mission deadline still wins. */
  planMs?: number;
  /** 199: the declared hostile player ids (SquadView v1). Absent = NPCs only. */
  enemies?: ReadonlySet<number>;
  /**
   * The host goal claim. Default (`"goal"`/undefined) waits for the key;
   * `"advisory"` acquires without waiting (a team-issued order); `false` skips
   * the claim entirely (the hunt's free-for-all).
   */
  claim?: boolean | "goal" | "advisory";
  /** The human operator's pawn: excluded from team leader/rank (217). */
  operatorId?: number;
  /** The resolved doctrine; absent = DEFAULT_DOCTRINE (the base-tree constants). */
  doctrine?: BrainDoctrine;
  /** The policy tier; absent is a contract error at the first plan (P1). */
  policy?: BrainPolicy;
};

/** One plan-step kind to its binder. `arg` is everything after the first `:`. */
type StepBinder = (id: string, arg: string, pose: Pose) => Running | undefined;




/**
 * The patrol leg policy (201), pure so the matrix can drive it.
 * - 0 → advance;
 * - 2 with a `no plan:` line → retry the leg once, then skip it (or stop after 2
 *   consecutive skips);
 * - any other 2 (refused/lost/no-ammo/died) or 3 → propagate.
 */
export type PatrolLegOutcome = { action: "advance" | "retry" | "skip" | "stop" | "propagate"; consecutiveSkips: number };

/**
 * The patrol leg outcome for one leg.
 * @post The retry/skip/stop/propagate rule above; the leg index survives a dead leg.
 */
export function patrolLegOutcome(
  code: number,
  noPlan: string | null,
  consecutiveSkips: number,
  retried: boolean,
): PatrolLegOutcome {
  if (code === 0) return { action: "advance", consecutiveSkips: 0 };
  if (code === 2 && noPlan !== null) {
    if (!retried) return { action: "retry", consecutiveSkips };
    const skips = consecutiveSkips + 1;
    return skips >= 2 ? { action: "stop", consecutiveSkips: skips } : { action: "skip", consecutiveSkips: skips };
  }
  return { action: "propagate", consecutiveSkips };
}

/**
 * Run one goal, or loop a patrol until the timeout. Exit 0 met, 2 no plan, 3 timeout.
 */
export async function runMission(session: BotSession, mission: Mission, opts: BrainOptions = {}): Promise<number> {
  const clock = opts.now ?? Date.now;
  if (mission.kind === "goal") return runBrain(session, mission.goal, opts);
  if (mission.kind === "stand") return runBrain(session, standAt(mission.target), opts);
  if (mission.kind === "attack") return runAttack(session, mission.target, opts);
  const timeoutMs = opts.timeoutMs ?? 300_000;
  const deadline = clock() + timeoutMs;
  let index = 0;
  let consecutiveSkips = 0;
  while (clock() < deadline) {
    const place = mission.places[index]!;
    // One leg = one `reach(place)`; the ladder inside runBrain pre-empts for
    // combat and the leg resumes because its `at` fact is still unmet (201).
    let noPlan: string | null = null;
    const legLog = (line: string): void => {
      opts.log?.(line);
      const m = /no plan: ([a-z-]+)/.exec(line);
      if (m) noPlan = m[1]!;
    };
    let code = await runBrain(session, reach(place), { ...opts, timeoutMs: deadline - clock(), log: legLog });
    let retried = false;
    let outcome = patrolLegOutcome(code, noPlan, consecutiveSkips, retried);
    if (outcome.action === "retry") {
      retried = true;
      let retryNoPlan: string | null = null;
      code = await runBrain(session, reach(place), {
        ...opts,
        timeoutMs: deadline - clock(),
        log: (line) => {
          opts.log?.(line);
          const m = /no plan: ([a-z-]+)/.exec(line);
          if (m) retryNoPlan = m[1]!;
        },
      });
      outcome = patrolLegOutcome(code, retryNoPlan, consecutiveSkips, retried);
    }
    if (outcome.action === "propagate") return code;
    if (outcome.action === "stop") {
      opts.log?.(`patrol: stop after ${outcome.consecutiveSkips} dead legs`);
      return 2;
    }
    if (outcome.action === "skip") {
      opts.log?.(`patrol: skip leg=${place} reason=${noPlan ?? "unknown"}`);
      consecutiveSkips = outcome.consecutiveSkips;
      index = (index + 1) % mission.places.length;
      continue;
    }
    consecutiveSkips = 0;
    index = (index + 1) % mission.places.length;
  }
  return 3;
}

/**
 * Wait until this pawn owns `key` in the host claim table.
 * @post True when owned (and renews every 10 s while owned); false at the deadline.
 */
export async function claimGoal(
  session: BotSession,
  key: string,
  deadline: number,
  log: (line: string) => void,
): Promise<boolean> {
  session.claims.acquire(key, 30_000);
  let waited = false;
  for (;;) {
    const row = session.world.claims().get(key);
    const self = session.world.self();
    if (row && self && row.owner === self.id) {
      const renew = setInterval(() => session.claims.acquire(key, 30_000), 10_000);
      (renew as { unref?: () => void }).unref?.();
      (session as { __claimRenew?: ReturnType<typeof setInterval> }).__claimRenew = renew;
      return true;
    }
    if (!row) session.claims.acquire(key, 30_000);
    else if (!waited) {
      waited = true;
      log(`claim wait ${key} owner=${row.owner}`);
    }
    if (Date.now() >= deadline) return false;
    await delay(100);
  }
}

/**
 * The vocabulary input: the live values a fact, a goal priority or an action cost
 * reads, from the brain file's policy tier (P1).
 */
export type VocabularyInput = {
  clock: HpClock;
  now: number;
  target?: number;
  enemies?: ReadonlySet<number>;
  ctx?: BotCtx;
  policy?: BrainPolicy;
  onNote?: (line: string) => void;
};

/** The policy is the vocabulary (P1): a brain file without one is a load-time
 * contract violation by the time a plan runs, so name it here rather than
 * silently planning with no combat actions. */
function requirePolicy(input: VocabularyInput): BrainPolicy {
  if (!input.policy) throw new Error("brain policy missing: the combat vocabulary is JSON (P1)");
  return input.policy;
}

/** The observation for one plan build. */
function observe(input: VocabularyInput, session: BotSession, policy: BrainPolicy): PolicyObservation {
  void policy;
  return observeCombat(session, input.clock, input.now, {
    missionTarget: input.target,
    enemies: input.enemies,
    ...(input.ctx ? { ctx: input.ctx } : {}),
  });
}

/**
 * The combat facts for one state build from the policy's `facts`; the state's
 * mission flags are stamped before the facts evaluate.
 * @post The policy path sets `missionAssault`/`missionPriority`/`missionDead`
 *       from the caller's goal before any fact reads them.
 */
export function combatFactsFor(session: BotSession, input: VocabularyInput, mission?: Goal): Record<string, Fact> {
  const policy = requirePolicy(input);
  const obs = observe(input, session, policy);
  if (mission) {
    obs.vars.missionAssault = mission.want.threatDown === true;
    obs.vars.missionPriority = mission.priority({} as WorldState);
    obs.vars.missionDead = input.target !== undefined && session.world.healthOf?.(input.target)?.dead === true;
    obs.vars.missionId = mission.id;
  }
  return policyFacts(policy, obs);
}

/**
 * The grounded action set for one plan from the policy's action templates.
 */
export function combatActionsFor(session: BotSession, input: VocabularyInput): Action<BotCtx>[] {
  const ctx = input.ctx;
  if (!ctx) return [];
  const policy = requirePolicy(input);
  const obs = observe(input, session, policy);
  return policyActions(policy, obs, ctx, { target: input.target, onNote: input.onNote });
}

/**
 * The goal ladder for one plan from the policy's goals; the mission row is
 * substituted by `policyGoals`.
 */
export function combatGoalsFor(session: BotSession, state: WorldState, mission: Goal | undefined, input: VocabularyInput): Goal[] {
  const policy = requirePolicy(input);
  const obs = observe(input, session, policy);
  if (mission) {
    obs.vars.missionAssault = mission.want.threatDown === true;
    obs.vars.missionPriority = mission.priority(state);
    obs.vars.missionDead = input.target !== undefined && session.world.healthOf?.(input.target)?.dead === true;
    obs.vars.missionId = mission.id;
  }
  return policyGoals(policy, state, mission, obs);
}

/**
 * Highest-priority goal that plans, with a per-goal heuristic (moved from
 * the P1 policy seam, so the old hard-coded vocabulary module could be deleted).
 * @post Same ranking and tie rule as `chooseGoal` (priority, then array order);
 *       `actionsFor` narrows the action set per goal (an assault order plans
 *       with the combat set alone).
 */
export function chooseCombatGoal(
  state: WorldState,
  goals: readonly Goal[],
  actions: readonly Action<BotCtx>[],
  ctx: BotCtx,
  optsFor: (goal: Goal) => PlanOptions,
  actionsFor?: (goal: Goal) => readonly Action<BotCtx>[],
): Plan | undefined {
  const ranked = goals
    .map((g, i) => ({ g, i, p: g.priority(state) }))
    .filter((r) => r.p > 0 && !satisfies(state, r.g.want))
    .sort((a, b) => b.p - a.p || a.i - b.i);
  for (const r of ranked) {
    const opts = optsFor(r.g);
    if (opts.deadlineMs !== undefined && opts.now && opts.now() >= opts.deadlineMs) return undefined;
    const found = plan(state, r.g, (actionsFor ? actionsFor(r.g) : actions) as readonly Action<BotCtx>[], ctx, opts);
    if (found) return found;
  }
  return undefined;
}

/**
 * A floor heuristic for a goal, in seconds: the cheapest action whose effect
 * satisfies the goal (the P1 policy seam moved it here).
 * @post 0 for goals with no satisfying action; the cheapest such cost otherwise.
 */
export function combatHeuristic(
  goal: Goal,
  actions: readonly Action<BotCtx>[],
  ctx: BotCtx,
): (s: WorldState) => number {
  const relevant = actions.filter((act) => satisfies(act.eff, goal.want));
  if (relevant.length === 0) return () => 0;
  return (s) => {
    let best = Infinity;
    for (const act of relevant) {
      const cost = typeof act.cost === "number" ? act.cost : act.cost(s, ctx);
      if (cost > 0 && cost < best && Number.isFinite(cost)) best = cost;
    }
    return Number.isFinite(best) ? best : 0;
  };
}

/**
 * The per-goal action set: a `threatDown` goal plans with the combat set alone;
 * the mission goal uses its own grounding; any other goal uses the ladder union.
 * @internal Exported for test/bot-plan-seams.test.ts.
 * @post A combat goal gets `combat`; the mission goal gets `missionActions`; any
 *       other goal gets `actions` (the defaults keep the pure-test call small).
 * @why A mission goal must not inherit the ladder union's extra places (the e1
 *      exit) or leave the shared route through a combat action (254).
 */
export function actionsForGoal(
  goal: Goal,
  actions: readonly Action<BotCtx>[],
  combat: readonly Action<BotCtx>[],
  missionActions: readonly Action<BotCtx>[] = actions,
  missionId: string = goal.id,
): readonly Action<BotCtx>[] {
  if (goal.want.threatDown === true) return combat;
  return goal.id === missionId ? missionActions : actions;
}

/**
 * The per-goal plan heuristic: a `threatDown` goal keeps the combat floor; any
 * other goal uses the shared estimate alone.
 * @internal Exported for test/bot-plan-seams.test.ts.
 * @post A non-combat goal gets `estimate` unchanged; a combat goal gets
 *       `max(estimate, combatHeuristic(goal, combat, ctx))`.
 * @why The ladder applied the max and the combined action set to every goal; for
 *      a mission goal that pair is inadmissible and returned the 6-step e1 route
 *      instead of the shared 5-step (254).
 */
export function heuristicFor(
  goal: Goal,
  estimate: (s: WorldState) => number,
  combat: readonly Action<BotCtx>[],
  ctx: BotCtx,
): (s: WorldState) => number {
  if (goal.want.threatDown !== true) return estimate;
  const floor = combatHeuristic(goal, combat, ctx);
  return (s) => Math.max(estimate(s), floor(s));
}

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

/**
 * The first yaw offset that is clear ahead, or 0 (cornered).
 * @internal Exported for test/bot-brain-team.test.ts.
 * @post A clear yaw is returned unchanged; a cornered pawn keeps the input yaw
 *       (it may still contact).
 * @why 247: the slide is a sub-guard, not the outside-combat fix; a cornered
 *      pawn still walks straight and may still contact.
 * @invariant The slide is a sub-guard: a clear yaw is returned unchanged and a
 *            cornered pawn still walks straight (test: slideYaw_keeps_a_cornered_yaw).
 */
export function slideYaw(
  session: BotSession,
  at: { x: number; y: number; z: number },
  yaw: number,
  dist: number,
  offsets: readonly number[],
): number {
  if (!wallAhead(session, at, yaw, dist)) return yaw;
  for (const side of offsets) {
    if (!wallAhead(session, at, yaw + side, dist)) return yaw + side;
  }
  return yaw;
}

/** The last finished door step, for the crossing guard. */
export type DoorDone = { id: string; at: number; place: string };

/**
 * A finished door crossing is not immediately re-planned in reverse: the next
 * plan's first step is the same door within 10 s.
 * @internal Exported for test/bot-brain-team.test.ts.
 * @post Only the first step is considered; false outside the 10 s window.
 * @invariant A finished crossing is not reversed within 10 s
 *            (test: crossingGuard_suppresses_the_reverse_step_within_10s).
 */
export function crossingGuard(firstStep: string | undefined, lastDoorDone: DoorDone | undefined, now: number): boolean {
  if (firstStep === undefined || lastDoorDone === undefined) return false;
  if (now - lastDoorDone.at >= 10_000) return false;
  return firstStep.startsWith(`goToDoor:${lastDoorDone.id}:`);
}


/**
 * The crossing guard's arming input: the pending door once the following `goTo`
 * has changed the pawn's place (the far side), not on the near-stand done.
 * @internal Exported for test/bot-brain-team.test.ts.
 * @post Returns `pendingDoor` only when `here` differs from its place; undefined
 *       otherwise (the 10 s window lives in `crossingGuard`).
 * @invariant The crossing guard arms on the far-side place change, not the
 *            near-stand door-step done
 *            (test: crossingArm_returns_the_pending_door_only_on_a_place_change).
 */
export function crossingArm(pendingDoor: DoorDone | undefined, here: string | undefined): DoorDone | undefined {
  if (pendingDoor === undefined) return undefined;
  return (here ?? "-") !== pendingDoor.place ? pendingDoor : undefined;
}

/**
 * Place ids disagree on the building's `-0` suffix (`…cbake-0.floor-1.hall` in
 * the graph, `…cbake.floor-1.hall` from `placeAt`) — compare them canonically.
 * @internal Exported for test/bot-brain-pin.test.ts.
 * @post The first `-0` immediately before a dot is dropped; everything else is
 *       unchanged.
 * @why 323: the exact compare skipped every main door and the nearest fallback
 *      pinned the interior room door.
 */
export function canonPlace(place: string): string {
  return place.replace(/-0(?=\.)/, "");
}

/**
 * 325: the one door a team order exits by — a door whose sides are `from` and
 * `to`, nearest the team centroid. The forced march step is built from these
 * exact values, so the pin and the step cannot disagree.
 * @internal Exported for test/bot-brain-pin.test.ts.
 * @post The nearest unlocked door connecting the two places (compared
 *       canonically), `far` carrying the portal's own place id; undefined when
 *       no door joins them. Ties break on the door id (deterministic per seat).
 * @invariant The team door's far side is the place the plan crosses to
 *            (test: teamdoor_pin_picks_the_exit_over_the_nearest_room_door).
 * @why 324: with several leaves off the hall, "nearest door" pinned an interior
 *      room door at the staging invocation while the arm logged the exit; the
 *      forced step crossed the room door and the walk aimed at the outside
 *      point through the wall.
 */
export function teamDoorPin(
  portals: readonly ScenePortal[],
  from: string,
  to: string,
  cx: number,
  cz: number,
): { door: string; far: string; d: number } | undefined {
  const here = canonPlace(from);
  const target = canonPlace(to);
  let best: { door: string; far: string; d: number } | undefined;
  for (const portal of portals) {
    if (portal.kind !== "door" || portal.locked === true) continue;
    const a = canonPlace(portal.a);
    const b = canonPlace(portal.b);
    if (!((a === here && b === target) || (b === here && a === target))) continue;
    const door = portal.door ?? portal.id;
    const d = Math.hypot((portal.at.a[0] + portal.at.b[0]) / 2 - cx, (portal.at.a[2] + portal.at.b[2]) / 2 - cz);
    if (best === undefined || d < best.d || (d === best.d && door < best.door)) {
      best = { door, far: a === here ? portal.b : portal.a, d };
    }
  }
  return best;
}

/**
 * 325: the forced march step for a pin, or undefined when forcing would cross a
 * door whose far side is not the plan's destination. The side is the pawn's own
 * place — the same string `chooseStand` matches at the stand.
 * @internal Exported for test/bot-brain-pin.test.ts.
 * @post `goToDoor:<pin.door>:<hall>` only when the first step walks to the
 *       pin's far place and the pawn is not already outside; undefined
 *       otherwise (the plan is left to planPath).
 * @invariant Do not force a door whose far side is not the destination
 *            (test: teamdoor_step_is_skipped_without_an_exit_door).
 */
export function teamDoorStep(
  first: string,
  hall: string | undefined,
  pin: { door: string; far: string } | undefined,
): string | undefined {
  if (pin === undefined || hall === undefined || hall === "outside") return undefined;
  if (first !== `goTo:${pin.far}`) return undefined;
  return `goToDoor:${pin.door}:${hall}`;
}

/**
 * The centroid of the session's own team (the operator excluded) — the seats
 * read the same pawns, so each computes the same point and the same exit door.
 * @post Undefined without a self; with no roster team, the self alone.
 */
function teamCentroid(session: BotSession, operatorId?: number): { x: number; z: number } | undefined {
  const self = session.world.self();
  if (!self) return undefined;
  const team = session.world.teamOf?.(self.id);
  const ids = team === undefined
    ? [self.id]
    : [...session.world.playerIds()].filter((id) => session.world.teamOf?.(id) === team && id !== operatorId).sort((a, b) => a - b);
  const mates = [self, ...session.world.others()].filter((pawn) => ids.includes(pawn.id));
  if (mates.length === 0) return undefined;
  return {
    x: mates.reduce((sum, pawn) => sum + pawn.x, 0) / mates.length,
    z: mates.reduce((sum, pawn) => sum + pawn.z, 0) / mates.length,
  };
}




function playerOnSegment(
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

function shutDoorBoxes(session: BotSession): Array<{ minX: number; maxX: number; minY: number; maxY: number; minZ: number; maxZ: number }> {
  const boxes = [];
  for (const door of session.world.doors()) {
    if (door.open) continue;
    const body = session.world.doorBody(door.id);
    if (!body) continue;
    const [x, , z] = body.position;
    const [sx, sy, sz] = body.size;
    boxes.push({ minX: x - sx / 2, maxX: x + sx / 2, minY: 0, maxY: sy, minZ: z - sz / 2, maxZ: z + sz / 2 });
  }
  return boxes;
}


/**
 * Intercept point for a target moving at `velocity`, from `pose` at `speed`.
 * @post The point is ahead of the target along its velocity; the path stays 2D.
 * @why The velocity is a two-pose difference, so a snapshot jump can read as
 *      30 m/s; cap it at the walker's speed or the intercept leaves the graph.
 */
function interceptPoint(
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
 * @post The first point is always kept; when even it is blocked the original list
 *       comes back and `clear=0` is logged (the de-wedge case is `beginDoor`'s).
 * @internal Exported for test/bot-brain-team.test.ts.
 * @invariant The clamp keeps the first point and trims only the end
 *            (test: clampClearEnd_trims_the_end_at_a_wall).
 * @invariant A blocked first point returns the original list
 *            (test: clampClearEnd_keeps_the_original_when_the_first_point_is_blocked).
 */
export function clampClearEnd(
  session: BotSession,
  points: readonly Triple[],
  trace: ((line: string) => void) | undefined,
  clearance: number,
): Triple[] {
  if (points.length <= 1) return [...points];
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
    return [...points];
  }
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
function planPursuit(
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
  });
  if (!plan.ok) return undefined;
  const points = clampClearEnd(session, plan.points.map(triple), trace, clearance);
  return { points, grid: gridFor(session, graph, points, new Set(), placeY(graph, pose), trace, APPROACH_GRID_CELL, clearance), intercept };
}

/**
 * Plan a walk to one point and return its points/grid for `createFollower`.
 * @why Task 177: the retreat picks one escape/cover point and walks it once;
 *      this is `planPursuit`'s `planPath` → `createFollower` shape without the
 *      interception prediction.
 */
function planToPoint(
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
  });
  if (!plan.ok) return undefined;
  const points = clampClearEnd(session, plan.points.map(triple), trace, clearance);
  return { points, grid: gridFor(session, graph, points, new Set(), placeY(graph, pose), trace, APPROACH_GRID_CELL, clearance) };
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
  const STANDOFF_LOG_MS = 500;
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
    interface RetreatPlan { follower: ReturnType<typeof createFollower>; point: { x: number; z: number }; kind: "cover" | "away" }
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
          follower: createFollower(planned.points, planned.grid, { radius: session.world.pawnRadius }),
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
      session.input.sendInput(step.input);
      if (step.status !== "running") {
        if (step.status === "arrived" && plan!.kind === "cover") {
          // The cover test picked the point; verify the attacker's sight line
          // from where the bot actually stopped.
          const eye = { x: nowSelf.x, y: nowSelf.y + EYE_HEIGHT, z: nowSelf.z };
          const broken = !hasLineOfSightDag(dag, { x: attacker.x, y: attacker.y + EYE_HEIGHT, z: attacker.z }, eye);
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
      await delay(50);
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
  let tick = 0;
  // 312: the cover-fire cycle — HOLD behind the nearest cover, PEEK out, BURST,
  // return. The knobs are policy params (the brain JSON), no new doctrine key.
  const coverFire = (opts.policy?.params.coverFire ?? 0) > 0;
  const burstMs = opts.policy?.params.burstMs ?? 700;
  const peekOutM = opts.policy?.params.peekOutM ?? 1.2;
  const coverHoldMs = opts.policy?.params.coverHoldMs ?? 1500;
  let coverPhase: "hold" | "peek" | "burst" = "hold";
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
  let pursuit: { follower: ReturnType<typeof createFollower>; target: { x: number; z: number }; at: number } | undefined;
  let fallbackLogged = false;
  // 307: the path/net window — 6 s, >3 m walked, <1.5 m net means a corner slide.
  // 310: the samples keep their (x, z, at) shape, and the prune horizon is LONGER
  // than the check window (7 s vs 6 s): the audit found the old prune (>6 s) removed
  // the boundary sample a tick before the check (>=6 s) could use it — 0 fires.
  const progressSamples: Array<{ x: number; z: number; at: number }> = [];
  log("attack: acquire");
  while (clock() < deadline) {
    opts.onTick?.();
    const now = clock();
    const me = session.world.self();
    if (!me) return 2;
    const target = session.world.others().find((pawn) => pawn.id === targetId);
    if (!target) {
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
      log("attack: dead");
      return 0;
    }
    if (session.world.health()?.dead === true) {
      log("attack: died");
      return 2;
    }
    const health = session.world.health();
    if (health !== undefined && lastHp !== undefined && health.hp < lastHp) hurtAt = now;
    lastHp = health?.hp;
    const underFire = now - hurtAt < 1_500;
    const eye = { x: me.x, y: me.y + session.world.pawnHeight * 0.8, z: me.z };
    const targetPoint = { x: target.x, y: target.y + session.world.pawnHeight * 0.75, z: target.z };
    const dx = targetPoint.x - eye.x;
    const dz = targetPoint.z - eye.z;
    const range = Math.hypot(dx, dz);
    const los = hasLineOfSightDag(dag, eye, targetPoint);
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
        const cover = nearestCover(dag, session.world.sceneGraph(), me, target, { dynamic: shutDoorBoxes(session) });
        if (cover) coverHold = { x: cover.x, z: cover.z, broken: undefined };
      }
      const hold = coverHold;
      if (hold) {
        attackLine("cover", 0, range, los);
        if (Math.hypot(hold.x - me.x, hold.z - me.z) > D.attack.coverReachM) {
          const yaw = Math.atan2(hold.x - me.x, hold.z - me.z);
          const slide = slideYaw(session, me, yaw, D.attack.standoffProbeM, D.attack.slideOffsetsRad);
          session.input.sendInput({ ...moveIntent(slide, 1, 0), yaw: slide });
        } else {
          // 280: the hold is a non-moving phase; the host keeps the last input
          // frame, so a silent branch keeps the previous walk pressing.
          session.input.sendInput({ moveX: 0, moveZ: 0, yaw: me.yaw });
          const broken = !hasLineOfSightDag(dag, eye, targetPoint);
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
      log("attack: no_ammo");
      return 2;
    }
    if (range > D.attack.fireMaxM || !los) {
      const pose: Pose = { x: me.x, y: me.y, z: me.z, vx: 0, vz: 0, yaw: me.yaw };
      const stale = pursuit === undefined
        || now - pursuit.at >= D.pursuit.replanMs
        || Math.hypot(pursuit.target.x - target.x, pursuit.target.z - target.z) >= D.pursuit.driftM;
      if (stale) {
        const planned = planPursuit(session, pose, target, velocity, cache, D.pursuit, log, D.movement.walkClearanceM);
        if (planned) {
          // Stamp after planning so the 200 ms cadence starts when the plan exists.
          const plannedAt = clock();
          pursuit = {
            follower: createFollower(planned.points, planned.grid, { radius: session.world.pawnRadius }),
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
        tick += 1;
        const step = pursuit.follower.step(pose, otherPawns(session), tick);
        session.input.sendInput(step.input);
        if (step.status !== "running") pursuit = undefined;
      } else {
        const yaw = Math.atan2(dx, dz);
        // 247: no-plan straight steering must not walk perpendicular into a box.
        const slide = slideYaw(session, me, yaw, D.attack.straightProbeM, D.attack.slideOffsetsRad);
        if (slide !== yaw) {
          if (lastAttackPhase !== "straight-slide") log(`attack: straight slide at=${me.x.toFixed(2)},${me.z.toFixed(2)} yaw=${yaw.toFixed(2)}->${slide.toFixed(2)}`);
          session.input.sendInput({ ...moveIntent(slide, 1, 0), yaw: slide });
        } else if (wallAhead(session, me, yaw, D.attack.straightProbeM)) {
          // 280: cornered — every slide is blocked, so holding beats pressing
          // the face. Re-plans continue each tick until a route appears.
          if (now >= nextStraightHoldLog) {
            nextStraightHoldLog = now + 500;
            log(`attack: straight hold at=${me.x.toFixed(2)},${me.z.toFixed(2)}`);
          }
          session.input.sendInput({ moveX: 0, moveZ: 0, yaw });
        } else {
          session.input.sendInput({ ...moveIntent(yaw, 1, 0), yaw });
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
        return 2;
      }
    } else {
      const aimYaw = Math.atan2(dx, dz);
      const pitch = Math.atan2(targetPoint.y - eye.y, range);
      attackLine("face", pursuit ? 1 : 0, range, los);
      // The body turns before the shot: the fire frame's yaw is authoritative, so
      // the shot leaves a sideways pawn unless the yaw settles first.
      if (Math.abs(angleDiff(me.yaw, aimYaw)) > D.attack.faceRad) {
        if (!facing) {
          facing = true;
          log(`attack: face yaw=${aimYaw.toFixed(2)} pose=${me.yaw.toFixed(2)}`);
        }
        session.input.sendInput({ moveX: 0, moveZ: 0, yaw: aimYaw });
        await delay(D.attack.faceSettleMs);
        continue;
      }
      if (range < D.attack.fireMinM) {
        attackLine("standoff", 1, range, los);
        // 280: the back-off is a movement wish; a wall behind the pawn used to
        // keep pressing. Probe it, slide along the wall, or hold when cornered.
        const back = aimYaw + Math.PI;
        const blocked = wallAhead(session, me, back, D.attack.standoffProbeM);
        let side = 0;
        if (blocked) {
          for (const cand of D.attack.slideOffsetsRad) {
            if (!wallAhead(session, me, back + cand, D.attack.standoffProbeM)) {
              side = cand;
              break;
            }
          }
        }
        if (!blocked) {
          session.input.sendInput({ ...moveIntent(aimYaw, -1, 0), yaw: aimYaw });
        } else if (side !== 0) {
          session.input.sendInput({ ...moveIntent(back + side, 1, 0), yaw: aimYaw });
        } else {
          session.input.sendInput({ moveX: 0, moveZ: 0, yaw: aimYaw });
        }
        if (now >= nextStandoffLog) {
          nextStandoffLog = now + STANDOFF_LOG_MS;
          log(`attack: standoff range=${range.toFixed(1)}`);
          if (blocked) log(`attack: standoff wall at=${me.x.toFixed(2)},${me.z.toFixed(2)} yaw=${back.toFixed(2)}${side !== 0 ? ` slide=${(back + side).toFixed(2)}` : " hold"}`);
        }
      } else {
        // 312: cover fire — walk to cover, hold, peek toward the target, burst.
        // Only while under fire: an unhit seat keeps firing from position.
        if (coverFire && !underFire && coverPhase !== "burst") {
          coverPhase = "burst";
          burstAt = now;
          burstShots = 0;
        }
        if (coverFire && underFire && coverPhase !== "burst") {
          // Pick once per cycle; the 5 s refresh reset the hold timer before it
          // could ever elapse (312-cover: 296 holds, 0 peeks). The cover is only
          // re-picked after a burst (coverPoint cleared below) or a lost target.
          if (coverPoint === undefined) {
            const point = nearestCover(dag, session.world.sceneGraph(), me, target, { dynamic: shutDoorBoxes(session) });
            if (point) {
              coverPoint = { x: point.x, y: point.y, z: point.z };
              coverAt = now;
              coverPhase = "hold";
              peekPoint = undefined;
            }
          }
          if (coverPoint !== undefined) {
            if (coverPhase === "hold") {
              const dCover = Math.hypot(me.x - coverPoint.x, me.z - coverPoint.z);
              // The cover point is behind a wall; 1.2 m is the closest the capsule
              // reliably gets (0.7 m made the approach never finish).
              if (dCover > 1.2) {
                const yawC = Math.atan2(coverPoint.x - me.x, coverPoint.z - me.z);
                session.input.sendInput({ ...moveIntent(yawC, 1, 0), yaw: yawC });
                if (now >= nextCoverLog) {
                  nextCoverLog = now + 500;
                  log(`attack: cover hold at=${coverPoint.x.toFixed(2)},${coverPoint.z.toFixed(2)} d=${dCover.toFixed(1)}`);
                }
                await delay(50);
                continue;
              }
              if (now - coverAt < coverHoldMs) {
                session.input.sendInput({ moveX: 0, moveZ: 0, yaw: aimYaw });
                if (now >= nextCoverLog) {
                  nextCoverLog = now + 500;
                  log(`attack: cover hold at=${coverPoint.x.toFixed(2)},${coverPoint.z.toFixed(2)} d=0.0`);
                }
                await delay(50);
                continue;
              }
              const pdx = target.x - coverPoint.x;
              const pdz = target.z - coverPoint.z;
              const plen = Math.hypot(pdx, pdz) || 1;
              peekPoint = { x: coverPoint.x + (pdx / plen) * peekOutM, z: coverPoint.z + (pdz / plen) * peekOutM };
              coverPhase = "peek";
              log(`attack: peek at=${peekPoint.x.toFixed(2)},${peekPoint.z.toFixed(2)} from=${coverPoint.x.toFixed(2)},${coverPoint.z.toFixed(2)}`);
            }
            if (coverPhase === "peek") {
              const p = peekPoint ?? { x: coverPoint.x, z: coverPoint.z };
              const dPeek = Math.hypot(me.x - p.x, me.z - p.z);
              const losPeek = hasLineOfSightDag(dag, { x: me.x, y: eye.y, z: me.z }, targetPoint);
              if (dPeek > 0.5 && !losPeek) {
                const yawP = Math.atan2(p.x - me.x, p.z - me.z);
                session.input.sendInput({ ...moveIntent(yawP, 1, 0), yaw: yawP });
                await delay(50);
                continue;
              }
              coverPhase = "burst";
              burstAt = now;
              burstShots = 0;
              log(`attack: burst range=${range.toFixed(1)} los=${losPeek ? 1 : 0}`);
            }
          }
        }
        if (coverFire && coverPhase === "burst" && now - burstAt > burstMs) {
          if (underFire) {
            // Stay on the same cover point — re-picking per cycle added travel.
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
        // 280: a fire frame carries no movement, and the host keeps applying the
        // last input, so the previous pursue/standoff wish would keep walking the
        // pawn into the wall while it fires. Zero it for the whole fire band.
        session.input.sendInput({ moveX: 0, moveZ: 0, yaw: aimYaw });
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
            nextFire = now + 250;
            burstShots += 1;
            session.input.fire(aimYaw, pitch);
            log(`attack: fire range=${range.toFixed(1)} los=${los ? "yes" : "no"} yaw=${aimYaw.toFixed(2)}`);
          }
        }
      }
    }
    await delay(50);
  }
  attackLine("timeout", 0, 0, false);
  log("attack: timeout");
  return 3;
}

/**
 * Claim the goal id when the host supports claims, run the executor, and release
 * the claim on every exit.
 * @post 0 met, 2 no plan/target, 3 timeout or lost claim.
 */
export async function runBrain(session: BotSession, goal: Goal, opts: BrainOptions = {}): Promise<number> {
  // 226: team goto-at gives every seat the same goal id; a shared advisory claim
  // made the seats contend the same key and replan constantly. Scope it per seat.
  const selfKey = session.world.self()?.id ?? 0;
  const key = `${goal.id}:${selfKey}`;
  const supported = opts.claim !== false && session.world.claimsSupported?.() === true;
  if (supported && session.world.self() !== undefined) {
    if (opts.claim === "advisory") {
      // A team-issued order: acquire and go. The first owner keeps the key, the
      // rest act anyway; the host ignores a non-owner's release (claims.ts).
      const self = session.world.self();
      session.claims.acquire(key, 30_000);
      try {
        return await runBrainInner(session, goal, opts);
      } finally {
        clearInterval((session as { __claimRenew?: ReturnType<typeof setInterval> }).__claimRenew);
        if (self && session.world.claims().get(key)?.owner === self.id) session.claims.release?.(key);
      }
    }
    const claimed = await claimGoal(session, key, Date.now() + (opts.timeoutMs ?? 300_000), opts.log ?? (() => {}));
    if (!claimed) return 3;
    try {
      return await runBrainInner(session, goal, opts);
    } finally {
      clearInterval((session as { __claimRenew?: ReturnType<typeof setInterval> }).__claimRenew);
      session.claims.release?.(key);
    }
  }
  return runBrainInner(session, goal, opts);
}

async function runBrainInner(session: BotSession, goal: Goal, opts: BrainOptions = {}): Promise<number> {
  const clock = opts.now ?? Date.now;
  const log = opts.log ?? (() => {});
  const error = opts.error ?? (() => {});
  const deadline = clock() + (opts.timeoutMs ?? 300_000);
  const startedAt = clock();
  const secs = () => ((clock() - startedAt) / 1000).toFixed(2);
  const D = opts.doctrine ?? DEFAULT_DOCTRINE;
  if (!(await waitForGraph(session, deadline, error, D.movement.graphWaitMs))) return 2;

  let stand: Stand | undefined;
  const standTarget = (goal as Partial<StandGoal>).stand;
  // 230: `stand:x,y,z` carries no facing; the resolved yaw (0) is a default, not
  // a contract. Requiring it made the STAND fact wait for the pawn to face 0
  // while the follow/avoid steering kept turning it (goap-tasks-21: 5 of 6
  // near-goal samples at d<=0.35 failed only on dyaw, yaw 1.0-2.3 rad; the
  // 14-43 s churn). A door stand and an explicit `stand:...,yaw` keep the check.
  const standYawSet = standTarget === undefined
    ? true
    : standTarget.kind === "door" || standTarget.yaw !== undefined;
  if (standTarget) {
    const graph = session.world.sceneGraph();
    const views: DoorView[] = [];
    for (const state of session.world.doors()) {
      const body = session.world.doorBody(state.id);
      if (body) views.push({ ...body, open: state.open, locked: state.locked });
    }
    const self = session.world.self();
    stand = graph ? resolveStand(standTarget, graph, views, self ? { from: { x: self.x, y: self.y, z: self.z } } : {}) : undefined;
    if (!stand) {
      error("stand: no target");
      return 2;
    }
  }

  /**
   * @why `planPath` may snap the goal up to 1 m to a free cell with that floor's
   *      y; the STAND fact and `beginStand` must measure the plan's point, or the
   *      action finishes where the fact can never latch (the 151 climb loop).
   *      Reset by each `beginStand`, which re-plans from the current pose.
   */
  let resolvedStand: NavStand | undefined;

  const predictor = createMotionPredictor(opts.predictOwned !== false, D.predict);
  const cache = createNavCache();
  const collected = new Set<string>();
  let sticky: string | undefined;
  let actions: ReturnType<typeof groundActions> = [];
  /** 254: the mission's own grounding; the union `actions` also carries the ladder's places. */
  let missionActions: ReturnType<typeof groundActions> = [];
  let ctx: BotCtx | undefined;
  let placements: ReturnType<BotSession["world"]["pickupPlacements"]> = [];
  let grounded = "";
  /** 284/285: the one door a team order exits by; chosen once from the team centroid. */
  let teamDoorId: string | undefined;
  /** 325: the pinned door's far-side place (the plan's destination). */
  let teamDoorFar: string | undefined;
  /** 325: log the "no exit door" skip once, not on every replan. */
  let teamStepSkipped = false;
  let plan: Plan | undefined;
  let exec: Step | undefined;
  /** R3: the last plan was just chosen by a replan; resolve the plan step through the runtime once. */
  let replanned = false;
  /** Stops the `returnFire` executor's background `runAttack` on a replan. */
  let stopAttack: (() => void) | undefined;
  let pending = "";
  let watchDoors = "";
  let watchPickups = "";
  let watchThreat = "";
  let threatReplanAt = 0;
  let planAt = 0;
  let tick = 0;
  let stuckCount = 0;
  /** R3c/R3d: the bounded wait after an exhausted action/target (0 = none). */
  let waitUntil = 0;
  /** R3d: the action/target ids whose one-retry is exhausted for the run (the planner filters them). */
  const blockedActions = new Set<string>();
  /** R3d: the alternative stand target (a clear point beside the mission stand), if one exists. */
  let altStand: { key: string; x: number; y: number; z: number; yaw: number } | undefined;
  let failStreak = 0;
  /** 254: the goal of the last plan; two failed first steps demote it for one plan. */
  let planGoalId: string | undefined;
  let failedGoalId: string | undefined;
  let failedGoalCount = 0;
  let demotedGoal: string | undefined;
  /** 246 instrumentation: the last place the pawn was seen in. */
  let lastPlace: string | undefined;
  /** 246: the last finished door step, for the crossing guard. */
  let lastDoorDone: DoorDone | undefined;
  /** 259: the door step awaiting its crossing; the guard arms only on the far side. */
  let pendingDoor: DoorDone | undefined;
  let lastCmd: FollowInput | undefined;
  let lastReason = "initial";
  /** The caller-owned hp clock for `underFire` (a drop within 1.5 s). */
  // Start at the live hp, not 100: a run that begins at hp 50 used to stamp a
  // "drop" on its first state build and report underFire for 1.5 s with no
  // shooter (the hunt's heal dead-end).
  let hpClock: HpClock = { hp: session.world.health?.()?.hp ?? 100, at: -Infinity };

  /**
   * The grounding union: the mission, the ladder's wants (so `hasAmmo` pulls the
   * gear pickups) and every health crate's place, so `goTo:<crate place>` and
   * `seekHealth` exist whichever goal wins. The set is stable per map.
   */
  const groundGoalsNow = (): Goal[] => {
    const goals: Goal[] = [goal];
    if (stand) goals.push(reach(stand.place));
    const ladderWants: WorldState[] = [{ hpHigh: true }, { inCover: true }, { threatDown: true }];
    for (const want of ladderWants) {
      goals.push({ id: `ground:${Object.keys(want)[0]}`, want, priority: () => 0 });
    }
    const graph = session.world.sceneGraph();
    if (graph) {
      const available = new Set(session.world.pickups());
      // The crates' *places*, not a `hasAmmo` want: the combat reload/seekHealth
      // action needs `goTo:<place>`, but grounding every gear pickup also adds
      // `pickup:<crate>` (eff `at=<place>`) as a cheap mission shortcut (188).
      for (const item of session.world.pickupPlacements()) {
        if ((item.kind !== "health" && item.kind !== "ammo") || !available.has(item.id)) continue;
        goals.push({ id: `ground:crate:${item.id}`, want: { at: placeOfPickup(graph, item) }, priority: () => 0 });
      }
    }
    return goals;
  };

  /** The assault order's pawn id, when the mission is one. */
  const missionTarget = (): number | undefined => {
    const match = /^assault:(\d+)$/.exec(goal.id);
    return match ? Number(match[1]) : undefined;
  };
  const ensureGround = (): boolean => {
    const graph = session.world.sceneGraph();
    if (!graph) return false;
    const hash = session.world.sceneGraphHash() ?? "local";
    if (ctx && hash === grounded) return true;
    placements = session.world.pickupPlacements();
    // The union: the combat ladder adds places a mission-shaped grounding would
    // miss (a health crate is neither a key nor gear).
    const groundStarted = performance.now();
    // 320 (the 319 sync): the portal rule's runtime preference — the step's stand
    // and the team's pad side (the mates' centroid). The shared grounding picks
    // the legal leaf/side from it, so the proto plans the pad-side door.
    const teamPadPoint = (): { x: number; z: number } | undefined => {
      const selfP = session.world.self();
      if (selfP === undefined) return undefined;
      const teamP = session.world.teamOf(selfP.id);
      const mates = teamP === undefined
        ? [selfP]
        : [selfP, ...session.world.others()].filter((pawn) => session.world.teamOf(pawn.id) === teamP);
      if (mates.length === 0) return undefined;
      return {
        x: mates.reduce((sum, pawn) => sum + pawn.x, 0) / mates.length,
        z: mates.reduce((sum, pawn) => sum + pawn.z, 0) / mates.length,
      };
    };
    const portalPrefer: PortalPreference | undefined = stand === undefined
      ? undefined
      : {
        targetPlace: stand.place,
        targetPoint: { x: stand.x, z: stand.z },
        ...(teamPadPoint() === undefined ? {} : { padPoint: teamPadPoint() }),
        // 320: the live leaf state — the rule prefers an unlocked/open leaf.
        doorState: (id: string | undefined) => {
          if (id === undefined) return undefined;
          const leaf = session.world.door(id) ? id : session.world.door(`${id}-0`) ? `${id}-0` : id;
          const row = session.world.door(leaf);
          if (row === undefined) return undefined;
          if (row.locked) return "locked" as const;
          return row.open ? "open" as const : "closed" as const;
        },
      };
    // 323: the door-portal places (the "can the plan express a crossing?" check).
    log(`POR ${graph.portals.filter((portal) => portal.kind === "door").slice(0, 10).map((portal) => `${portal.door ?? portal.id}:${portal.a}/${portal.b}`).join(" ")}`);
    actions = groundActions(graph, placements, groundGoalsNow(), stand, portalPrefer);
    // The mission's own plan must not inherit the ladder union's extra places
    // (the e1 exit a combat/ladder goal grounds); it uses the direct shared set
    // that `chooseGoal` plans in the 253 diagnostic (254).
    missionActions = groundActions(graph, placements, [goal], stand, portalPrefer);
    const addBoth = (act: Action<BotCtx>): void => {
      if (!actions.some((row) => row.id === act.id)) actions.push(act);
      if (!missionActions.some((row) => row.id === act.id)) missionActions.push(act);
    };
    // Shared `groundActions` drops keys no locked door names (`pickupsInOrder`
    // keeps only the ranked keys), so the new arena's four routine keys cannot
    // be planned: `retrieve:key-<n>` grounds no `pickup:key-<n>` and starves the
    // cold budget (192). Append the mission's own holding pickup and its place;
    // the shared fix is a coder task.
    const holdingId = Object.keys(goal.want).find((k) => k.startsWith("holding:") && goal.want[k] === true);
    if (holdingId) {
      const id = holdingId.slice("holding:".length);
      if (!actions.some((a) => a.id === `pickup:${id}`)) {
        const item = placements.find((row) => row.id === id);
        if (item) {
          const place = placeOfPickup(graph, item);
          addBoth(goTo(place));
          addBoth(pickup(item, place));
        }
      }
    }
    // A closed-but-unlocked door is not in the goal-shaped set (it grounds only
    // locked doors with a key), so a route out of the building cannot plan
    // around it: the 192-hunt reload planned a 1-step, 3.1 s route to an outside
    // ammo box from inside. Merge the unlocked-door actions from the full set;
    // locked doors stay the union's job (a key must be held to unlock).
    const lockedDoors = new Set(
      graph.portals.filter((portal) => portal.kind === "door" && portal.locked === true).map((portal) => portal.door ?? portal.id),
    );
    const doorActions = groundActions(graph, placements, undefined, undefined, portalPrefer)
      .filter((act) => act.id.startsWith("goToDoor:") && !lockedDoors.has(act.id.slice("goToDoor:".length).split(":")[0]!));
    let doorAdded = 0;
    for (const act of doorActions) {
      if (!actions.some((row) => row.id === act.id)) {
        actions.push(act);
        doorAdded += 1;
      }
      if (!missionActions.some((row) => row.id === act.id)) missionActions.push(act);
    }
    // A `hasAmmo` order must use the combat `reload:<crate>` (which pays the
    // walk); the shared `pickup:<ammo>` costs a flat ACT_S, ignoring the route,
    // so it collapsed the floor and made the rearm search a 248-action Dijkstra
    // (192-hunt 19:19: a 2-step plan missed the 4 s budget; found at 8 s as a
    // room-pickup detour). Drop those pickups for this order only.
    if (goal.want.hasAmmo === true && !Object.keys(goal.want).some((k) => k.startsWith("holding:"))) {
      const ammoIds = new Set(placements.filter((item) => item.kind === "ammo").map((item) => item.id));
      const before = actions.length;
      actions = actions.filter((act) => !(act.id.startsWith("pickup:") && ammoIds.has(act.id.slice("pickup:".length))));
      if (before !== actions.length) log(`ground drop-ammo-pickups=${before - actions.length}`);
    }
    // 285/325: a team order exits as a team — one door, one source. The pin is
    // the hall→outside leaf nearest the team centroid (the seats see the same
    // pawns, so they compute the same centroid and door independently); the
    // forced march step is built from these exact values, in the same
    // invocation. 324: the old pick followed the goal's *get* place, and a
    // staging `stand:point` names no place, so the nearest fallback pinned an
    // interior room door while the arm had logged the exit.
    if (teamDoorId === undefined && opts.claim === "advisory") {
      const self0 = session.world.self();
      const team = self0 ? session.world.teamOf?.(self0.id) : undefined;
      const hall = self0 ? session.world.placeOf(self0)?.id : undefined;
      if (self0 && team && hall !== undefined && hall !== "outside") {
        // 327: the goal's own stand is the destination; the exit nearest it keeps
        // the crossing on the side the team must reach. The b team's arm/reload
        // centroid sat at the south crates, so the 325 pin chose the -0-7 leaf,
        // whose hall-side use volume is only 0.75 m — the 1.45 m align could not
        // press it. With no stand (arm/reload), keep the team centroid.
        const c = stand !== undefined
          ? { x: stand.x, z: stand.z }
          : (teamCentroid(session, opts.operatorId) ?? { x: self0.x, z: self0.z });
        const pin = teamDoorPin(graph.portals, hall, "outside", c.x, c.z);
        if (pin) {
          teamDoorId = pin.door;
          teamDoorFar = pin.far;
          const ids = [...session.world.playerIds()]
            .filter((id) => session.world.teamOf?.(id) === team && id !== opts.operatorId)
            .sort((a, b) => a - b);
          log(`TEAMDOOR team=${team} door=${pin.door} side=${hall} far=${pin.far} why=exit`);
          log(`TEAMPLAN team=${team} door=${pin.door} order=${ids.join(",")} crates=-`);
        } else {
          log(`TEAMDOOR team=${team} door=- side=${hall} far=- why=no-exit`);
        }
      }
    }
    if (teamDoorId) {
      const keep = (act: Action<BotCtx>): boolean =>
        !act.id.startsWith("goToDoor:") || act.id.slice("goToDoor:".length).split(":")[0] === teamDoorId;
      actions = actions.filter(keep);
      missionActions = missionActions.filter(keep);
    }
    // R3d: a second stand action for the mission STAND goal — a clear stand point beside the
    // resolved stand, a distinct action id/target the planner can choose after the primary
    // `standAt` action's one-retry exhausts. The shared groundActions adds only the standAt.
    if (stand !== undefined) {
      const altPoint = alternativeStandPoint(session, graph, stand, D.movement.walkClearanceM);
      if (altPoint !== undefined) {
        altStand = { key: stand.key, ...altPoint };
        addBoth(alternativeStandAction(stand));
        log(`ALTSTAND key=${stand.key} at=${altPoint.x.toFixed(2)},${altPoint.z.toFixed(2)}`);
      }
    }
    log(`ground actions=${actions.length} unlocked-doors=+${doorAdded} ms=${(performance.now() - groundStarted).toFixed(1)}`);
    ctx = createBotContext(graph, placements, {
      position: () => {
        const self = session.world.self();
        return self ? { x: self.x, y: self.y, z: self.z } : undefined;
      },
    });
    grounded = hash;
    return true;
  };

  const here = (): string | undefined => {
    const self = session.world.self();
    if (!self) return undefined;
    return session.world.placeOf(self)?.id;
  };

  const snapshot = (moving: boolean): WorldSnapshot => {
    const place = here();
    const at = moving ? (place ?? "outside") : (sticky ?? place ?? "outside");
    const held = new Set<string>(session.world.keys());
    for (const id of collected) held.add(id);
    return {
      at,
      pickups: session.world.pickups(),
      heldKeys: [...held],
      doors: session.world.doors(),
      weapon: session.world.weapon(),
      ammo: session.world.ammo(),
    };
  };

  const worldState = (): WorldState => {
    // `at` is where the pawn is while an action moves; the door token is only
    // for the moment an action ended on that spot. A stale token is 20 m and
    // ~100 ms wrong, and a safety replan cannot afford it (162).
    const state: Record<string, Fact> = {
      ...buildWorldState(snapshot(exec?.moving === true)),
      ...combatFactsFor(session, { clock: hpClock, now: clock(), target: missionTarget() ?? undefined, enemies: opts.enemies, policy: opts.policy }, goal),
    };
    const self = session.world.self();
    if (stand && resolvedStand && self && Math.hypot(self.x - resolvedStand.x, self.z - resolvedStand.z) <= D.movement.standToleranceM &&
        Math.abs(self.y - resolvedStand.y) <= D.movement.standGoalY &&
        (!standYawSet || Math.abs(angleDiff(self.yaw, resolvedStand.yaw)) <= D.movement.standToleranceM)) state[STAND] = stand.key;
    return state;
  };

  const send = (command: FollowInput): void => {
    // `createFollower` / `wishTo` already ran `moveIntent`. These axes are world-space.
    lastCmd = command;
    session.input.sendInput(command);
  };

  const gate = doorGate(session);
  const navState: NavState = {
    session,
    doctrine: D,
    clock,
    log,
    send,
    here,
    gate,
    cache,
    get plan() { return plan; },
    get stand() { return stand; },
    get resolvedStand() { return resolvedStand; },
    get standYawSet() { return standYawSet; },
    get sticky() { return sticky; },
    set sticky(value) { sticky = value; },
    collected,
    operatorId: opts.operatorId,
    resolveStand: (walked) => resolveStandGoal(walked),
    worldState,
  };
  const navigator: Navigator = createNavigator(navState);
  /** R3: the typed step runtime — one instance per action/target across replans, the committed guard, one retry. */
  const runtime = createStepRuntime({ log });

  const poseNow = (): Pose | undefined => {
    const auth = session.world.self();
    const steered = predictor.advance(auth, lastCmd, floorBoxes(session), session.world.pawnRadius);
    const src = steered ?? auth;
    if (!src) return undefined;
    return {
      x: src.x,
      y: src.y,
      z: src.z,
      vx: steered?.vx ?? 0,
      vz: steered?.vz ?? 0,
      yaw: src.yaw,
    };
  };

  const finish = (row: Running, failed = false): void => {
    const dt = ((clock() - row.started) / 1000).toFixed(2);
    log(`finish ${row.id} t=${secs()}s dt=${dt}s${failed ? " failed" : ""}`);
  };

  /** Keep the fact and the walk on the plan's last point; `planPath` may snap it. */
  const resolveStandGoal = (walked: Walk): void => {
    if (!stand) return;
    const last = walked.points[walked.points.length - 1];
    resolvedStand = last
      ? { key: stand.key, x: last[0], y: last[1], z: last[2], yaw: stand.yaw }
      : { key: stand.key, x: stand.x, y: stand.y, z: stand.z, yaw: stand.yaw };
  };

  /**
   * Walk to a point encoded as `x,z`: cover and retreat share it.
   * @post `done` on arrival within 0.6 m; `stuck` when the follower stalls.
   */
  /**
   * `returnFire:<pawn>`: `runAttack` is the step body (the prototype's aim/burst
   * code is not re-derived). The tick reports the promise's outcome; the attack
   * sends its own inputs, so this executor never sends.
   * @post `done` when the target is down (code 0); `failed` otherwise.
   */
  const beginReturnFire = (id: string, arg: string, pose: Pose): Running | undefined => {
    const targetId = Number(arg);
    if (!Number.isInteger(targetId)) return undefined;
    void pose;
    let outcome: "running" | "done" | "failed" = "running";
    let stopped = false;
    void runAttack(session, targetId, {
      log,
      error,
      doctrine: D,
      // 312: the cover-fire knobs live in the policy params — carry it through.
      policy: opts.policy,
      operatorId: opts.operatorId,
      onTick: () => {
        opts.onTick?.();
        // A brain replan supersedes this fight; the throw unwinds the attack.
        if (stopped) throw new Error("returnFire stopped");
      },
      timeoutMs: Math.max(2_000, deadline - clock()),
    })
      .then((code) => {
        // 199: no executor flag; `threatDown` comes from the health frame only.
        outcome = code === 0 ? "done" : "failed";
      })
      .catch(() => {
        outcome = "failed";
      });
    stopAttack = () => {
      stopped = true;
    };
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

  /**
   * @why The typed map is the executor's action binding (177): a new plan-step
   *      kind is one entry here and one grounded action in actions.ts — no
   *      second string parse elsewhere in the loop. Each binder sets `kind`/`arg`
   *      on its Running, so the loop reads those and never re-parses `exec.id`.
   * @invariant Every plan-step kind has one binder in STEP_BINDERS; a step's
   *            `kind`/`arg` are set by its binder, never re-parsed from the id.
   *            (test: plan_step_map_covers_every_kind)
   */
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
      case "standAlt":
        return altStand !== undefined && altStand.key === arg
          ? { kind: "standAlt", key: altStand.key, x: altStand.x, y: altStand.y, z: altStand.z, yaw: altStand.yaw }
          : undefined;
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


  try {
  while (clock() < deadline) {
    const loopStart = clock();
    if (!session.world.self() || !ensureGround() || !ctx) {
      await sleepRest(loopStart);
      continue;
    }
    const activePickup = exec && (exec.kind === "pickup" || exec.kind === "seekHealth" || exec.kind === "reload")
      ? exec.arg
      : undefined;
    if (exec && activePickup && pickupGone(session, activePickup)) {
      const item = session.world.pickupPlacements().find((row) => row.id === activePickup);
      if (item && pickupTaken(session, item)) {
        exec.onDone?.();
        finish(exec);
        pending = `${exec.id} finished`;
        exec = undefined;
        plan = undefined;
      }
    }
    const pose = poseNow();
    if (!pose) {
      await sleepRest(loopStart);
      continue;
    }
    const hpNow = session.world.health?.()?.hp;
    // Track the last hp, not the running minimum: after a heal the next hit is
    // a drop again and must refresh `underFire` (F6 in the hunt review).
    if (typeof hpNow === "number" && hpNow !== hpClock.hp) {
      hpClock = hpNow < hpClock.hp
        ? { hp: hpNow, at: clock() }
        : { hp: hpNow, at: hpClock.at };
    }
    const placeNow = here();
    if (placeNow !== undefined && placeNow !== lastPlace) {
      log(`PLACE seat=${session.world.self()?.id ?? "?"} from=${lastPlace ?? "-"} to=${placeNow} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} t=${secs()}s`);
      lastPlace = placeNow;
    }
    const state = worldState();
    if (satisfies(state, goal.want)) {
      exec?.onGoal?.();
      if (exec) runtime.done(exec);
      exec = undefined;
      return 0;
    }

    // R3c/R3d: the bounded wait after an exhausted action/target. Hold still until the wait ends,
    // then re-plan with the exhausted action/target filtered out so the planner chooses a
    // different action (the alternative stand), not the same id (no clear/re-approach).
    if (waitUntil > 0) {
      if (clock() < waitUntil) {
        send({ moveX: 0, moveZ: 0, yaw: pose.yaw });
        opts.onTick?.();
        await sleepRest(loopStart);
        continue;
      }
      waitUntil = 0;
      pending = "exhausted";
    }

    const parts = watchParts(session, opts.enemies);
    let reason = "";
    if (!plan) reason = pending || "initial";
    else if (clock() - planAt >= D.plan.replanMs) reason = "safety";
    else if (parts.doors !== watchDoors) reason = "door";
    else if (parts.pickups !== watchPickups && !activePickup) reason = "pickup";
    else if (parts.threat !== watchThreat && clock() - threatReplanAt >= 1_000) reason = "threat";

    // 198: a started cover walk is held >=300 ms so a moving shooter cannot
    // flap cover <-> fire between replans.
    if (reason && exec && exec.id.startsWith("takeCover:") && clock() - exec.started < 300) reason = "";
    // R3/R3b: the scattered crossing/replan guards (213/220/221/259) do not return. The
    // runtime's `suppress` holds the four protected triggers while a committed crossing is
    // active (no plan recompute; the step keeps its state); the `resolve` keep branch stays
    // as the safety net for a trigger that reaches it. A non-protected/target change still
    // reaches the planner and may abort the step (releasing its token through onAbort).
    // The fight owns the loop while `returnFire` runs: only a NEW visible
    // threat id pre-empts it; the same target moving, the 5 s safety tick and
    // door/pickup churn do not (the first run planned 39 targets, 0 shots).
    if (reason && exec?.kind === "returnFire") {
      const threatId = parts.threat === "-" ? "" : parts.threat.split(":")[0];
      const preempt = reason === "threat" && threatId !== "" && threatId !== exec.arg;
      if (!preempt) reason = "";
    }
    // R3b: the committed-crossing suppression is runtime-owned; acknowledge the held trigger so
    // it fires once (the safety timer, the door/pickup/threat watch), not every tick.
    if (reason && runtime.suppress(reason)) {
      if (reason === "safety") planAt = clock();
      else if (reason === "door") watchDoors = parts.doors;
      else if (reason === "pickup") watchPickups = parts.pickups;
      else if (reason === "threat") {
        watchThreat = parts.threat;
        threatReplanAt = clock();
      }
      reason = "";
    }
    if (reason) {
      // A replan supersedes the fight: stop the old runAttack so two attacks
      // never share the input loop.
      if (exec?.kind === "returnFire") stopAttack?.();
      stopAttack = undefined;
      const groundedCtx = ctx;
      if (!groundedCtx) return 2;
      // A macrotask between replans so the timeout and the socket can run.
      await delay(0);
      if (clock() >= deadline) return 3;
      if (reason !== "initial") log(`replan ${reason} t=${secs()}s`);
      // The cold cap follows the state change: `safety` is the only periodic
      // same-state refresh, so it stays on the warm budget. `threat` is a
      // mid-fight state change (a moving shooter) and gets 1.5 s: the hunt-3
      // heal plan measured 976 ms, over the 600 ms warm budget.
      const budgetMs = opts.planMs ?? (reason === "threat" ? D.plan.threatPlanBudgetMs : reason === "safety" ? D.plan.planBudgetMs : D.plan.coldPlanBudgetMs);
      // Build the ladder's action set before the plan clock starts: the combat
      // cover scan walks the scene AABBs (188), and charging it to the plan
      // deadline made a valid plan start already expired.
      // 199: an ordered target that is a player must be declared hostile; refuse
      // a squadmate instead of silently re-targeting the nearest NPC.
      const ordered = missionTarget();
      if (goal.want.threatDown === true && ordered !== undefined && session.world.playerIds?.().has(ordered) === true && opts.enemies?.has(ordered) !== true) {
        log(`assault: not-a-hostile id=${ordered}`);
        return 2;
      }
      const vocab: VocabularyInput = {
        clock: hpClock, now: clock(), target: missionTarget(), enemies: opts.enemies, ctx: groundedCtx, policy: opts.policy, onNote: log,
      };
      const excludedGoal = demotedGoal;
      demotedGoal = undefined;
      const ladder = combatGoalsFor(session, state, goal, vocab).filter((g) => g.id !== excludedGoal);
      const combat = combatActionsFor(session, vocab);
      // R3d: the exhausted action/target is blocked for the run; filter it out of the plan's
      // action set so the planner chooses a different action (the alternative stand), never
      // re-creates the exhausted one.
      const availableActions = blockedActions.size === 0 ? actions : actions.filter((act) => !blockedActions.has(act.id));
      const availableMission = blockedActions.size === 0 ? missionActions : missionActions.filter((act) => !blockedActions.has(act.id));
      log(`plan ladder target=${missionTarget() ?? "-"} combat=${combat.length} goals=${ladder.map((g) => `${g.id}@${g.priority(state)}`).join(",")}`);
      const planDeadline = Math.min(deadline, clock() + budgetMs);
      // One route-bound closure per goal (the 160/185 contract): re-creating
      // `estimateSeconds` inside the heuristic made every state a fresh "start"
      // and paid the classify/route compile per evaluation (merged 188).
      let attemptedGoal: string | undefined;
      const planOpts = (g: Goal): PlanOptions => {
        attemptedGoal = g.id;
        const estimate = estimateSeconds(g, groundedCtx, placements, stand);
        return {
          minCost: groundedCtx.minActionS,
          heuristic: heuristicFor(g, estimate, combat, groundedCtx),
          deadlineMs: planDeadline,
          now: () => clock(),
          ...(opts.maxExpand !== undefined ? { maxExpand: opts.maxExpand } : {}),
          ...(opts.maxEvaluations !== undefined ? { maxEvaluations: opts.maxEvaluations } : {}),
        };
      };
      log("plan start");
      const planStarted = clock();
      plan = chooseCombatGoal(state, ladder, availableActions, groundedCtx, planOpts, (g) => actionsForGoal(g, availableActions, combat, availableMission, goal.id));
      // A periodic replan gets 250 ms; if that is not enough for a state that
      // exists, retry once at the cold budget before declaring `unsatisfiable`
      // (136).
      if (!plan && reason === "safety") {
        plan = chooseCombatGoal(state, ladder, availableActions, groundedCtx, (g) => ({
          ...planOpts(g),
          deadlineMs: Math.min(deadline, clock() + D.plan.coldPlanBudgetMs),
        }), (g) => actionsForGoal(g, availableActions, combat, availableMission, goal.id));
      }
      // 246: a crossing is not immediately re-planned in reverse. If the plan's
      // first step is the door we just came through, drop it and re-plan once;
      // if the door is the only route, give up with code 2 instead of flipping.
      if (crossingGuard(plan?.steps[0], lastDoorDone, clock())) {
        const first = plan!.steps[0]!;
        log(`door re-issue suppressed id=${first} since=${((clock() - lastDoorDone!.at) / 1000).toFixed(1)}s place=${here() ?? "-"}`);
        const withoutDoor = availableActions.filter((act) => act.id !== first);
        plan = chooseCombatGoal(state, ladder, withoutDoor, groundedCtx, planOpts, (g) => actionsForGoal(g, withoutDoor, combat, withoutDoor, goal.id));
        if (!plan || crossingGuard(plan.steps[0], lastDoorDone, clock())) {
          log(`door: give up after crossing id=${lastDoorDone!.id} at=${lastDoorDone!.place}`);
          return 2;
        }
      }
      // 285/325: force the team door. When the plan starts with the direct exit
      // walk, queue at the pinned door first; the goTo then crosses from that
      // stand (the door executor owns the claim/queue). The pin is recomputed
      // from the pawn's CURRENT place here and the step is built from those
      // exact values, so `doorStep.door === teamDoorId` and a stale/indoor pin
      // cannot be forced (the 324 room-door-then-wall walk). Only a door whose
      // far side is the plan's destination is legal; with none, the plan is
      // left to planPath. The rewrite only fires inside the hall, so a crossing
      // is not re-stepped from outside.
      if (plan && opts.claim === "advisory") {
        const first = plan.steps[0] ?? "";
        const selfNow = session.world.self();
        const hall = selfNow ? session.world.placeOf(selfNow)?.id : undefined;
        const graphNow = session.world.sceneGraph();
        const c = teamCentroid(session, opts.operatorId) ?? (selfNow ? { x: selfNow.x, z: selfNow.z } : undefined);
        // The forced step only exists for the exit walk: the far place is the
        // plan's own destination (`outside` for a staging point).
        const farWanted = first === "goTo:outside" ? "outside" : undefined;
        const pin = farWanted !== undefined && hall !== undefined && graphNow && c
          ? teamDoorPin(graphNow.portals, hall, farWanted, c.x, c.z)
          : undefined;
        // 327: the forced step is the CrossPortal macro — one token covers the
        // approach, press, crossing and clear; the plan's own `goTo:outside`
        // follows and completes immediately on the far side.
        const doorStep = pin !== undefined && hall !== undefined && farWanted !== undefined && pin.far === farWanted
          ? `crossPortal:${pin.door}:${farWanted}`
          : undefined;
        if (doorStep !== undefined && pin !== undefined && plan.steps[0] !== doorStep) {
          if (teamDoorId !== pin.door || teamDoorFar !== pin.far) {
            const teamNow = selfNow ? session.world.teamOf?.(selfNow.id) : undefined;
            log(`TEAMDOOR team=${teamNow ?? "-"} door=${pin.door} side=${hall} far=${pin.far} why=repin`);
          }
          teamDoorId = pin.door;
          teamDoorFar = pin.far;
          plan.steps.unshift(doorStep);
          log(`TEAMSTEP ${doorStep} before=${first} door=${pin.door} side=${hall} far=${pin.far}`);
        } else if (farWanted !== undefined && doorStep === undefined && hall !== undefined && hall !== "outside" && !teamStepSkipped) {
          teamStepSkipped = true;
          log(`TEAMSTEP skip why=no-exit-door hall=${hall} first=${first}`);
        }
      }
      if (plan) planGoalId = attemptedGoal;
      const planMs = clock() - planStarted;
      log(`plan done ${planMs}ms steps=${plan?.steps.length ?? 0} expanded=${plan?.expanded ?? 0}`);
      replanned = true;
      stuckCount = 0;
      watchDoors = parts.doors;
      watchPickups = parts.pickups;
      watchThreat = parts.threat;
      if (reason === "threat") threatReplanAt = clock();
      planAt = clock();
      pending = "";
      lastReason = reason;
      if (!plan) {
        log(`no plan: ${noPlanReason(session, stand?.place ?? placeWanted(goal), pose, gate)}`);
        return satisfies(worldState(), goal.want) ? 0 : 2;
      }
    } else {
      watchPickups = parts.pickups;
    }

    const id = plan?.steps[0];
    if (!plan || !id) {
      pending = "plan exhausted";
      plan = undefined;
      opts.onTick?.();
      await sleepRest(loopStart);
      continue;
    }
    // R3: resolve the plan's first action through the runtime once per replan. A same
    // action/target keeps the instance (no start, no state reset); a committed crossing
    // survives a safety/threat/door/pickup replan even when the plan's first step differs;
    // a target change cancels the old instance (its onAbort releases a token) and creates.
    if (replanned || !exec) {
      replanned = false;
      const cut = id.indexOf(":");
      const plannedKind = cut < 0 ? id : id.slice(0, cut);
      const plannedArg = cut < 0 ? "" : id.slice(cut + 1);
      const resolved = runtime.resolve({
        id,
        kind: plannedKind,
        arg: plannedArg,
        reason: lastReason,
        create: () => begin(id, pose),
      });
      if (resolved.status === "kept") {
        exec = resolved.step;
      } else if (resolved.status === "created") {
        failStreak = 0;
        if (resolved.step.id.startsWith("takeCover:")) log(`cover start ${resolved.step.id}`);
        exec = resolved.step;
        log(`start ${id} t=${secs()}s reason=${lastReason}`);
        lastReason = "plan";
      } else if (resolved.status === "exhausted") {
        // R3d: the action/target is out of its one-retry budget for the run. Block it so the
        // planner chooses a different action/target (the alternative stand) and never re-creates
        // it; the bounded wait lets the crowd clear first. No clear/same-id re-approach.
        blockedActions.add(id);
        waitUntil = clock() + EXHAUSTED_WAIT_MS;
        log(`planner wait id=${id} ms=${EXHAUSTED_WAIT_MS} t=${secs()}s`);
        pending = "exhausted-wait";
        plan = undefined;
        exec = undefined;
        send({ moveX: 0, moveZ: 0, yaw: pose.yaw });
        opts.onTick?.();
        await sleepRest(loopStart);
        continue;
      } else {
        // Unavailable (the binder could not create the step): the existing goal-demote path
        // (the cover bind failures). The exhausted response is above, not this demote.
        failStreak += 1;
        if (planGoalId !== undefined && planGoalId === failedGoalId) failedGoalCount += 1;
        else {
          failedGoalId = planGoalId;
          failedGoalCount = 1;
        }
        if (planGoalId !== undefined && failedGoalCount >= 2) {
          demotedGoal = planGoalId;
          failedGoalId = undefined;
          failedGoalCount = 0;
          failStreak = 0;
          log(`demote goal id=${planGoalId}`);
        }
        log(`start ${id} t=${secs()}s reason=${lastReason}`);
        log(`finish ${id} t=${secs()}s dt=0.00s failed`);
        if (failStreak >= 2) return 2;
        pending = `${id} failed`;
        plan = undefined;
        exec = undefined;
        opts.onTick?.();
        await sleepRest(loopStart);
        continue;
      }
    }
    const result = exec.tick(pose, tick, clock());
    tick += 1;
    if (result === "done") {
      if (exec.kind === "goToDoor") {
        // 259: the door step ends at the NEAR stand; it is not a crossing.
        pendingDoor = { id: exec.arg.split(":")[0] ?? "", at: clock(), place: here() ?? "-" };
        log(`GUARD crossing arm side=near place=${pendingDoor.place}`);
      } else if (exec.kind === "goTo") {
        const arm = crossingArm(pendingDoor, here());
        if (arm !== undefined) {
          // 259: the crossing is the goTo that changes the place; arm here only.
          lastDoorDone = { ...arm, at: clock(), place: here() ?? "-" };
          pendingDoor = undefined;
          log(`GUARD crossing arm side=far place=${lastDoorDone.place}`);
        }
      }
      exec.onDone?.();
      runtime.done(exec);
      finish(exec);
      pending = `${exec.id} finished`;
      plan = undefined;
      exec = undefined;
      stuckCount = 0;
    } else if (result === "failed") {
      finish(exec, true);
      // R3: the runtime owns the one retry per step. The first failure returns the
      // retry to the planner (the next resolve re-creates the same action/target);
      // the second exhausts it, and the runtime then refuses that step so the planner
      // chooses a different action/goal (the goal-demote path above).
      runtime.failed(exec);
      pending = `${exec.id} failed`;
      plan = undefined;
      exec = undefined;
      stuckCount = 0;
      // 323: the hot-loop guard — a step that dies on its first ticks must not be
      // re-created at 5 Hz (the operator's endless orbit in the hall).
      await delay(1_200);
    } else if (result === "stuck") {
      stuckCount += 1;
      if (stuckCount >= 2) {
        // R3b: the runtime owns the one-retry budget for failed and stuck alike (the old
        // stuckOutcome signature policy is gone). The first stuck retries; the second
        // exhausts the action/target and returns to the planner (the runtime then refuses it).
        const outcome = runtime.stuck(exec);
        if (outcome === "retry") log(`stuck: avoid id=${exec.id} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} retry=1`);
        else log(`stuck: exhausted id=${exec.id} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)}`);
        pending = "stuck";
        plan = undefined;
        exec = undefined;
        stuckCount = 0;
        // 323: same guard on the stuck path (two ticks of grief, then a pause).
        await delay(1_500);
      }
    } else {
      stuckCount = 0;
    }
    opts.onTick?.();
    await sleepRest(loopStart);
  }
  } finally {
    runtime.abort("mission-end");
    // The runtime aborts its active step; the seam's onAbort is idempotent (it
    // releases the token once). Keep the direct hook for a step the runtime has
    // already detached (a stuck give-up).
    exec?.onAbort?.();
  }
  return 3;

}

async function waitForGraph(session: BotSession, deadline: number, error: (line: string) => void, graphWaitMs: number): Promise<boolean> {
  const giveUp = Math.min(deadline, Date.now() + graphWaitMs);
  while (!session.world.sceneGraph()) {
    const scope = session.world.scope();
    if (scope && !scope.includes("scene-graph")) {
      error(NO_GRAPH);
      return false;
    }
    if (Date.now() >= giveUp) {
      error(NO_GRAPH);
      return false;
    }
    await delay(STEP_MS);
  }
  return true;
}

/** Face the leaf with `wishTo` (scale 0 holds) and press use. The host opens a lock in one press; a shut unlocked leaf gets a second press. */
function watchParts(
  session: BotSession,
  enemies?: ReadonlySet<number>,
): { doors: string; pickups: string; threat: string } {
  return {
    doors: session.world.doors().map((door) => `${door.id}:${door.open ? 1 : 0}:${door.locked ? 1 : 0}`).join(","),
    pickups: [...session.world.pickups()].sort().join(","),
    threat: threatWatchKey(session, enemies),
  };
}

function pickupGone(session: BotSession, id: string): boolean {
  return !session.world.pickups().includes(id);
}



function floorBoxes(session: BotSession): FloorBox[] {
  return session.world.aabbs.map((box) => ({
    minX: box.minX,
    maxX: box.maxX,
    minZ: box.minZ,
    maxZ: box.maxZ,
    ...(box.minY !== undefined ? { minY: box.minY } : {}),
    ...(box.maxY !== undefined ? { maxY: box.maxY } : {}),
  }));
}





function outsideGridFor(
  session: BotSession,
  graph: SceneGraph,
  omit: ReadonlySet<string>,
  cache: ReturnType<typeof createNavCache>,
): Grid | undefined {
  const spec = specForPlace(graph, "outside");
  if (!spec) return undefined;
  const view = navView(session, omit);
  const shut = new Set<string>();
  for (const door of view.doors) if (!door.open) shut.add(door.id);
  // 204: the live cab boxes must be in the grid. Without `cabs`, `navBoxes`
  // drops every elevator-room box (`roomShift` = "drop"), so the walker routes
  // through the cab walls the collision detector reports (the goap-tasks-2
  // stuck loop). The cache key includes the cab signature so a moved cab
  // rebuilds the grid.
  const cabs = session.world.cabs?.() ?? [];
  const cabKey = cabs.map((cab) => `${cab.id}:${cab.at}:${cab.y}`).join(",");
  // 0.25 m is ~288 ms for the whole outside (220k cells); 0.5 m is ~166 ms.
  const key = `outside|${[...omit].sort().join(",")}|${[...shut].sort().join(",")}|${view.pawnRadius}|${view.pawnHeight}|${cabKey}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const grid = buildGrid(spec.area, navBoxes(view, graph, shut, cabs), {
    cell: 0.5,
    radius: view.pawnRadius,
    height: view.pawnHeight,
    baseY: spec.baseY,
    block: spec.block,
  });
  cache.set(key, grid);
  return grid;
}







function pushPoint(out: Triple[], point: Triple): void {
  const last = out[out.length - 1];
  if (last && Math.abs(last[0] - point[0]) < 1e-3 && Math.abs(last[2] - point[2]) < 1e-3) return;
  out.push([point[0], point[1], point[2]]);
}

function angleDiff(a: number, b: number): number {
  let diff = a - b;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  return diff;
}

function satisfies(state: WorldState, want: WorldState): boolean {
  for (const key in want) if ((state[key] ?? false) !== want[key]) return false;
  return true;
}

/** The place a goal names, if any (`at` for reach goals; stand goals use the stand). */
function placeWanted(goal: Goal): string | undefined {
  const at = goal.want.at;
  return typeof at === "string" ? at : undefined;
}

/**
 * Why the plan was empty. A goal behind a locked door whose key is not held is
 * named `door-locked`; anything else stays `unsatisfiable`.
 * @post Lowercase-hyphen, matching the command host's `no plan: ([a-z-]+)` capture.
 */
function noPlanReason(session: BotSession, place: string | undefined, pose: Pose, gate: (portal: ScenePortal) => Gate): string {
  if (!place) return "unsatisfiable";
  const graph = session.world.sceneGraph();
  if (!graph || !graph.placeById.has(place)) return "unsatisfiable";
  const route = planRoute(graph, pose, place, gate);
  const alt = route.lockedAlternative;
  if (!alt || alt.doors.length === 0) return "unsatisfiable";
  const held = new Set(session.world.keys());
  const blocked = alt.doors.some((door) => door.key === undefined || !held.has(door.key));
  return blocked ? "door-locked" : "unsatisfiable";
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sleepRest(started: number): Promise<void> {
  const left = STEP_MS - (Date.now() - started);
  if (left > 0) await delay(left);
}

/* --- 267: door threading ---------------------------------------------------
 * A local controller for the 0.17 m aperture: centerline exit with a 0.4 m
 * lookahead, a 0.27 input scale (1.35 m/s at MOVE_SPEED 5), no side probes /
 * slide / avoid, and a bounded re-thread. The corridor's half-width comes from
 * the wall gap at the portal line (min with the portal width), per the 2026-12-04
 * review. The live walk uses it within 1.5 m of the leaf; the matrix driver
 * imports these two functions (no re-implementation).
 */

/** 267: the thread's lookahead to the centerline point (research §6). */
/** 267: the input scale cap — 0.27 × MOVE_SPEED 5 = 1.35 m/s (review §2.2). */
/** 267: enter the thread within this distance of the wall plane. */
/** 267: exit once this far past the wall plane (the leaf). */
/** 267: re-thread attempts before the thread fails (no point nav). */
/** 267: a corridor narrower than this half-width is not traversable. */

/** 267: a door-threading corridor derived from the aperture geometry. */


/** 267: one thread tick. */

