/**
 * Task 332 R4 — the planner layer: plan choice, budgets, the per-goal heuristic and the cold retry.
 *
 * The mission's plan choice: the goal ladder (policy), the budgeted GOAP search, the per-goal action
 * set/heuristic and the 246 crossing-guard re-plan. It has no nav/follower knowledge.
 */
// ARCHITECTURE: the plan-choice owner: the budget from the replan reason (the threat/safety/cold
//   caps), the plan deadline, the per-goal heuristic/action-set composition and the highest-priority
//   plan (chooseCombatGoal); the crossing-guard re-plan drops one first-step id; it owns no goal
//   vocabulary (policy.ts) and no nav/step state.
// Wiring: brain.ts builds a PlanRequest after the sense's state and the policy's ladder inputs;
//   planner calls the policy's combatGoalsFor/combatActionsFor/chooseCombatGoal and the shared
//   estimateSeconds; the brain wires the 246 crossing guard/team pin around the returned plan.
// Order: budget -> ladder/actions -> per-goal planOpts -> chooseCombatGoal -> the safety cold retry
//   (one hoisted cold deadline) -> the crossing-guard re-plan (replanWithout: a fresh guard deadline
//   at its call time and the three filtered sets).
// Invariants: no nav/door/route selection here (the 246 guard is the brain's wiring); the plan
//   deadline never exceeds the mission deadline; the safety cold retry shares one deadline across its
//   goals; each action set (union/mission/combat) is filtered from itself; no Date.now/Math.random;
//   the plan cache stays in the brain's mission loop.
import type { BrainOptions } from "../brain.js";
import type { BotCtx } from "../../../../src/shared/bots/actions.js";
import { estimateSeconds } from "../../../../src/shared/bots/actions.js";
import type { Action, Goal, Plan, PlanOptions, WorldState } from "../../../../src/shared/bots/goap.js";
import type { Stand } from "../../../../src/shared/nav/stand.js";
import type { BotSession } from "../connection.js";
import type { BrainDoctrine, BrainPolicy, HpClock } from "../brain-json.js";
import { chooseCombatGoal, combatActionsFor, combatGoalsFor, combatHeuristic } from "./policy.js";

/**
 * The per-goal action set: a `threatDown` goal plans with the combat set alone;
 * the mission goal uses its own grounding; any other goal uses the ladder union.
 * @internal Exported for test/bot-plan-seams.test.ts.
 * @post A combat goal gets `combat`; the mission goal gets `missionActions`; any
 *       other goal gets `actions` (the defaults keep the pure-test call small).
 * @post `missionId` defaults to the goal's own id (the pure-test call); the brain passes
 *       the mission goal's id, so a non-mission goal asking for that id still gets the union.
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

/** The inputs one plan choice reads; the brain's mission loop owns the plan cache/replan reason. */
export type PlanRequest = {
  session: BotSession;
  state: WorldState;
  goal: Goal;
  target: number | undefined;
  enemies: ReadonlySet<number> | undefined;
  policy: BrainPolicy | undefined;
  hpClock: HpClock;
  options: BrainOptions;
  doctrine: BrainDoctrine;
  deadline: number;
  clock: () => number;
  log: (line: string) => void;
  ctx: BotCtx;
  placements: ReturnType<BotSession["world"]["pickupPlacements"]>;
  stand: Stand | undefined;
  actions: readonly Action<BotCtx>[];
  missionActions: readonly Action<BotCtx>[];
  blockedActions: ReadonlySet<string>;
  excludedGoal: string | undefined;
  reason: string;
};

/** The planner's result: the chosen plan, the attempted goal and the 246 crossing-guard re-plan closure. */
export type PlanChoice = {
  plan: Plan | undefined;
  attemptedGoal: string | undefined;
  /** The 246 crossing-guard re-plan: the same ladder/budget, minus the just-crossed door action. */
  replanWithout: (first: string) => Plan | undefined;
};

