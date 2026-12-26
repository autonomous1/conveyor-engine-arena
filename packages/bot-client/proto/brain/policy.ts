/**
 * Task 332 R4 — the policy layer: the mission's policy -> GOAP adapter.
 *
 * The policy's facts, actions, goals and combat goal choice, read from the
 * P1 policy tier (brain-json.ts). The JSON schema/resolver/evaluator stays in
 * brain-json.ts; this module only adapts the mission to the shared GOAP seam.
 */
// ARCHITECTURE: the policy -> GOAP adapter: the combat facts/actions/goals from the policy's
//   templates, the highest-priority goal that plans, the combat floor heuristic and the GOAP
//   satisfies check; it consumes sense.ts and brain-json.ts, and never owns nav/step state.
// Wiring: brain.ts builds the VocabularyInput and calls combatFactsFor/combatActionsFor/
//   combatGoalsFor/chooseCombatGoal; the planner uses combatHeuristic/satisfies; the
//   brain's groundMission call passes the R5 371 operatorId.
// Order: observe (sense) -> combatFactsFor/combatActionsFor/combatGoalsFor -> chooseCombatGoal
//   (the planner's PlanRequest) -> the planner.
// Invariants: the policy tier is required (no silent hard-coded vocabulary); the JSON contract
//   stays brain-json.ts; the combat goal ranking is priority then array order (chooseGoal's tie
//   rule); the team pad point excludes the operator (as teamCentroid does); no nav/step state
//   and no date/random call.
import type { BotCtx } from "../../../../src/shared/bots/actions.js";
import { goTo, groundActions, pickup, placeOfPickup } from "../../../../src/shared/bots/actions.js";
import type { Action, Fact, Goal, Plan, PlanOptions, WorldState } from "../../../../src/shared/bots/goap.js";
import { plan } from "../../../../src/shared/bots/goap.js";
import { reach } from "../../../../src/shared/bots/goals.js";
import type { PortalPreference } from "../../../../src/shared/nav/route.js";
import type { Stand } from "../../../../src/shared/nav/stand.js";
import type { SceneGraph, ScenePortal } from "../../../../src/shared/scene-graph.js";
import { canonPlace } from "../brain.js";
import type { BotSession } from "../connection.js";
import type { BrainDoctrine, BrainPolicy, HpClock } from "../brain-json.js";
import { policyActions, policyFacts, policyGoals } from "../brain-json.js";
import { observe } from "./sense.js";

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

/** Whether the world state satisfies every wanted fact in `want`. */
export function satisfies(state: WorldState, want: WorldState): boolean {
  for (const key in want) if ((state[key] ?? false) !== want[key]) return false;
  return true;
}


/** The inputs of one mission grounding (the shared action templates + the place/stand preference). */
export type GroundMissionInput = {
  session: BotSession;
  graph: SceneGraph;
  goal: Goal;
  placements: ReturnType<BotSession["world"]["pickupPlacements"]>;
  stand: Stand | undefined;
  doctrine: BrainDoctrine;
  log: (line: string) => void;
  /** R5 371: the operator's pawn id (excluded from the team pad point, as teamCentroid excludes it). */
  operatorId?: number;
};

/**
 * R4 — the mission's grounded action sets.
 * @post The union (the mission, the ladder wants and the health crates) and the mission's own
 *       set, both with the shared primary standAt and the shared alternative standAlt; the
 *       holding pickup, the unlocked-door actions and the ammo-pickup drop are applied.
 * @see groundActions
 */
export function groundMission(input: GroundMissionInput): { actions: Action<BotCtx>[]; missionActions: Action<BotCtx>[]; doorAdded: number } {
  const { session, graph, goal, placements, stand, doctrine: D, log, operatorId } = input;
  const teamPadPoint = (): { x: number; z: number } | undefined => {
    const selfP = session.world.self();
    if (selfP === undefined) return undefined;
    const teamP = session.world.teamOf(selfP.id);
    const mates = teamP === undefined
      ? [selfP]
      // R5 371: the operator is not a formation mate (the code review's #10; teamCentroid already excludes it).
      : [selfP, ...session.world.others()].filter((pawn) => session.world.teamOf(pawn.id) === teamP && pawn.id !== operatorId);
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
      doorState: (id: string | undefined) => {
        if (id === undefined) return undefined;
        const leaf = session.world.door(id) ? id : session.world.door(`${id}-0`) ? `${id}-0` : id;
        const row = session.world.door(leaf);
        if (row === undefined) return undefined;
        if (row.locked) return "locked" as const;
        return row.open ? "open" as const : "closed" as const;
      },
    };
  log(`POR ${graph.portals.filter((portal) => portal.kind === "door").slice(0, 10).map((portal) => `${portal.door ?? portal.id}:${portal.a}/${portal.b}`).join(" ")}`);
  const groundGoalsNow = (): Goal[] => {
    const goals: Goal[] = [goal];
    if (stand) goals.push(reach(stand.place));
    const ladderWants: WorldState[] = [{ hpHigh: true }, { inCover: true }, { threatDown: true }];
    for (const want of ladderWants) {
      goals.push({ id: `ground:${Object.keys(want)[0]}`, want, priority: () => 0 });
    }
    const available = new Set(session.world.pickups());
    for (const item of session.world.pickupPlacements()) {
      if ((item.kind !== "health" && item.kind !== "ammo") || !available.has(item.id)) continue;
      goals.push({ id: `ground:crate:${item.id}`, want: { at: placeOfPickup(graph, item) }, priority: () => 0 });
    }
    return goals;
  };
  let actions = groundActions(graph, placements, groundGoalsNow(), stand, portalPrefer, D.plan.altStandPenaltyM);
  let missionActions = groundActions(graph, placements, [goal], stand, portalPrefer, D.plan.altStandPenaltyM);
  const addBoth = (act: Action<BotCtx>): void => {
    if (!actions.some((row) => row.id === act.id)) actions.push(act);
    if (!missionActions.some((row) => row.id === act.id)) missionActions.push(act);
  };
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
  // 446/447: the live DoorState lock only for the outside hall door (the 419
  // press opens a shut leaf the graph still shows locked); the inner doors keep
  // the graph lock so the 416 safety's inner goToDoor is not filtered.
  const outsideHallLocked = (portal: ScenePortal): boolean => {
    const id = portal.door ?? portal.id;
    const live = session.world.door(id);
    return live ? live.locked === true : portal.locked === true;
  };
  const lockedDoors = new Set(
    graph.portals
      .filter((portal) => {
        if (portal.kind !== "door") return false;
        const outside = canonPlace(portal.a) === "outside" || canonPlace(portal.b) === "outside";
        return outside ? outsideHallLocked(portal) : portal.locked === true;
      })
      .map((portal) => portal.door ?? portal.id),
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
  if (goal.want.hasAmmo === true && !Object.keys(goal.want).some((k) => k.startsWith("holding:"))) {
    const ammoIds = new Set(placements.filter((item) => item.kind === "ammo").map((item) => item.id));
    const before = actions.length;
    actions = actions.filter((act) => !(act.id.startsWith("pickup:") && ammoIds.has(act.id.slice("pickup:".length))));
    if (before !== actions.length) log(`ground drop-ammo-pickups=${before - actions.length}`);
  }
  return { actions, missionActions, doorAdded };
}
