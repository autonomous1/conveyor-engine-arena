/**
 * 20 Hz executor. A GOAP plan becomes a route, a grid path, and world-space inputs.
 * Node-free: the same loop can run in the browser. The CLI owns sockets and argv.
 */
// ARCHITECTURE: The bot executor: goal claim, GOAP plan, route, walk, use, ride, pickup, and attack state machine; a team order pins one exit door and the pursuit/point walks are clearance-clamped.
// Wiring: runMission/runBrain from the CLI and live tests; it drives BotSession input/world; an advisory (team) order also reads world.teamOf/playerIds to choose one door.
// Order: a step result is handled before a new plan — a stuck gets one avoid retry and a
//   repeated signature gives up (204); then the mission's watch replans on a door/pickup
//   change, the 1 Hz threat watch, or the 5 s safety, and only safety/threat take the warm budget.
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
//   action set and `max(estimate, combatHeuristic)`; a goal whose first step
//   failed twice is demoted for the next plan;
//   a follower defers to the previous rank via the host claim table (the 12 s
//   clock only names the hold — a follower never crosses out of rank); the step-up
//   walks the door normal to the stand; a failed
//   signature gives up after two; a finished crossing is not reversed within
//   10 s; the direct-steering attack paths slide along a wall (cornered →
//   straight → hold); every non-moving attack branch sends a zero wish (the
//   host holds the last input frame); the pursuit/retreat goal is clamped to its
//   last clear point (the first point is always kept); a team order exits one
//   door (the pinned `teamDoorId`, matched to its hall); the forced march step
//   is built from the same pin in the same invocation (door + the pawn's own
//   place, far side = the plan's destination; no far-side door → no step); a
//   queue-mate in the capsule holds (bounded by `queueHoldMs`) instead of
//   failing; a follower steps up only after the previous rank leaves the stand;
//   a plain walk watchdogs 10 s and re-routes once per stall; the walk leg grid is
//   0.1 on a door route and 0.25 otherwise;
//   the crossing guard arms on the far-side place change, not the near-stand
//   door-step done; a pickup replan is held during a door/outside step; the
//   queue timeout logs once; a door whose stand is past a short landing uses a
//   capsule-free landing stand; a one-door route within 3 m of the near endpoint
//   crosses directly to the landing at 0.1; an unreachable queue point falls
//   back to the stand, then the near stand; a door thread enters within 1.5 m
//   of the wall plane and exits 0.25 m past it with a 0.4 m centerline
//   lookahead, a 0.27 scale and no side probes/slide/avoid; a 20-tick stall
//   backs off 0.5 m and re-threads at most 3 times; the passage half-width is
//   the exact wall gap minus the 5 mm inset; a shut door's stand is on the
//   pawn's side; a blocked start cell is de-wedged to the nearest free cell
//   before the follower resumes;
//   the walk legs are built at `WALK_GRID_CELL` (0.25 m) with point passages
//   for open door strips; the door/point approach stays at `APPROACH_GRID_CELL`
//   (0.1 m) so a 0.147 m strip has a free cell centre; the route/leg grids stay
//   0.25 m (the portal crosses the door);
//   the walk clearance, the queue hold/arrival, the probes, the claim TTLs and the
//   waits are read from the resolved doctrine (`D.<group>.<key>`), never as a
//   local literal; every plan/replan/safety/deadline decision reads the injected
//   clock (`opts.now`, default `Date.now`) and the seven wall-clock sites stay
//   wall-clock (the claim deadlines, `waitForGraph`, the grid trace, `sleepRest`);
//   the attack's no-fire set is the self and the operator — a friend is kept out by
//   the enemies set/corridor, not this backstop (test: the_305_no_fire_set_is_the_self_and_the_operator);
//   a pursue that slides 6 s under 0.5 net/path aborts as no-progress
//   (test: pursuitStalled_fires_on_a_corner_slide); the door approach re-routes
//   (the stand side, then the near stand) after a 6 s stall whose distance stops
//   closing (test: approachStalled_fires_when_the_distance_stops_closing), and a
//   door-set id resolves to its leaf when the base has no body;
//   one brain file travels with each session/run — no process-global doctrine/policy.
import type { BotCtx } from "../../../src/shared/bots/actions.js";
import { createBotContext, estimateSeconds, goTo, groundActions, pickup, placeOfPickup } from "../../../src/shared/bots/actions.js";
import type { Action, Fact, Goal, Plan, PlanOptions, WorldState } from "../../../src/shared/bots/goap.js";
import { chooseGoal, plan } from "../../../src/shared/bots/goap.js";
import { buildWorldState, STAND, type WorldSnapshot } from "../../../src/shared/bots/state.js";
import { reach, standAt, type StandGoal } from "../../../src/shared/bots/goals.js";
import { EYE_HEIGHT, INPUT_HZ, moveIntent } from "../../../src/shared/look.js";
import { MOVE_SPEED, type FloorBox } from "../../../src/shared/movements.js";
import { createFollower, doorPassage, doorStand, wishTo, type FollowInput, type FollowPawn, type Passage, type Pose } from "../../../src/shared/nav/follow.js";
import { buildGrid, findLocalPath, navBoxes, specForPlace, type Grid } from "../../../src/shared/nav/grid.js";
import { createNavCache, planLegs, type PlanLegsOptions } from "../../../src/shared/nav/legs.js";
import { planPath } from "../../../src/shared/nav/path.js";
import { resolveStand, type DoorView, type Stand } from "../../../src/shared/nav/stand.js";
import type { BakedRegionsFile } from "../../../src/shared/nav/regions.js";
import { planRoute, type Gate, type PortalPreference } from "../../../src/shared/nav/route.js";
import { capsuleOverlapsAabb, pickupBoxSource, type PickupPlacement } from "../../../src/shared/pickups.js";
import { placeAt, stopOf, type SceneGraph, type ScenePortal } from "../../../src/shared/scene-graph.js";
import type { BotSession } from "./connection.js";
import type { Mission } from "./missions.js";
import { createMotionPredictor } from "./predict.js";
import { portalQueue } from "./portal-queue.js";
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
const RAISED_EPS = 0.05;
/** Walk speed the follower's inputs produce: `wishTo`/`moveIntent` scale 1 at the host's MOVE_SPEED. */
const PURSUE_SPEED = MOVE_SPEED;
/**
 * The approach grid cell: the door stand/queue and the point walks. 0.1 m lands
 * a centre in the narrowest 0.147 m door strip.
 * @internal Exported for test/bot-grid-cell.test.ts.
 */
export const APPROACH_GRID_CELL = 0.1;
/**
 * The crossing walk-leg grid cell. 0.25 m is enough because an open door's free
 * strip is carried as a point passage, not as a grid cell.
 * @internal Exported for test/bot-grid-cell.test.ts.
 * @why The 251 POC measured p95 74 / max 261 ms at 0.1 on the long walks; 0.25
 *      measured p50 6 / p95 39 / max 83 ms (256).
 */
export const WALK_GRID_CELL = 0.25;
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

/**
 * The stuck policy (204): the first stuck on a step gets one avoid retry; the
 * same stuck signature twice gets a second retry; the third gives up with a
 * reason instead of re-issuing the same goTo forever. Pure for the matrix.
 */
export type StuckOutcome = { action: "avoid" | "giveup"; retries: number };

/**
 * The stuck outcome for one step signature.
 * @post A new signature → one avoid retry; the same signature twice → give up.
 */
export function stuckOutcome(signature: string, previous: string, retries: number): StuckOutcome {
  if (signature !== previous) return { action: "avoid", retries: 0 };
  return retries + 1 >= 2 ? { action: "giveup", retries: retries + 1 } : { action: "avoid", retries: retries + 1 };
}

type TickStatus = "running" | "done" | "failed" | "stuck";

type Triple = [number, number, number];

type Running = {
  id: string;
  /** The binder that built it, and its raw argument: the executor's typed binding (177). */
  kind: string;
  arg: string;
  moving: boolean;
  started: number;
  tick(pose: Pose, tick: number, now: number): TickStatus;
  onDone?: () => void;
};

/** One plan-step kind to its binder. `arg` is everything after the first `:`. */
type StepBinder = (id: string, arg: string, pose: Pose) => Running | undefined;

/**
 * 267: the clear wall gap at the portal line (the review's 1.070 vs the 1.073
 * portal width). Projects the wall boxes near the wall plane onto the portal's
 * lateral axis and takes the nearest pair on either side; min with the width.
 * @internal Exported for test/nav-passage.test.ts.
 * @post The exact gap when the two wall boxes give a plausible (> 0.3 m) pair,
 *       min with the portal width; otherwise the width and a `GAP fallback`
 *       line when a logger is supplied (a missed gap is a data note, not a
 *       silent pass).
 * @why 267's live portalGap returned the portal width; the exact physical gap is
 *      the input to the 5 mm-inset passage.
 * @invariant The gap is the wall gap, not the portal width
 *            (test: portalGap_returns_the_wall_gap_not_the_width).
 */
