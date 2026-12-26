// Task 369/370 — the planner correctness POC (the code review's #1/#2/#4): the
// replanWithout fresh deadline, the hoisted cold-retry deadline and the
// mission/combat action-set filtering. The source checks now read the src
// planner; the behavioral choosePlan tests drive it with a stubbed policy/session.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Action, Goal, WorldState } from "../src/shared/bots/goap.ts";
import type { BotCtx } from "../src/shared/bots/actions.ts";
import type { SceneGraph } from "../src/shared/scene-graph.ts";
import type { BotSession } from "../packages/bot-client/src/connection.ts";
import { DEFAULT_DOCTRINE, type BrainDoctrine, type BrainPolicy } from "../packages/bot-client/src/brain-json.ts";
import { reach } from "../src/shared/bots/goals.ts";
import { buildWorldState } from "../src/shared/bots/state.ts";
import { actionsForGoal } from "../packages/bot-client/src/brain.ts";
import { choosePlan, type PlanRequest } from "../packages/bot-client/src/brain/planner.ts";

const PLANNER = readFileSync(new URL("../packages/bot-client/src/brain/planner.ts", import.meta.url), "utf8");

test("r5_369_replanWithout_gets_a_fresh_deadline", () => {
  // The crossing-guard re-plan computes its own deadline at the closure's call time.
  assert.match(
    PLANNER,
    /replanWithout:[\s\S]*?const guardDeadline = Math\.min\(req\.deadline, clock\(\) \+ budgetMs\);/,
    "the guard deadline is not recomputed at the closure's call time",
  );
  assert.match(PLANNER, /chooseCombatGoal\(state, ladder, withoutDoor, ctx, \(g\) => planOpts\(g, guardDeadline\)/, "the guard does not pass the fresh deadline");
  assert.doesNotMatch(PLANNER, /chooseCombatGoal\(state, ladder, withoutDoor, ctx, planOpts,/, "the guard still passes the initial planOpts");
});

test("r5_369_cold_retry_hoists_one_deadline", () => {
  assert.match(
    PLANNER,
    /const coldDeadline = Math\.min\(req\.deadline, clock\(\) \+ req\.doctrine\.plan\.coldPlanBudgetMs\);/,
    "the cold deadline is not hoisted once before the retry",
  );
  assert.match(PLANNER, /planOpts\(g, coldDeadline\)/, "the cold retry does not use the hoisted deadline");
  assert.doesNotMatch(
    PLANNER,
    /deadlineMs: Math\.min\(req\.deadline, clock\(\) \+ req\.doctrine\.plan\.coldPlanBudgetMs\)/,
    "the cold deadline is still recomputed per goal",
  );
});

test("r5_369_replanWithout_filters_the_three_action_sets", () => {
  assert.match(PLANNER, /const combatWithoutFirst = combat\.filter\(\(act\) => act\.id !== first\);/, "the combat set is not filtered");
  assert.match(PLANNER, /const missionWithoutFirst = availableMission\.filter\(\(act\) => act\.id !== first\);/, "the mission set is not filtered");
  assert.match(
    PLANNER,
    /actionsForGoal\(g, withoutDoor, combatWithoutFirst, missionWithoutFirst, goal\.id\)/,
    "the per-goal set composition still reuses the union as the mission set",
  );
  assert.doesNotMatch(PLANNER, /actionsForGoal\(g, withoutDoor, combat, withoutDoor, goal\.id\)/, "the old mission/combat reuse remains");
});

test("r5_369_actionsForGoal_notes_the_mission_default", () => {
  assert.match(PLANNER, /missionId[^\n]*default|default[^\n]*missionId/i, "the actionsForGoal missionId default is undocumented");
});

test("r5_369_actionsForGoal_keeps_the_mission_and_combat_sets", () => {
  const shared: Action<BotCtx>[] = [{ id: "goTo:b", pre: {}, eff: { at: "b" }, cost: 1 }];
  const combat: Action<BotCtx>[] = [{ id: "fire", pre: {}, eff: { threatDown: true }, cost: 1 }];
  const mission: Action<BotCtx>[] = [{ id: "goTo:c", pre: {}, eff: { at: "c" }, cost: 1 }];
  const missionGoal: Goal = { id: "reach:b", want: { at: "b" }, priority: () => 1 };
  const assault: Goal = { id: "attack", want: { threatDown: true }, priority: () => 1 };
  const other: Goal = { id: "other", want: { hpHigh: true }, priority: () => 1 };
  assert.strictEqual(actionsForGoal(missionGoal, shared, combat, mission, missionGoal.id), mission);
  // The default missionId is the goal's own id (the pure-test call).
  assert.strictEqual(actionsForGoal(missionGoal, shared, combat, mission), mission);
  assert.strictEqual(actionsForGoal(assault, shared, combat, mission, missionGoal.id), combat);
  assert.strictEqual(actionsForGoal(other, shared, combat, mission, missionGoal.id), shared);
  assert.strictEqual(actionsForGoal(missionGoal, shared, combat, mission, "reach:other"), shared);
});

// ---- Task 370: the behavioral choosePlan tests (the stubbed policy/session) ----

const MISSION_GOAL: Goal = reach("b");
const STATE = buildWorldState({ at: "a", pickups: [], doors: [] });

const STUB_SESSION = {
  world: {
    self: () => ({ id: 1, x: 0, y: 0, z: 0, yaw: 0 }),
    others: () => [{ id: 7, x: 5, y: 0, z: 0, yaw: 0 }],
    playerIds: () => new Set([7]),
    health: () => ({ hp: 100, dead: false }),
    healthOf: () => ({ hp: 100, dead: false }),
    aabbs: [],
    pickups: () => [],
    spatialDag: () => undefined,
      sceneGraph: () => undefined,
    pickupPlacements: () => [],
    placeOf: () => ({ id: "a", kind: "room" }),
    weapon: () => "",
    ammo: () => 0,
    doors: () => [],
    door: () => undefined,
  },
} as unknown as BotSession;

const STUB_GRAPH = {
  placeById: new Map([["a", { id: "a" }], ["b", { id: "b" }], ["c", { id: "c" }]]),
  portals: [],
} as unknown as SceneGraph;

function stubCtx(advance?: () => void): BotCtx {
  return {
    graph: STUB_GRAPH,
    routeCost: () => {
      advance?.();
      return 5;
    },
    routeBound: () => 5,
    minActionS: 0.5,
    compiles: 0,
  };
}

const act = (id: string, eff: WorldState, cost = 1): Action<BotCtx> => ({ id, pre: {}, eff, cost });

const MISSION_POLICY: BrainPolicy = {
  params: {},
  facts: {},
  actions: [],
  goals: [{ id: "mission", insert: "mission", want: {}, priority: 100 }],
  orders: {},
};

const ASSAULT_POLICY: BrainPolicy = {
  params: {},
  facts: {},
  actions: [{ id: "hit", exec: "goTo", bind: "named", eff: { threatDown: true }, cost: 1 }],
  goals: [
    { id: "assault", want: { threatDown: true }, priority: 200 },
    { id: "mission", insert: "mission", want: {}, priority: 100 },
  ],
  orders: {},
};

const COLD_POLICY: BrainPolicy = {
  params: {},
  facts: {},
  actions: [],
  goals: [
    { id: "far", want: { at: "c" }, priority: 200 },
    { id: "mission", insert: "mission", want: {}, priority: 100 },
  ],
  orders: {},
};

function request(overrides: Partial<PlanRequest> & {
  policy: BrainPolicy;
  actions: Action<BotCtx>[];
  missionActions: Action<BotCtx>[];
}): PlanRequest {
  return {
    session: STUB_SESSION,
    state: STATE,
    goal: MISSION_GOAL,
    target: undefined,
    enemies: new Set(),
    hpClock: { hp: 100, at: 0 },
    options: {},
    doctrine: DEFAULT_DOCTRINE,
    deadline: 100_000,
    clock: () => 0,
    log: () => {},
    ctx: stubCtx(),
    placements: [],
    stand: undefined,
    blockedActions: new Set(),
    excludedGoal: undefined,
    reason: "initial",
    ...overrides,
  };
}

test("r5_370_guard_gets_a_fresh_deadline", () => {
  let now = 0;
  const choice = choosePlan(request({
    policy: MISSION_POLICY,
    actions: [act("goTo:7", { at: "b" }), act("goTo:8", { at: "b" })],
    missionActions: [act("goTo:7", { at: "b" }), act("goTo:8", { at: "b" })],
    clock: () => now,
    options: { planMs: 600 },
  }));
  assert.deepEqual(choice.plan?.steps, ["goTo:7"]);
  // The initial plan's 600 ms deadline is consumed by the time the guard re-plans.
  now = 700;
  const replan = choice.replanWithout("goTo:7");
  assert.ok(replan, "the guard re-plan must get a fresh deadline at its call time");
  assert.deepEqual(replan.steps, ["goTo:8"]);
});

test("r5_370_replan_filters_the_three_sets", () => {
  const hit = act("goTo:7", { threatDown: true });
  const mission = act("goTo:8", { at: "b" });
  const unionOnly = act("goTo:9", { at: "b" }, 0.5);
  const choice = choosePlan(request({
    policy: ASSAULT_POLICY,
    actions: [hit, mission, unionOnly],
    missionActions: [mission],
    target: 7,
  }));
  assert.deepEqual(choice.plan?.steps, ["goTo:7"]);
  const replan = choice.replanWithout("goTo:7");
  assert.ok(replan, "the replan must plan the mission alternative");
  assert.deepEqual(replan.steps, ["goTo:8"], "the first action is filtered from the combat and mission sets");
});

test("r5_370_cold_retry_uses_one_deadline", () => {
  let now = 0;
  let calls = 0;
  const doctrine: BrainDoctrine = {
    ...DEFAULT_DOCTRINE,
    plan: { ...DEFAULT_DOCTRINE.plan, coldPlanBudgetMs: 30 },
  };
  const choice = choosePlan(request({
    policy: COLD_POLICY,
    actions: [act("goTo:8", { at: "b" })],
    missionActions: [act("goTo:8", { at: "b" })],
    clock: () => now,
    ctx: stubCtx(() => {
      calls += 1;
      now += 50;
    }),
    options: { planMs: 1 },
    reason: "safety",
    doctrine,
  }));
  assert.equal(calls, 2, "the cold retry must stop at its one deadline before a second goal's plan");
  assert.equal(choice.plan, undefined);
});