/**
 * R4 — choose the mission plan (the ladder, the budget, the per-goal heuristic, the cold retry).
 * @invariant The plan cache and the team door pin/crossing guard stay in the brain entry; the planner
 *            only chooses the plan (test: brain_split_keeps_the_loop_and_the_team_pin_in_the_brain).
 * @invariant The crossing-guard re-plan computes its own deadline at its call time
 *            (test: r5_370_guard_gets_a_fresh_deadline).
 * @invariant The safety cold retry shares one hoisted deadline across its goals
 *            (test: r5_370_cold_retry_uses_one_deadline).
 * @invariant The guard's mission and combat sets are filtered from their own sets
 *            (test: r5_370_replan_filters_the_three_sets).
 * @see PlanChoice
 */
export function choosePlan(req: PlanRequest): PlanChoice {
  const { session, state, goal, ctx, log, clock, options } = req;
  const budgetMs = options.planMs ?? (req.reason === "threat" ? req.doctrine.plan.threatPlanBudgetMs : req.reason === "safety" ? req.doctrine.plan.planBudgetMs : req.doctrine.plan.coldPlanBudgetMs);
  const planDeadline = Math.min(req.deadline, clock() + budgetMs);
  const vocab = {
    clock: req.hpClock, now: clock(), target: req.target, enemies: req.enemies, ctx, policy: req.policy, onNote: log,
  };
  const ladder = combatGoalsFor(session, state, goal, vocab).filter((g) => g.id !== req.excludedGoal);
  const combat = combatActionsFor(session, vocab);
  const availableActions = req.blockedActions.size === 0 ? req.actions : req.actions.filter((act) => !req.blockedActions.has(act.id));
  const availableMission = req.blockedActions.size === 0 ? req.missionActions : req.missionActions.filter((act) => !req.blockedActions.has(act.id));
  log(`plan ladder target=${req.target ?? "-"} combat=${combat.length} goals=${ladder.map((g) => `${g.id}@${g.priority(state)}`).join(",")}`);
  let attemptedGoal: string | undefined;
  const planOpts = (g: Goal, deadlineMs: number = planDeadline): PlanOptions => {
    attemptedGoal = g.id;
    const estimate = estimateSeconds(g, ctx, req.placements, req.stand);
    return {
      minCost: ctx.minActionS,
      heuristic: heuristicFor(g, estimate, combat, ctx),
      deadlineMs,
      now: () => clock(),
      ...(options.maxExpand !== undefined ? { maxExpand: options.maxExpand } : {}),
      ...(options.maxEvaluations !== undefined ? { maxEvaluations: options.maxEvaluations } : {}),
    };
  };
  log("plan start");
  let plan = chooseCombatGoal(state, ladder, availableActions, ctx, planOpts, (g) => actionsForGoal(g, availableActions, combat, availableMission, goal.id));
  if (!plan && req.reason === "safety") {
    // R5 369 (#2): one cold-retry deadline for the whole ladder; the per-goal clock()
    // would let the total cold retry run coldBudget x goals.
    const coldDeadline = Math.min(req.deadline, clock() + req.doctrine.plan.coldPlanBudgetMs);
    plan = chooseCombatGoal(state, ladder, availableActions, ctx, (g) => planOpts(g, coldDeadline), (g) => actionsForGoal(g, availableActions, combat, availableMission, goal.id));
  }
  const choice: PlanChoice = {
    plan,
    attemptedGoal,
    replanWithout: (first: string): Plan | undefined => {
      // R5 369 (#1): a fresh guard deadline at the closure's call time; the initial
      // planDeadline may already be consumed by the initial plan (the guard then saw
      // now >= planDeadline at its first goal and gave up: "door: give up after crossing").
      const guardDeadline = Math.min(req.deadline, clock() + budgetMs);
      // R5 369 (#4): filter the first id from each real set; the mission set is not the union.
      const withoutDoor = availableActions.filter((act) => act.id !== first);
      const combatWithoutFirst = combat.filter((act) => act.id !== first);
      const missionWithoutFirst = availableMission.filter((act) => act.id !== first);
      const next = chooseCombatGoal(state, ladder, withoutDoor, ctx, (g) => planOpts(g, guardDeadline), (g) => actionsForGoal(g, withoutDoor, combatWithoutFirst, missionWithoutFirst, goal.id));
      choice.attemptedGoal = attemptedGoal;
      return next;
    },
  };
  return choice;
}