export function portalGap(
  aabbs: ReadonlyArray<{ minX: number; maxX: number; minZ: number; maxZ: number; minY?: number; maxY?: number }>,
  portal: ScenePortal,
  wall: { x: number; z: number },
  log?: (line: string) => void,
): number {
  const ax = portal.at.a[0];
  const az = portal.at.a[2];
  const bx = portal.at.b[0];
  const bz = portal.at.b[2];
  const len = Math.hypot(bx - ax, bz - az);
  if (!(len > 1e-6)) return portal.width;
  const ux = (bx - ax) / len;
  const uz = (bz - az) / len;
  const nx = -uz;
  const nz = ux;
  let neg = -Infinity;
  let pos = Infinity;
  for (const box of aabbs) {
    if ((box.maxY ?? 0) < 1.0) continue;
    const dx = Math.max(box.minX - wall.x, 0, wall.x - box.maxX);
    const dz = Math.max(box.minZ - wall.z, 0, wall.z - box.maxZ);
    if (Math.hypot(dx, dz) > 2.5) continue;
    let mn = Infinity;
    let mx = -Infinity;
    for (const [x, z] of [
      [box.minX, box.minZ],
      [box.maxX, box.minZ],
      [box.minX, box.maxZ],
      [box.maxX, box.maxZ],
    ] as const) {
      const n = (x - wall.x) * nx + (z - wall.z) * nz;
      mn = Math.min(mn, n);
      mx = Math.max(mx, n);
    }
    if (mx < -0.01) neg = Math.max(neg, mx);
    else if (mn > 0.01) pos = Math.min(pos, mn);
  }
  const gap = pos - neg;
  if (gap > 0.3 && Number.isFinite(gap)) return Math.min(gap, portal.width);
  log?.(`GAP fallback portal=${portal.door ?? portal.id} width=${portal.width.toFixed(3)}`);
  return portal.width;
}

type Walk = {
  points: Triple[];
  grid: Grid;
  doorId?: string;
  /** 214: a shut door blocks the point route; the walk is to its near side. */
  door?: { id: string; target: { x: number; y: number; z: number } };
  /** 257: open door strips the follower may cross on this walk's 0.25 m grid. */
  passages?: Passage[];
  /** 267: the open door's threading corridor, if the walk crosses one. */
  thread?: DoorThreadGeometry;
};

type UseState = {
  started: number;
  sent: boolean;
  second: boolean;
  secondAt: number;
};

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

/**
 * The rank gate for the door claim: rank 0 passes; rank r passes once it has
 * seen rank r−1 own and then release the key. The hold branches return `pass:false`.
 * @internal Exported for test/bot-brain-team.test.ts.
 * @post The two hold branches are distinct (`prev-never-claimed` and
 *       `prev-not-released`); the returned state carries the seen/wait progress.
 *       A timeout returns `pass:false` and only names the reason for the log.
 * @why The host claim table is cross-process; a position test misfires when the
 *      previous rank walks near the door early (245). 285: a follower must never
 *      cross out of rank on the clock — if the previous rank never claims, the
 *      ordered mission times out loudly rather than the queue silently inverting.
 * @invariant A follower defers to the previous rank via the host claim table
 *            (test: queueGate_defers_until_the_previous_rank_releases).
 * @invariant A follower never crosses on the hold clock
 *            (test: queueGate_holds_instead_of_passing_at_12s).
 */
export function queueGate(
  rank: number,
  prevId: number | undefined,
  owner: number | undefined,
  prevSeen: boolean,
  gateWait: number,
  now: number,
  holdMs: number,
): { pass: boolean; prevSeen: boolean; gateWait: number; timeout?: "prev-never-claimed" | "prev-not-released" } {
  if (rank === 0 || prevId === undefined) return { pass: true, prevSeen, gateWait };
  const seen = prevSeen || owner === prevId;
  const gone = owner === undefined || owner !== prevId;
  if (seen && gone) return { pass: true, prevSeen: seen, gateWait };
  if (!seen && gone && gateWait !== 0 && now - gateWait >= holdMs) {
    return { pass: false, prevSeen: seen, gateWait, timeout: "prev-never-claimed" };
  }
  const waited = gateWait === 0 ? now : gateWait;
  if (now - waited >= holdMs) return { pass: false, prevSeen: seen, gateWait: waited, timeout: "prev-not-released" };
  return { pass: false, prevSeen: seen, gateWait: waited };
}

/**
 * The failed-signature give-up: the same step failing twice at the same place
 * is a dead end.
 * @internal Exported for test/bot-brain-team.test.ts.
 * @post A different signature restarts the count at 1; `giveUp` at 2.
 * @invariant A failed signature gives up after two
 *            (test: failedGiveUp_is_true_on_the_second_identical_signature).
 */
export function failedGiveUp(signature: string, previous: string, count: number): { count: number; giveUp: boolean } {
  const next = signature === previous ? count + 1 : 1;
  return { count: next, giveUp: next >= 2 };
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
 * The walk-leg grid cell for one route: a route with a door portal pays the
 * 0.1 m approach cell; a doorless long walk keeps 0.25.
 * @internal Exported for test/bot-brain-team.test.ts.
 * @post A door on the route → APPROACH_GRID_CELL; otherwise WALK_GRID_CELL.
 * @why 259: the rank-2 crossing steered into wall-27 at 0.25; the door route
 *      needs the finer cell, the doorless walk keeps the cheaper one.
 * @invariant The walk leg grid is 0.1 on a door route and 0.25 otherwise
 *            (test: walkCell_uses_the_approach_cell_on_a_door_route).
 */
export function walkCell(route: { steps: ReadonlyArray<{ portal: { kind: string } }> }): number {
  return route.steps.some((step) => step.portal.kind === "door") ? APPROACH_GRID_CELL : WALK_GRID_CELL;
}

/**
 * Is the active exec a door or outside step that a pickup replan must not
 * abandon?
 * @internal Exported for test/bot-brain-team.test.ts.
 * @post True for a `goToDoor` or a `goTo` with arg `outside`; false otherwise.
 * @why 259 run 29: a teammate's pickup change replaced `goTo:outside` mid-crossing.
 * @invariant A pickup replan is held during a door/outside step
 *            (test: pickupHeld_holds_a_door_or_outside_step).
 */
export function pickupHeld(exec: { kind: string; arg?: string } | undefined): boolean {
  return exec !== undefined && (exec.kind === "goToDoor" || exec.kind === "crossPortal" || (exec.kind === "goTo" && exec.arg === "outside"));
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

/**
 * Is the point capsule-clear of the static scene boxes?
 * @internal Exported for test/nav-stand.test.ts and test/bot-brain-team.test.ts.
 * @post True when no AABB overlaps the pawn capsule at (x, z, y); a box's
 *       missing y bounds use 0/pawnHeight; `clearance` widens the radius.
 * @invariant The s1 default stand is on a step
 *            (test: standFree_rejects_the_s1_step_point).
 * @why 287: the door approach checks the stand at `pawnRadius + walkClearanceM`,
 *      the landing fallback still at the bare radius.
 */
export function standFree(session: BotSession, x: number, z: number, y: number, clearance = 0): boolean {
  const radius = session.world.pawnRadius + clearance;
  return !session.world.aabbs.some((box) =>
    capsuleOverlapsAabb(x, y, z, radius, session.world.pawnHeight, {
      minX: box.minX,
      maxX: box.maxX,
      minY: box.minY ?? 0,
      maxY: box.maxY ?? session.world.pawnHeight,
      minZ: box.minZ,
      maxZ: box.maxZ,
    }),
  );
}

/**
 * The crossing's release marker: `<team's door claim>:done:<rank>`.
 * @internal Exported for test/bot-brain-team.test.ts.
 * @post The key is stable per team + door + rank; the seat that crossed writes
 *       it with `team.doneClaimTtlMs` and the next rank reads the previous one.
 * @why 287: the host claim table survives a step re-creation and a follower that
 *      starts late, where the 285 position check reset (421.7 s -> 27.9 s).
 * @invariant The done claim is per team + door + rank, never the reader's own
 *            (test: done_claim_key_is_per_team_door_rank).
 */
export function doneClaimKey(team: string | undefined, doorId: string, rank: number): string {
  return `door:${team ?? "-"}:${doorId}:done:${rank}`;
}

/**
 * A capsule-free stand on `place`'s landing, stepping 0.2 m from the default
 * door stand toward the leaf until free.
 * @internal Exported for test/nav-stand.test.ts.
 * @post Undefined when the door/scene graph is missing or no side is on the
 *       place; otherwise a capsule-free point on the requested place.
 * @why 261: the s1 default inward stand sits on the first step; the landing is
 *      1.43 m deep and the direct crossing ends on it.
 * @invariant The s1 landing stand is capsule-free
 *            (test: landingStand_returns_a_free_s1_landing).
 */
export function landingStand(session: BotSession, doorId: string, place: string): { x: number; y: number; z: number } | undefined {
  const body = session.world.doorBody(doorId);
  const graph = session.world.sceneGraph();
  if (!body || !graph) return undefined;
  for (const side of ["in", "out"] as const) {
    const stand = doorStand(body, side);
    if (placeAt(graph, stand.x, stand.y, stand.z).id !== place) continue;
    const dx = body.position[0] - stand.x;
    const dz = body.position[2] - stand.z;
    const len = Math.hypot(dx, dz) || 1;
    for (let t = 0; t <= len; t += 0.2) {
      const x = stand.x + (dx / len) * t;
      const z = stand.z + (dz / len) * t;
      if (standFree(session, x, z, stand.y)) return { x, y: stand.y, z };
    }
  }
  return undefined;
}

/**
 * The 269 shut-leaf stand override: a shut door whose named stand is on the far
 * side must be approached from the pawn's side.
 * @internal Exported for test/nav-stand.test.ts.
 * @post undefined (keep the named stand) unless the door is shut, both places
 *       are known and differ, and the re-chosen near stand is on the pawn's
 *       place; otherwise the pawn-side stand.
 * @why 269: the -0-7 step names the hall side while the pawn is outside; the
 *      walk to that stand is planLegs `no-portal` and wedges.
 * @invariant A shut door's stand is on the pawn's side
 *            (test: shutNearStand_picks_the_pawn_side_on_a_shut_door).
 */
export function shutNearStand(
  shut: boolean,
  herePlace: string | undefined,
  standPlace: string | undefined,
  near: { x: number; y: number; z: number } | undefined,
  nearPlace: string | undefined,
): { x: number; y: number; z: number } | undefined {
  if (!shut || herePlace === undefined || standPlace === undefined || standPlace === herePlace) return undefined;
  if (near === undefined || nearPlace !== herePlace) return undefined;
  return near;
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
 * The compiled door wins: a shut leaf gates its portal, locked beats closed.
 * 307: the portal's `door` is the door-SET base id (`…-22`, a locked row); the
 * crossing leaf is `…-22-0`. Reading only the base made every closed-door plan
 * refuse `door-locked` on an arena whose leaves are all unlocked (307-match7).
 */
function doorGate(session: BotSession): (portal: ScenePortal) => Gate {
  return (portal) => {
    if (portal.kind !== "door") return "open";
    const base = portal.door ?? portal.id;
    const door = session.world.door(base) ?? session.world.door(`${base}-0`);
    if (!door) {
      // No door row at all: the leaf governs when the world knows one.
      if (session.world.door(`${base}-0`) !== undefined) return "closed-unlocked";
      return portal.locked === true ? "locked" : "closed-unlocked";
    }
    if (door.open) return "open";
    if (door.locked) return "locked";
    return "closed-unlocked";
  };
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
 * 308: the fixed-target approach stall. The door stand does not move, so the
 * metric is DISTANCE CLOSURE (not path — the wall slide is ~0.3 m/s, a 3 m path
 * floor never trips): the best distance must improve by `improvementM` within
 * `windowMs`.
 * @invariant A stalled approach trips the rule and a closing one does not
 *            (test: approachStalled_fires_when_the_distance_stops_closing).
 */
export function approachStalled(
  samples: readonly { d: number; at: number }[],
  now: number,
  windowMs: number,
  improvementM: number,
): boolean {
  if (samples.length === 0) return false;
  const first = samples[0]!;
  // Within arrival tolerance of the stand: the jamb is the stand point, not a stall.
  if (first.d <= 1) return false;
  if (now - first.at < windowMs) return false;
  const best = Math.min(...samples.map((sample) => sample.d));
  return best > first.d - improvementM;
}

/**
 * 307: the pursuit's no-progress rule on the pawn's PATH/NET ratio. A corner
 * oscillation walks several metres (path) while going nowhere (net), whatever its
 * amplitude — a 6 m-amplitude slide still nets <0.5 of its path; a real approach
 * (however curved) nets most of its path. `samples` is the (x, z, at) window.
 * @post True once the window spans `windowMs`, the path exceeded `minPathM`, and the
 *       net displacement stayed under `ratio` of the path.
 * @invariant A corner slide trips the rule and a straight approach does not
 *            (test: pursuitStalled_fires_on_a_corner_slide).
 */
export function pursuitStalled(
  samples: readonly { x: number; z: number; at: number }[],
  now: number,
  windowMs: number,
  minPathM: number,
  ratio: number,
): boolean {
  if (samples.length < 2) return false;
  const first = samples[0]!;
  if (now - first.at < windowMs) return false;
  let path = 0;
  for (let k = 1; k < samples.length; k += 1) {
    path += Math.hypot(samples[k]!.x - samples[k - 1]!.x, samples[k]!.z - samples[k - 1]!.z);
  }
  const last = samples[samples.length - 1]!;
  const net = Math.hypot(last.x - first.x, last.z - first.z);
  return path > minPathM && net < ratio * path;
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
  let resolvedStand: { x: number; y: number; z: number; yaw: number } | undefined;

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
  let exec: Running | undefined;
  let doorClaim: string | undefined;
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
  let stuckSig = "";
  let stuckRetries = 0;
  let failStreak = 0;
  /** 254: the goal of the last plan; two failed first steps demote it for one plan. */
  let planGoalId: string | undefined;
  let failedGoalId: string | undefined;
  let failedGoalCount = 0;
  let demotedGoal: string | undefined;
  /** 246 instrumentation: the last place the pawn was seen in. */
  let lastPlace: string | undefined;
  /** 246: consecutive identical `failed` steps at the same place (the re-issue guard). */
  let failedSig = "";
  let failedCount = 0;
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

  const beginGoTo = (id: string, place: string, pose: Pose): Running | undefined => {
    const firstWalk = walkToPlace(place, pose);
    if (!firstWalk) return undefined;
    let walked: Walk = firstWalk;
    let phase: "walk" | "use" = "walk";
    let use: UseState | undefined;
    let follow = makeFollow(walked);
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
    let thread = walked.thread ? createDoorThread(walked.thread) : undefined;
    let threadEntered = false;
    let threadTicks = 0;
    // 297: a press that never opens the door (no door frame) used to fail the
    // step after one 1 s window. Re-send the use once before giving up; the
    // retry is logged so a genuinely stuck door stays visible.
    let pressTries = 0;
    const releaseDoor = (): void => {
      if (!doorClaim) return;
      log(`door claim=${doorClaim} owner=${session.world.self()?.id ?? "?"} event=released`);
      session.claims.release(doorClaim);
      doorClaim = undefined;
    };
    return {
      id,
      kind: "goTo",
      arg: place,
      moving: phase === "walk",
      started: clock(),
      onDone() {
        sticky = undefined;
      },
      tick(current, nowTick, now) {
        if (phase === "walk" && !walked.doorId && here() === place) {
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
            const rewalked = walkToPlace(place, current);
            if (rewalked) {
              walked = rewalked;
              follow = makeFollow(rewalked);
              thread = rewalked.thread ? createDoorThread(rewalked.thread) : undefined;
            }
            return "running";
          }
        }
        if (phase === "use" && walked.doorId && use) {
          this.moving = false;
          if (!use.sent) log(`DOOROPEN id=${walked.doorId} at=${current.x.toFixed(2)},${current.z.toFixed(2)} reason=claim ms=0`);
          const status = pressDoor(session, walked.doorId, use, current, now, send, D.movement.useWaitMs, false);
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
          if (here() === place) {
            releaseDoor();
            return "done";
          }
          return "failed";
        }
        return "running";
      },
    };
  };

  /** Keep the fact and the walk on the plan's last point; `planPath` may snap it. */
  const resolveStandGoal = (walked: Walk): void => {
    if (!stand) return;
    const last = walked.points[walked.points.length - 1];
    resolvedStand = last
      ? { x: last[0], y: last[1], z: last[2], yaw: stand.yaw }
      : { x: stand.x, y: stand.y, z: stand.z, yaw: stand.yaw };
  };

  const beginStand = (id: string, key: string, pose: Pose): Running | undefined => {
    if (!stand || stand.key !== key) return undefined;
    // 217: do not converge on one point — each team member takes its own vertex.
    const self1 = session.world.self();
    const team1 = self1 ? session.world.teamOf(self1.id) : undefined;
    const teamIds1 = team1 !== undefined
      ? [...session.world.playerIds()]
          .filter((id) => session.world.teamOf(id) === team1 && id !== opts.operatorId)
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
    let walked = walkToPoint(pose, spread, new Set());
    if (!walked) return undefined;
    // 223: the walk targets the member's own vertex — never the shared point.
    // 228: the ARRIVAL TEST and the STAND fact must be the same reachable point
    // (the 151 invariant above). 223 made the arrival test the spread vertex
    // while `resolvedStand` (the fact) stayed the walk's snapped last point; when
    // `planPath` snaps the vertex, the action finishes 0.35 m from the vertex but
    // the fact (measured at the snap) never latches, so the 1.5 s `threat` tick
    // restarts it (goap-tasks-19: 69 `replan threat` in the 47.63 order, 33-43 s
    // settles; the threat-free 71.31 order settled in 6.7-9.7 s). The seat may
    // stop up to the snap (~1 m) off its vertex; the vertex distinction stands.
    resolveStandGoal(walked);
    let goal = resolvedStand ?? spread;
    // At the goal's XZ but off its floor: no walk can finish here. Fail the
    // start so the brain's fail streak returns the mission instead of spinning.
    const here0 = session.world.self();
    if (here0 && Math.hypot(here0.x - goal.x, here0.z - goal.z) <= D.movement.standToleranceM &&
        Math.abs(here0.y - goal.y) > D.movement.standGoalY) return undefined;
    let follow = makeFollow(walked);
    let use: UseState | undefined;
    let phase: "walk" | "press" | "retry" = "walk";
    let doorId = walked.door?.id;
    let retried = false;
    let stopped = false;
    // 322: the stand approach's hold budget (a stationary teammate near the slot
    // must not freeze it forever).
    let standHoldAt = 0;
    return {
      id,
      kind: "standAt",
      arg: key,
      moving: true,
      started: clock(),
      tick(current, nowTick) {
        if (phase === "press" && doorId) {
          use ??= { started: clock(), sent: false, second: false, secondAt: 0 };
          const status = pressDoor(session, doorId, use, current, clock(), send, D.movement.useWaitMs, false);
          if (status === "failed") return "failed";
          if (status === "done") phase = "retry";
          return "running";
        }
        if (phase === "retry") {
          if (retried) return "failed";
          retried = true;
          walked = walkToPoint(current, spread, new Set());
          if (!walked) return "failed";
          resolveStandGoal(walked);
          // 228: the re-walk may snap elsewhere; the arrival test follows the fact.
          goal = resolvedStand ?? goal;
          follow = makeFollow(walked);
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

  const beginRide = (id: string, arg: string, pose: Pose, byGoal = false): Running | undefined => {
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
    const firstWalk = walkToPoint(pose, landing, new Set());
    if (!firstWalk) return undefined;
    let follow = makeFollow(firstWalk);
    let exitFollow: ReturnType<typeof makeFollow> | undefined;
    let exitDestination = destination;
    return {
      id,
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
            const enterWalk = walkToPoint(current, centre, new Set());
            if (!enterWalk) return "failed";
            follow = makeFollow(enterWalk);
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
          const outWalk = walkToPoint(current, target, new Set());
          if (!outWalk) return "failed";
          exitFollow = makeFollow(outWalk);
          exitDestination = target;
        }
        if (Math.hypot(self.x - exitDestination.x, self.z - exitDestination.z) <= D.movement.rideNearM) return "done";
        const step = exitFollow.step(current, otherPawns(session), nowTick);
        send(step.input);
        return step.status === "stuck" ? "stuck" : "running";
      },
    };
  };

  const beginDoor = (id: string, arg: string, pose: Pose): Running | undefined => {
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
    let stand = chooseStand(doorId, named, pose);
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
        const near = chooseStand(doorId, herePlace, pose);
        const nearPlace = near ? placeAt(graph0, near.x, near.y, near.z).id : undefined;
        const nearStand = shutNearStand(!row0.open, herePlace, standPlace, near, nearPlace);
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
      standFree(session, p.x, p.z, p.y, D.movement.walkClearanceM);
    let standClear = standClearAt(stand);
    let standWhy = "-";
    const graph287 = session.world.sceneGraph();
    if (!standClear && graph287) {
      const landing = landingStand(session, doorId, placeAt(graph287, stand.x, stand.y, stand.z).id);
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
      ? [...session.world.playerIds()].filter((id) => session.world.teamOf(id) === team0 && id !== opts.operatorId).sort((a, b) => a - b)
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
          .filter((id) => session.world.teamOf(id) === team && id !== opts.operatorId)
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
      if (doorClaim !== claimKey) return;
      log(`door claim=${claimKey} owner=${session.world.self()?.id ?? "?"} event=released reason=door-step-done`);
      session.claims.release(claimKey);
      doorClaim = undefined;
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
    let walked = walkToPoint(pose, queue, new Set());
    if (!walked) {
      // 261: the rank-2/3 queue point can be unreachable (run 29/259: rank 3 in
      // a building, rank 2 target-blocked); the 264 live proof is stand-first
      // (the near stand only if the stand itself cannot plan).
      walked = walkToPoint(pose, stand, new Set()) ?? walkToPoint(pose, nearStand, new Set());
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
    let follow = makeFollow(walked);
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
      id,
      kind: "goToDoor",
      arg: arg,
      moving: true,
      started: clock(),
      onDone() {
        sticky = `door:${doorId}`;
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
            const rewalked = walkToPoint(current, target, new Set());
            log(`door noprogress at=${current.x.toFixed(2)},${current.z.toFixed(2)} d=${dNow.toFixed(2)} best=${Math.min(...[dNow]).toFixed(2)} win=${(STALL_WIN_MS / 1000).toFixed(1)}`);
            if (rewalked) {
              walked = rewalked;
              follow = makeFollow(rewalked);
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
          doorClaim = claimKey;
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
          const near = walkToPoint(current, stand, new Set());
          if (!near) {
            doorStep("failed", "step-up", current);
            return "failed";
          }
          follow = makeFollow(near);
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

  /**
   * 327: the CrossPortal macro step — one reservation token covers approach →
   * press → cross → clear, so a capacity-1 door is never shared.
   * @pre The step is forced as the team plan's first step; the token is the
   *      in-process `portalQueue` until the host-authoritative service lands.
   * @post The token is released only after the far place changed and the pawn is
   *       >=1.5 m beyond the aperture; a hard timeout requeues at the back once.
   * @invariant At most one bot in the aperture zone (the token)
   *            (test: portal_queue_grants_one_at_a_time).
   */
  const beginCrossPortal = (id: string, arg: string, pose: Pose): Running | undefined => {
    const cut = arg.indexOf(":");
    const doorId = cut < 0 ? arg : arg.slice(0, cut);
    const farPlace = cut < 0 ? undefined : arg.slice(cut + 1);
    const body = session.world.doorBody(doorId);
    const graph = session.world.sceneGraph();
    const portal = graph?.portals.find((row) => row.kind === "door" && (row.door ?? row.id) === doorId);
    const selfNow = session.world.self();
    if (!body || !graph || !portal || !selfNow) return undefined;
    const here = session.world.placeOf(selfNow)?.id;
    const nearPlace = here === portal.a ? portal.a : here === portal.b ? portal.b : undefined;
    if (nearPlace === undefined) return undefined;
    const farSide = nearPlace === portal.a ? portal.b : portal.a;
    if (farPlace !== undefined && farPlace !== farSide) return undefined;
    const a = portal.at.a;
    const b = portal.at.b;
    const len = Math.hypot(b[0] - a[0], b[2] - a[2]);
    if (!(len > 1e-6)) return undefined;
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
    // Search the aperture centreline from the leaf outward for the first
    // capsule-clear point inside the near place (0.1 m steps, -0.5 → -1.5),
    // then fall back to the thread's enter band.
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
      // 2 m spacing: the plan-time pawn cost is a 0.65 m box, so 1.6 m slots
      // would block each other's walks (the research's 1.2-2 m range, upper end).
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
    if (!threadGeom) return undefined;
    const thread = createDoorThread(threadGeom);
    const selfId = selfNow.id;
    const team = session.world.teamOf?.(selfId);
    let ticket = portalQueue.request(doorId, selfId, 0);
    let waitStart = ticket.granted ? 0 : clock();
    let waitS = 0;
    let phase: "slot" | "align" | "press" | "cross" | "clear" = "slot";
    let follow: ReturnType<typeof makeFollow> | undefined;
    let use: UseState | undefined;
    let requeued = 0;
    let released = false;
    const phaseSeen = new Set<string>();
    const phaseLog = (name: string, extra = ""): void => {
      if (phaseSeen.has(name)) return;
      phaseSeen.add(name);
      log(`CROSS seat=${selfId} door=${doorId} phase=${name}${extra}`);
    };
    const started = clock();
    const release = (): void => {
      if (released) return;
      released = true;
      portalQueue.release(doorId, selfId);
    };
    const planSlot = (from: Pose): void => {
      const w = walkToPoint(from, slotAt(ticket.index), new Set());
      follow = w ? makeFollow(w) : undefined;
    };
    planSlot(pose);
    const requeue = (why: string): void => {
      portalQueue.release(doorId, selfId);
      requeued += 1;
      ticket = portalQueue.request(doorId, selfId, 0);
      phase = "slot";
      const self = session.world.self();
      if (self) planSlot({ x: self.x, y: self.y, z: self.z, vx: 0, vz: 0, yaw: pose.yaw });
      log(`CROSS seat=${selfId} door=${doorId} requeue why=${why} index=${ticket.index} n=${requeued}`);
    };
    log(`CROSS seat=${selfId} door=${doorId} phase=request index=${ticket.index} slot=${slotAt(ticket.index).x.toFixed(2)},${slotAt(ticket.index).z.toFixed(2)} team=${team ?? "-"}`);
    return {
      id,
      kind: "crossPortal",
      arg,
      moving: true,
      started,
      tick(current, tickNo, now) {
        if (requeued > 1) return "failed";
        if (now - started > 30_000) {
          requeue("timeout");
          return requeued > 1 ? "failed" : "running";
        }
        portalQueue.expire(now, D.team.doorClaimTtlMs);
        if (portalQueue.granted(doorId, selfId)) portalQueue.touch(doorId, selfId, now);
        /** Walk to `target`; "arrived" is the arrival, the caller changes phase. */
        const walk = (target: { x: number; y: number; z: number }): TickStatus | "arrived" => {
          if (!follow) {
            const w = walkToPoint(current, target, new Set());
            if (!w) return "failed";
            follow = makeFollow(w);
          }
          const step = follow.step(current, otherPawns(session), tickNo);
          send(step.input);
          if (step.status === "arrived") return "arrived";
          return step.status === "stuck" ? "stuck" : "running";
        };
        if (phase === "slot") {
          if (!portalQueue.granted(doorId, selfId)) {
            const status = walk(slotAt(ticket.index));
            if (status === "failed") return "failed";
            // A stuck slot walk is a mate's plan-time box: hold and re-plan from
            // the current pose next tick (the mate ahead moves when granted).
            if (status === "stuck") follow = undefined;
            this.moving = false;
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
          this.moving = true;
          phaseLog("align", ` at=${align.x.toFixed(2)},${align.z.toFixed(2)}`);
          const status = walk(align);
          if (status === "arrived" && Math.hypot(current.x - align.x, current.z - align.z) <= 0.35) {
            phase = "press";
            use = { started: now, sent: false, second: false, secondAt: 0 };
            return "running";
          }
          if (status === "failed") phaseLog("align-fail");
          if (status === "failed" || status === "stuck") follow = undefined;
          return "running";
        }
        if (phase === "press") {
          this.moving = false;
          phaseLog("press");
          const status = pressDoor(
            session, doorId, use ?? { started: now, sent: false, second: false, secondAt: 0 },
            current, now, send, D.movement.useWaitMs, false,
          );
          if (status === "running") return "running";
          if (status === "failed") {
            requeue("press");
            return "running";
          }
          phase = "cross";
          return "running";
        }
        if (phase === "cross") {
          this.moving = true;
          phaseLog("cross");
          const t = thread.tick({ x: current.x, z: current.z });
          if (t.failed !== undefined) {
            requeue(t.failed);
            return "running";
          }
          if (t.done) {
            phase = "clear";
            follow = undefined;
            return "running";
          }
          if (!t.entered) {
            // 328: the align stopped just outside the thread's 1.5 m enter band
            // (the arrive tolerance). Walk the last stretch toward the leaf
            // instead of idling at zero wish inside the use volume.
            const status = walk(at(-1.0));
            if (status === "failed" || status === "stuck") follow = undefined;
            return "running";
          }
          send({ moveX: t.moveX, moveZ: t.moveZ, yaw: t.yaw });
          return "running";
        }
        this.moving = true;
        const status = walk(clear);
        const crossed = (session.world.placeOf(current)?.id ?? "") !== nearPlace && signed(current.x, current.z) >= 1.5;
        if (status === "arrived" || crossed || status === "failed" || status === "stuck") {
          release();
          log(`CROSS seat=${selfId} door=${doorId} phase=done wait=${waitS.toFixed(2)}s t=${((now - started) / 1000).toFixed(2)}s`);
          return "done";
        }
        return "running";
      },
    };
  };

  const beginUnlock = (id: string, doorId: string, pose: Pose): Running | undefined => {
    const body = session.world.doorBody(doorId);
    if (!body) return undefined;
    const stand = chooseStand(doorId, undefined, pose);
    const face = stand ?? { x: body.position[0], y: pose.y, z: body.position[2] };
    const use: UseState = { started: clock(), sent: false, second: false, secondAt: 0 };
    let armed = false;
    return {
      id,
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
        return pressDoor(session, doorId, use, current, now, send, D.movement.useWaitMs, true);
      },
    };
  };

  const beginPickup = (id: string, pickupId: string, pose: Pose): Running | undefined => {
    const item = session.world.pickupPlacements().find((row) => row.id === pickupId);
    if (!item) return undefined;
    const center = {
      x: (item.minX + item.maxX) / 2,
      y: pose.y,
      z: (item.minZ + item.maxZ) / 2,
    };
    const omit = new Set([pickupBoxSource(pickupId), pickupId]);
    const walked = walkToPoint(pose, center, omit);
    if (!walked) return undefined;
    const last = walked.points[walked.points.length - 1];
    // @why A plan ending below the item's box (or with the feet above its top)
    //      can never take it; fail now instead of pressing under it for 30 s.
    if (last && (last[1] + session.world.pawnHeight < item.minY || last[1] > item.maxY)) {
      log(`pickup: no floor for ${pickupId} (plan ends y=${last[1].toFixed(2)}, item y=${item.minY.toFixed(2)}..${item.maxY.toFixed(2)})`);
      return undefined;
    }
    const follow = makeFollow(walked);
    let waitStart = 0;
    return {
      id,
      kind: "pickup",
      arg: pickupId,
      moving: true,
      started: clock(),
      onDone() {
        collected.add(pickupId);
        sticky = `pickup:${pickupId}`;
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

  const walkToPlace = (place: string, pose: Pose): Walk | undefined => {
    const graph = session.world.sceneGraph();
    if (!graph) return undefined;
    const route = planRoute(graph, pose, place, gate);
    if (!route.ok) return undefined;
    if (route.steps.length > 0 && route.steps.every((step) => step.portal.kind === "elevator")) return undefined;
    const cut = route.steps.findIndex((step) => step.portal.kind === "door" && gate(step.portal) === "closed-unlocked");
    if (cut >= 0) {
      const step = route.steps[cut]!;
      const doorId = step.portal.door ?? step.portal.id;
      const stand = chooseStand(doorId, step.from, pose);
      if (!stand) return undefined;
      const walked = walkToPoint(pose, stand, new Set());
      if (!walked) return undefined;
      return { ...walked, doorId };
    }
    if (route.steps.length === 0) {
      if (here() === place) {
        const points: Triple[] = [[pose.x, pose.y, pose.z]];
        return { points, grid: gridFor(session, graph, points, new Set(), placeY(graph, pose), log) };
      }
      return undefined;
    }
    // 261: the s1 stairwell door's default inward stand is on the first step and
    // the leg path climbs to the portal at.a then back. From the near stand,
    // cross the leaf directly to a landing stand instead.
    const only = route.steps.length === 1 ? route.steps[0] : undefined;
    if (only !== undefined && only.portal.kind === "door" && only.to === place && here() === only.from) {
      const portal = only.portal;
      const near = portal.a === here() ? portal.at.a : portal.at.b;
      const farPlace = portal.a === here() ? portal.b : portal.a;
      if (farPlace === place && Math.hypot(pose.x - near[0], pose.z - near[2]) <= 3) {
        const landing = landingStand(session, portal.door ?? portal.id, place);
        if (landing) {
          log(`STAND door=${portal.door ?? portal.id} at=${near[0].toFixed(2)},${near[2].toFixed(2)} place=${place} stand=${landing.x.toFixed(2)},${landing.z.toFixed(2)} why=landing`);
          const direct: Triple[] = [[pose.x, pose.y, pose.z], [near[0], near[1], near[2]], [landing.x, landing.y, landing.z]];
          const body = session.world.doorBody(portal.door ?? portal.id);
          const thread = body
            ? doorThreadGeometry({
                doorId: portal.door ?? portal.id,
                atA: portal.at.a,
                atB: portal.at.b,
                wall: { x: body.position[0], z: body.position[2] },
                gap: portalGap(session.world.aabbs, portal, { x: body.position[0], z: body.position[2] }, log),
                radius: session.world.pawnRadius,
                from: { x: pose.x, z: pose.z },
              })
            : undefined;
          return { points: direct, grid: gridFor(session, graph, direct, new Set(), placeY(graph, pose), log, APPROACH_GRID_CELL), passages: [], ...(thread ? { thread } : {}) };
        }
      }
    }
    const legs = planLegs(graph, navView(session, new Set()), route, pose, legOpts(session, cache));
    if (!legs.ok) return undefined;
    const points = legs.points.map(triple);
    const passages = route.steps
      .filter((step) => step.portal.kind === "door" && gate(step.portal) === "open")
      .map((step) => {
        const body = session.world.doorBody(step.portal.door ?? step.portal.id);
        const gap = body ? portalGap(session.world.aabbs, step.portal, { x: body.position[0], z: body.position[2] }, log) : step.portal.width;
        return doorPassage(step.portal, session.world.pawnRadius, gap);
      })
      .filter((passage): passage is Passage => passage !== undefined);
    // 267: an open door on the route gets a threading corridor.
    let thread: DoorThreadGeometry | undefined;
    const openDoor = route.steps.find((step) => step.portal.kind === "door" && gate(step.portal) === "open");
    if (openDoor !== undefined) {
      const body = session.world.doorBody(openDoor.portal.door ?? openDoor.portal.id);
      if (body) {
        const gap = portalGap(session.world.aabbs, openDoor.portal, { x: body.position[0], z: body.position[2] }, log);
        thread = doorThreadGeometry({
          doorId: openDoor.portal.door ?? openDoor.portal.id,
          atA: openDoor.portal.at.a,
          atB: openDoor.portal.at.b,
          wall: { x: body.position[0], z: body.position[2] },
          gap,
          radius: session.world.pawnRadius,
          from: { x: pose.x, z: pose.z },
        });
      }
    }
    // 259: the cell is per route — a door route pays the 0.1 m approach cell
    // (the rank-2 steering case at 0.25), a doorless long walk keeps 0.25.
    return { points, grid: gridFor(session, graph, points, new Set(), placeY(graph, pose), log, walkCell(route)), passages, ...(thread ? { thread } : {}) };
  };

  const walkToPoint = (
    pose: Pose,
    target: { x: number; y: number; z: number },
    omit: ReadonlySet<string>,
  ): Walk | undefined => {
    const graph = session.world.sceneGraph();
    if (!graph) return undefined;
    // On a raised surface the last stretch is planned on the pawn's own floor:
    // `planPath` builds its destination grid at the place's base, so a crate-top
    // target (the outside base is 0) would be snapped to the ground and the
    // walk would go down the crate (task 154's pickup fall). Snap the target on
    // the feet-floor grid first; planPath then keeps the local path up there.
    let goal = target;
    if (pose.y > floorBase(graph, pose) + RAISED_EPS && target.y >= pose.y - RAISED_EPS) {
      const grid = gridFor(session, graph, [[pose.x, pose.y, pose.z], [target.x, target.y, target.z]], omit, pose.y, log);
      const snapped = nearestFreeCell(grid, target.x, target.z, 1, pose.y);
      if (snapped) goal = { x: snapped.x, y: pose.y, z: snapped.z };
    }
    // 214: the main nav's `planLegs` may cross a shut-unlocked exit door and
    // return points; the point walk owns the press. Read the place route first:
    // a shut door on it means walk to its near pocket, press, then re-plan.
    const herePlace = placeAt(graph, pose.x, pose.y, pose.z).id;
    const goalPlace = placeAt(graph, goal.x, goal.y, goal.z).id;
    if (goalPlace !== herePlace) {
      const routeCheck = planRoute(graph, pose, goalPlace, gate);
      const shut = routeCheck.ok
        ? routeCheck.steps.find((row) => row.portal.kind === "door" && gate(row.portal) !== "open")
        : undefined;
      if (shut) {
        const near = shut.from === herePlace ? shut.enter : shut.exit;
        const started = clock();
        const toDoor = planPath(graph, pose, { x: near[0], y: near[1], z: near[2] }, gate, {
          view: navView(session, omit),
          cache,
          regions: bakedRegions(session),
          pawns: otherPawns(session),
        });
        if (toDoor.ok) {
          const doorId = shut.portal.door ?? shut.portal.id;
          log(`DOOROPEN id=${doorId} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} reason=route ms=${clock() - started}`);
          const points = toDoor.points.map(triple);
          return {
            points,
            grid: gridFor(session, graph, points, omit, placeY(graph, pose), log),
            door: { id: doorId, target: goal },
          };
        }
      }
    }
    const plan = planPath(graph, pose, goal, gate, {
      view: navView(session, omit),
      cache,
      regions: bakedRegions(session),
      // 324: the plan-time pawn cost — a teammate's cells are blocked.
      pawns: otherPawns(session),
    });
    if (!plan.ok) {
      if (plan.reason === "no-portal") {
        // 214: the exit doors are shut. There is a route: walk to the near side
        // of the first shut-unlocked door on it, press it, then re-plan once.
        const here = placeAt(graph, pose.x, pose.y, pose.z).id;
        const goalPlace = placeAt(graph, goal.x, goal.y, goal.z).id;
        const started = clock();
        const route = planRoute(graph, pose, goalPlace, gate);
        const step = route.ok
          ? route.steps.find((row) => row.portal.kind === "door" && gate(row.portal) !== "open")
          : undefined;
        if (step) {
          const near = step.from === here ? step.enter : step.exit;
          const toDoor = planPath(graph, pose, { x: near[0], y: near[1], z: near[2] }, gate, {
            view: navView(session, omit),
            cache,
            regions: bakedRegions(session),
          });
          if (toDoor.ok) {
            const doorId = step.portal.door ?? step.portal.id;
            log(`DOOROPEN id=${doorId} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} reason=no-portal ms=${clock() - started}`);
            const points = toDoor.points.map(triple);
            return {
              points,
              grid: gridFor(session, graph, points, omit, placeY(graph, pose), log),
              door: { id: doorId, target: goal },
            };
          }
        }
      }
      // 320: a blocked start cell gets ONE de-wedge probe — re-plan from 1.2 m in
      // six directions before declaring it unsatisfiable. (The proto compared the
      // reason to `unsatisfiable`, which is not a `PathReason` here and never
      // fired; the walk's own blocked-start reason is `start-blocked`.)
      if (plan.reason === "start-blocked") {
        for (const [dx, dz] of [[1.2, 0], [-1.2, 0], [0, 1.2], [0, -1.2], [1.2, 1.2], [-1.2, -1.2]]) {
          const alt = planPath(graph, { x: pose.x + dx, y: pose.y, z: pose.z + dz }, goal, gate, {
            view: navView(session, omit),
            cache,
            regions: bakedRegions(session),
            pawns: otherPawns(session),
          });
          if (alt.ok) {
            log(`goto retry at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} from=${(pose.x + dx).toFixed(2)},${(pose.z + dz).toFixed(2)} why=${plan.reason}`);
            const altPoints = alt.points.map(triple);
            return { points: altPoints, grid: gridFor(session, graph, altPoints, omit, placeY(graph, pose), log) };
          }
        }
      }
      log(`no plan: ${plan.reason}`);
      return undefined;
    }
    const points = plan.points.map(triple);
    return { points, grid: gridFor(session, graph, points, omit, placeY(graph, pose), log) };
  };

  /**
   * Walk to a point encoded as `x,z`: cover and retreat share it.
   * @post `done` on arrival within 0.6 m; `stuck` when the follower stalls.
   */
  const beginWalkPoint = (id: string, arg: string, pose: Pose, kind: string): Running | undefined => {
    const [rawX, rawZ] = arg.split(",");
    const x = Number(rawX);
    const z = Number(rawZ);
    if (!Number.isFinite(x) || !Number.isFinite(z)) return undefined;
    const target = { x, y: pose.y, z };
    let walked = walkToPoint(pose, target, new Set());
    if (!walked) return undefined;
    let follow = makeFollow(walked);
    let use: UseState | undefined;
    let phase: "walk" | "press" | "retry" = "walk";
    let doorId = walked.door?.id;
    let retried = false;
    return {
      id,
      kind,
      arg,
      moving: true,
      started: clock(),
      tick(current, nowTick) {
        if (phase === "press" && doorId) {
          use ??= { started: clock(), sent: false, second: false, secondAt: 0 };
          const status = pressDoor(session, doorId, use, current, clock(), send, D.movement.useWaitMs, false);
          if (status === "failed") return "failed";
          if (status === "done") phase = "retry";
          return "running";
        }
        if (phase === "retry") {
          if (retried) return "failed";
          retried = true;
          walked = walkToPoint(current, target, new Set());
          if (!walked) return "failed";
          follow = makeFollow(walked);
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

  /**
   * `seekHealth:<crate>` / `reload:<crate>`: the existing pickup executor, with
   * its own kind so the loop's active-pickup check sees it.
   */
  const beginPickupAs = (kind: string) => (id: string, arg: string, pose: Pose): Running | undefined => {
    const run = beginPickup(id, arg, pose);
    if (run) run.kind = kind;
    return run;
  };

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
  const STEP_BINDERS = new Map<string, StepBinder>([
    ["goTo", beginGoTo],
    ["crossPortal", beginCrossPortal],
    ["standAt", beginStand],
    ["ride", (id, arg, pose) => beginRide(id, arg, pose)],
    ["rideTo", (id, arg, pose) => beginRide(id, arg, pose, true)],
    ["goToDoor", beginDoor],
    ["unlock", beginUnlock],
    ["pickup", beginPickup],
    ["seekHealth", beginPickupAs("seekHealth")],
    ["reload", beginPickupAs("reload")],
    ["takeCover", (id, arg, pose) => beginWalkPoint(id, arg, pose, "takeCover")],
    ["retreat", (id, arg, pose) => beginWalkPoint(id, arg, pose, "retreat")],
    ["returnFire", beginReturnFire],
  ]);
  const begin = (id: string, pose: Pose): Running | undefined => {
    const cut = id.indexOf(":");
    const kind = cut < 0 ? id : id.slice(0, cut);
    const arg = cut < 0 ? "" : id.slice(cut + 1);
    return STEP_BINDERS.get(kind)?.(id, arg, pose);
  };

  const chooseStand = (
    doorId: string,
    want: string | undefined,
    pose: Pose,
  ): { x: number; y: number; z: number } | undefined => {
    const body = session.world.doorBody(doorId);
    const graph = session.world.sceneGraph();
    if (!body || !graph) return undefined;
    let namedBest: { x: number; y: number; z: number } | undefined;
    let namedScore = Infinity;
    let fallback: { x: number; y: number; z: number } | undefined;
    let fallbackScore = Infinity;
    const around = otherPawns(session);
    for (const side of ["in", "out"] as const) {
      const stand = doorStand(body, side);
      const place = placeAt(graph, stand.x, stand.y, stand.z).id;
      const route = planRoute(graph, pose, place, gate);
      if (!route.ok) continue;
      if (route.steps.some((step) => step.portal.kind === "door" && gate(step.portal) !== "open")) continue;
      // 217: a pawn standing on the stand is a blocked door; prefer the free side.
      const nearest = around.reduce(
        (best, pawn) => Math.min(best, Math.hypot(stand.x - pawn.x, stand.z - pawn.z) - (pawn.radius ?? 0.35)),
        Infinity,
      );
      const blocked = nearest < 0.9 ? 8 : 0;
      const score = route.cost + Math.hypot(stand.x - pose.x, stand.z - pose.z) + blocked;
      if (want !== undefined && place === want) {
        // The named side wins even when the other side is nearer (213).
        if (score < namedScore) {
          namedScore = score;
          namedBest = { x: stand.x, y: stand.y, z: stand.z };
        }
      } else if (score < fallbackScore) {
        fallbackScore = score;
        fallback = { x: stand.x, y: stand.y, z: stand.z };
      }
    }
    return namedBest ?? fallback;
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
    if (satisfies(state, goal.want)) return 0;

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
    // 213: a door step owns its door. While it walks to the stand, a door state
    // flip is not a replan cause; otherwise every flip re-issues the step and
    // the bot exits and re-enters the hall (the 15:31 loop).
    // 327: the CrossPortal macro owns the whole traversal; a door/safety/threat
    // tick must never replace it (the token's release-on-clear is the only exit).
    if (reason === "door" && (exec?.kind === "goToDoor" || exec?.kind === "crossPortal" || (exec?.kind === "goTo" && doorClaim !== undefined))) reason = "";
    // 220: the 5 s safety tick must not re-plan a gated follower out of its queue
    // slot; the gate completes on the leader's hand-off, not on a safety tick.
    if (reason === "safety" && (exec?.kind === "goToDoor" || exec?.kind === "crossPortal")) reason = "";
    // 221: the 1.5 s threat tick must not restart the leader's door press/cross;
    // it re-issued DOOROPEN every second and the door never completed (goap-tasks-15).
    if (reason === "threat" && (exec?.kind === "goToDoor" || exec?.kind === "crossPortal" || (exec?.kind === "goTo" && doorClaim !== undefined))) reason = "";
    // 259: a teammate's pickup change must not abandon an active door/outside
    // step (run 29: `replan pickup` replaced `goTo:outside` mid-crossing).
    if (reason === "pickup" && pickupHeld(exec)) {
      log(`PICKUP held id=${exec!.id}`);
      reason = "";
    }
    // The fight owns the loop while `returnFire` runs: only a NEW visible
    // threat id pre-empts it; the same target moving, the 5 s safety tick and
    // door/pickup churn do not (the first run planned 39 targets, 0 shots).
    if (reason && exec?.kind === "returnFire") {
      const threatId = parts.threat === "-" ? "" : parts.threat.split(":")[0];
      const preempt = reason === "threat" && threatId !== "" && threatId !== exec.arg;
      if (!preempt) reason = "";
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
      plan = chooseCombatGoal(state, ladder, actions, groundedCtx, planOpts, (g) => actionsForGoal(g, actions, combat, missionActions, goal.id));
      // A periodic replan gets 250 ms; if that is not enough for a state that
      // exists, retry once at the cold budget before declaring `unsatisfiable`
      // (136).
      if (!plan && reason === "safety") {
        plan = chooseCombatGoal(state, ladder, actions, groundedCtx, (g) => ({
          ...planOpts(g),
          deadlineMs: Math.min(deadline, clock() + D.plan.coldPlanBudgetMs),
        }), (g) => actionsForGoal(g, actions, combat, missionActions, goal.id));
      }
      // 246: a crossing is not immediately re-planned in reverse. If the plan's
      // first step is the door we just came through, drop it and re-plan once;
      // if the door is the only route, give up with code 2 instead of flipping.
      if (crossingGuard(plan?.steps[0], lastDoorDone, clock())) {
        const first = plan!.steps[0]!;
        log(`door re-issue suppressed id=${first} since=${((clock() - lastDoorDone!.at) / 1000).toFixed(1)}s place=${here() ?? "-"}`);
        const withoutDoor = actions.filter((act) => act.id !== first);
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
      exec = undefined;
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
    if (!exec || exec.id !== id) {
      const created = begin(id, pose);
      if (!created) {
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
      failStreak = 0;
      if (created.id.startsWith("takeCover:")) log(`cover start ${created.id}`);
      exec = created;
      log(`start ${id} t=${secs()}s reason=${lastReason}`);
      lastReason = "plan";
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
      finish(exec);
      pending = `${exec.id} finished`;
      plan = undefined;
      exec = undefined;
      stuckCount = 0;
      stuckSig = "";
      stuckRetries = 0;
    } else if (result === "failed") {
      finish(exec, true);
      // 246: a failed step is not re-issued unchanged. The same step failing
      // twice at the same place is a dead end: return code 2 to the caller
      // instead of looping the planner over the same goal.
      const sig = `${exec.id}|${here() ?? "-"}`;
      const failed = failedGiveUp(sig, failedSig, failedCount);
      failedSig = sig;
      failedCount = failed.count;
      if (failed.giveUp) {
        log(`failed: give up id=${exec.id} at=${here() ?? "-"} count=${failed.count}`);
        return 2;
      }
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
        const sig = `${exec.id}|${(Math.round(pose.x * 4) / 4).toFixed(2)}|${(Math.round(pose.z * 4) / 4).toFixed(2)}`;
        const outcome = stuckOutcome(sig, stuckSig, stuckRetries);
        if (outcome.action === "giveup") {
          log(`stuck: no alternate route id=${exec.id} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)}`);
          return 2;
        }
        log(`stuck: avoid id=${exec.id} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} retry=${outcome.retries}`);
        stuckSig = sig;
        stuckRetries = outcome.retries;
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
    if (doorClaim) {
      log(`door claim=${doorClaim} owner=${session.world.self()?.id ?? "?"} event=released reason=mission-end`);
      session.claims.release(doorClaim);
      doorClaim = undefined;
    }
  }
  return 3;

  function makeFollow(walked: Walk): { step(pose: Pose, others: readonly FollowPawn[], nowTick: number): ReturnType<ReturnType<typeof createFollower>["step"]> } {
    return createFollower(walked.points, walked.grid, { radius: session.world.pawnRadius, passages: walked.passages, selfId: session.world.self()?.id });
  }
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
function pressDoor(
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
  send(wishTo(pose, { x: body.position[0], z: body.position[2] }, 0));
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

function pickupTaken(session: BotSession, item: PickupPlacement): boolean {
  if (session.world.pickups().includes(item.id)) return false;
  if (item.kind === "key" && !session.world.keys().includes(item.id)) return false;
  return true;
}

function otherPawns(session: BotSession): FollowPawn[] {
  const radius = session.world.pawnRadius;
  return session.world.others().map((pawn) => ({ id: pawn.id, x: pawn.x, z: pawn.z, radius }));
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

function bakedRegions(session: BotSession): BakedRegionsFile | undefined {
  const read = (session.world as { regions?: () => BakedRegionsFile | undefined }).regions;
  return read ? read() : undefined;
}

function legOpts(session: BotSession, cache: ReturnType<typeof createNavCache>): PlanLegsOptions {
  const regions = bakedRegions(session);
  return regions ? { cache, regions } : { cache };
}

function navView(session: BotSession, omit: ReadonlySet<string>) {
  const bodies = session.world.doors();
  const byId = new Map(bodies.map((door) => [door.id, door]));
  return {
    aabbs: session.world.aabbs.filter((box) => !box.source || !omit.has(box.source)),
    doors: doorList(session).map((door) => {
      const live = byId.get(door.id);
      return live ? { ...door, open: live.open, locked: live.locked } : door;
    }),
    pawnRadius: session.world.pawnRadius,
    pawnHeight: session.world.pawnHeight,
  };
}

function doorList(session: BotSession): Array<{
  id: string;
  model: string;
  position: [number, number, number];
  yaw: number;
  hinge: "left" | "right";
  size: [number, number, number];
  open: boolean;
  locked: boolean;
  key?: string;
}> {
  const out = [];
  for (const state of session.world.doors()) {
    const body = session.world.doorBody(state.id);
    if (!body) continue;
    out.push({
      ...body,
      open: state.open,
      locked: state.locked,
    });
  }
  if (out.length > 0) return out;
  return [];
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

function rideExitTarget(
  session: BotSession,
  shaftPlace: object,
  shaft: string,
  landing: { x: number; y: number; z: number },
  destination: { x: number; y: number; z: number },
  cabY: number,
): { x: number; y: number; z: number } {
  const room = (shaftPlace as { room?: string }).room;
  if (room) {
    for (const state of session.world.doors()) {
      if (!state.id.startsWith(`${room}.`)) continue;
      const body = session.world.doorBody(state.id);
      if (!body) continue;
      for (const side of ["out", "in"] as const) {
        const stand = doorStand(body, side);
        const point = { x: stand.x, y: cabY, z: stand.z };
        const place = session.world.placeOf(point)?.id;
        if (place && place !== shaft) return point;
      }
    }
  }
  // No usable room door: step past the in-cab landing, away from its centre.
  const dx = destination.x - landing.x;
  const dz = destination.z - landing.z;
  const len = Math.hypot(dx, dz);
  if (len > 1e-6) return { x: destination.x + (dx / len) * 2, y: cabY, z: destination.z + (dz / len) * 2 };
  return { x: destination.x, y: cabY, z: destination.z };
}

function cabCentre(polygon: ReadonlyArray<readonly [number, number]>, y: number): { x: number; y: number; z: number } {
  if (polygon.length === 0) return { x: 0, y, z: 0 };
  let x = 0;
  let z = 0;
  for (const point of polygon) {
    x += point[0];
    z += point[1];
  }
  return { x: x / polygon.length, y, z: z / polygon.length };
}

/**
 * Build the walk grid for one planned polyline.
 * @post `radius = pawnRadius + clearance`; a zero clearance reproduces the
 *       pre-281 grid exactly and the trace names the margin.
 * @internal Exported for test/bot-grid-cell.test.ts.
 * @why 281: the pursuit/point walks pay the 6 cm margin; the door/pickup
 *      approaches stay at 0 so the narrow leaf strip is not narrowed.
 * @invariant The grid radius carries the walk clearance and the trace names it
 *            (test: walk_clearance_widens_the_grid_radius).
 */
export function gridFor(
  session: BotSession,
  graph: SceneGraph,
  points: readonly Triple[],
  omit: ReadonlySet<string>,
  baseY: number,
  trace?: (line: string) => void,
  cell: number = APPROACH_GRID_CELL,
  clearance = 0,
): Grid {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const point of points) {
    if (point[0] < minX) minX = point[0];
    if (point[0] > maxX) maxX = point[0];
    if (point[2] < minZ) minZ = point[2];
    if (point[2] > maxZ) maxZ = point[2];
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    maxX = 1;
    minZ = 0;
    maxZ = 1;
  }
  const pad = 3;
  const area = { minX: minX - pad, maxX: maxX + pad, minZ: minZ - pad, maxZ: maxZ + pad };
  const view = navView(session, omit);
  const shut = new Set<string>();
  for (const door of view.doors) if (!door.open) shut.add(door.id);
  // 204: same cab fix as outsideGridFor — see the comment there.
  const cabs = session.world.cabs?.() ?? [];
  const started = Date.now();
  const grid = buildGrid(area, navBoxes(view, graph, shut, cabs), {
    cell,
    radius: view.pawnRadius + clearance,
    height: view.pawnHeight,
    baseY,
  });
  trace?.(`GRID cell=${cell} w=${grid.w} h=${grid.h} ms=${Date.now() - started} margin=${clearance}`);
  return grid;
}

function placeY(graph: SceneGraph, pose: Pose): number {
  // @why The grid must start on the pawn's feet, not the place's base: a
  //      crate-top pickup solved from the outside base (0) walks off the crate.
  return Math.max(floorBase(graph, pose), pose.y);
}

function floorBase(graph: SceneGraph, pose: Pose): number {
  const place = placeAt(graph, pose.x, pose.y, pose.z);
  return place.kind === "outside" ? 0 : place.y;
}

/**
 * The nearest free grid cell within `metres` of (x, z), for a feet-floor plan.
 * Cells on the given floor win over nearer cells on a step above/below, so a
 * crate-top pickup does not target the top of a higher step it cannot climb.
 * @internal Exported for test/bot-brain-team.test.ts.
 * @invariant A blocked start cell is de-wedged to the nearest free cell
 *            (test: nearestFreeCell_leaves_a_blocked_start_cell).
 */
export function nearestFreeCell(grid: Grid, x: number, z: number, metres: number, floorY?: number): { x: number; z: number } | undefined {
  const reach = Math.ceil(metres / grid.cell);
  const ci = Math.floor((x - grid.minX) / grid.cell);
  const cj = Math.floor((z - grid.minZ) / grid.cell);
  let best: { x: number; z: number; d: number; rank: number } | undefined;
  for (let j = cj - reach; j <= cj + reach; j += 1) {
    for (let i = ci - reach; i <= ci + reach; i += 1) {
      if (i < 0 || j < 0 || i >= grid.w || j >= grid.h) continue;
      if ((grid.blocked[j * grid.w + i] ?? 1) !== 0) continue;
      const px = grid.minX + (i + 0.5) * grid.cell;
      const pz = grid.minZ + (j + 0.5) * grid.cell;
      const d = Math.hypot(px - x, pz - z);
      if (d > metres) continue;
      const rank = floorY === undefined || Math.abs((grid.floor[j * grid.w + i] ?? 0) - floorY) <= RAISED_EPS ? 0 : 1;
      if (!best || rank < best.rank || (rank === best.rank && d < best.d)) best = { x: px, z: pz, d, rank };
    }
  }
  return best ? { x: best.x, z: best.z } : undefined;
}

function triple(point: Triple | { x: number; y: number; z: number }): Triple {
  if (Array.isArray(point)) return [point[0], point[1], point[2]];
  return [point.x, point.y, point.z];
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
export const THREAD_LOOKAHEAD = 0.4;
/** 267: the input scale cap — 0.27 × MOVE_SPEED 5 = 1.35 m/s (review §2.2). */
export const THREAD_SPEED_SCALE = 0.27;
/** 267: enter the thread within this distance of the wall plane. */
export const THREAD_ENTER_M = 1.5;
/** 267: exit once this far past the wall plane (the leaf). */
export const THREAD_EXIT_M = 0.25;
/** 267: re-thread attempts before the thread fails (no point nav). */
export const THREAD_MAX_RETHREAD = 3;
/** 267: a corridor narrower than this half-width is not traversable. */
export const THREAD_MIN_HALF = 0.025;

/** 267: a door-threading corridor derived from the aperture geometry. */
export type DoorThreadGeometry = {
  doorId: string;
  /** The clear wall gap at the portal line (min with the portal width). */
  gap: number;
  /** The free half-width `(gap - 2·radius)/2 - 0.005` (the 5 mm inset). */
  half: number;
  ax: number;
  az: number;
  ux: number;
  uz: number;
  nx: number;
  nz: number;
  wallX: number;
  wallZ: number;
  /** +1 when the crossing runs along +u; -1 along -u. */
  side: 1 | -1;
};

/**
 * 267: build the corridor from the portal `at` line and the wall gap.
 * @internal Exported for test/bot-brain-team.test.ts and the matrix probe.
 * @post The half-width is `(gap - 2·radius)/2 - 0.005`; undefined when it is
 *       ≤ THREAD_MIN_HALF (a too-narrow door is
 *       not traversable; the caller fails the route once, no point nav).
 * @why 267's live root cause: the aperture needs a centerline controller, not
 *      the follower's 1.2 m pure pursuit.
 * @invariant The thread enters and exits on the wall-plane progress
 *            (test: doorThreadGeometry_enters_and_exits_the_wall_plane).
 */
export function doorThreadGeometry(args: {
  doorId: string;
  atA: readonly [number, number, number];
  atB: readonly [number, number, number];
  wall: { x: number; z: number };
  gap: number;
  radius: number;
  from: { x: number; z: number };
}): DoorThreadGeometry | undefined {
  const dx = args.atB[0] - args.atA[0];
  const dz = args.atB[2] - args.atA[2];
  const len = Math.hypot(dx, dz);
  if (!(len > 1e-6)) return undefined;
  const ux = dx / len;
  const uz = dz / len;
  const half = (args.gap - 2 * args.radius) / 2 - 0.005;
  if (!(half > THREAD_MIN_HALF)) return undefined;
  const side: 1 | -1 = (args.from.x - args.wall.x) * ux + (args.from.z - args.wall.z) * uz <= 0 ? 1 : -1;
  return {
    doorId: args.doorId,
    gap: args.gap,
    half,
    ax: args.atA[0],
    az: args.atA[2],
    ux,
    uz,
    nx: -uz,
    nz: ux,
    wallX: args.wall.x,
    wallZ: args.wall.z,
    side,
  };
}

/** 267: one thread tick. */
export type DoorThreadStep = {
  entered: boolean;
  done: boolean;
  failed?: string;
  moveX: number;
  moveZ: number;
  yaw: number;
  lat: number;
  strafe: number;
  scale: number;
  rethread: number;
};

/**
 * 267: the thread controller. `tick` is called at the brain's input cadence; it
 * returns the wish (centerline lookahead + the lateral correction the lookahead
 * encodes), the lateral error, and the re-thread count.
 * @internal Exported for test/bot-brain-team.test.ts and the matrix probe.
 * @post No side probes/slide/avoid: the corridor is the plan. A stall (no
 *       wall-plane progress for 20 ticks) backs off 0.5 m and re-threads; after
 *       THREAD_MAX_RETHREAD it fails, never falls back to point nav.
 * @invariant The thread enters and exits on the wall-plane progress
 *            (test: doorThreadGeometry_enters_and_exits_the_wall_plane).
 */
export function createDoorThread(g: DoorThreadGeometry): { tick(pose: { x: number; z: number }): DoorThreadStep } {
  let entered = false;
  let done = false;
  let rethreads = 0;
  let stallTicks = 0;
  let backoffTicks = 0;
  let lastSigned = Infinity;
  const signedOf = (p: { x: number; z: number }): number => ((p.x - g.wallX) * g.ux + (p.z - g.wallZ) * g.uz) * g.side;
  const idle: DoorThreadStep = { entered: false, done: false, moveX: 0, moveZ: 0, yaw: 0, lat: 0, strafe: 0, scale: THREAD_SPEED_SCALE, rethread: 0 };
  return {
    tick(pose) {
      if (done) return { ...idle, entered: true, done: true, rethread: rethreads };
      const signed = signedOf(pose);
      const dx = pose.x - g.ax;
      const dz = pose.z - g.az;
      const along = dx * g.ux + dz * g.uz;
      const lat = dx * g.nx + dz * g.nz;
      if (!entered) {
        if (!(signed <= 0 && signed > -THREAD_ENTER_M)) return idle;
        entered = true;
        lastSigned = signed;
      }
      if (signed > THREAD_EXIT_M) {
        done = true;
        return { ...idle, entered: true, done: true, rethread: rethreads };
      }
      // Progress toward the wall plane; a stall backs off and re-threads.
      if (signed < lastSigned - 0.01) {
        lastSigned = signed;
        stallTicks = 0;
      } else if (backoffTicks === 0) {
        stallTicks += 1;
        if (stallTicks > 20) {
          if (rethreads >= THREAD_MAX_RETHREAD) {
            return { ...idle, entered: true, failed: `stalled at ${signed.toFixed(2)}`, rethread: rethreads };
          }
          rethreads += 1;
          backoffTicks = 10;
          stallTicks = 0;
          lastSigned = Infinity;
        }
      }
      let targetAlong: number;
      if (backoffTicks > 0) {
        backoffTicks -= 1;
        targetAlong = along - g.side * 0.5;
      } else {
        targetAlong = along + g.side * THREAD_LOOKAHEAD;
      }
      const tx = g.ax + g.ux * targetAlong;
      const tz = g.az + g.uz * targetAlong;
      const ex = tx - pose.x;
      const ez = tz - pose.z;
      const len = Math.hypot(ex, ez);
      if (!(len > 1e-6)) return { ...idle, entered: true, rethread: rethreads };
      const scale = THREAD_SPEED_SCALE;
      const moveX = (ex / len) * scale;
      const moveZ = (ez / len) * scale;
      return {
        entered: true,
        done: false,
        moveX,
        moveZ,
        yaw: Math.atan2(moveX, moveZ),
        lat,
        strafe: moveX * g.nx + moveZ * g.nz,
        scale,
        rethread: rethreads,
      };
    },
  };
}
