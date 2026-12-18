import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { plan, type Action, type Goal, type WorldState } from "../src/shared/bots/goap.ts";
import type { BotCtx } from "../src/shared/bots/actions.ts";
import { actionsForGoal, heuristicFor } from "../packages/bot-client/src/brain.ts";
import { DEFAULT_DOCTRINE } from "../packages/bot-client/src/brain-json.ts";

const BRAIN = readFileSync(new URL("../packages/bot-client/src/brain.ts", import.meta.url), "utf8");
const STEPS = readFileSync(new URL("../packages/bot-client/src/brain/steps.ts", import.meta.url), "utf8");

const SHARED: Action<BotCtx>[] = [{ id: "goTo:b", pre: {}, eff: { at: "b" }, cost: 1 }];
const COMBAT: Action<BotCtx>[] = [{ id: "fire", pre: {}, eff: { threatDown: true }, cost: 2 }];
const CTX = {} as BotCtx;
const MISSION: Goal = { id: "reach:b", want: { at: "b" }, priority: () => 3 };
const ASSAULT: Goal = { id: "attack", want: { threatDown: true }, priority: () => 3 };

test("plan_step_map_covers_every_kind", () => {
  const block = /const STEP_BINDERS = new Map<string, StepBinder>\(\[([\s\S]*?)\]\);/.exec(STEPS);
  assert.ok(block, "STEP_BINDERS is missing");
  const kinds = [...block[1]!.matchAll(/\["([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(kinds, ["goTo", "crossPortal", "standAt", "standAlt", "ride", "rideTo", "goToDoor", "unlock", "pickup", "seekHealth", "reload", "takeCover", "retreat", "returnFire"]);
  // The wrapper is one parse + one optional lookup: an unknown kind returns undefined.
  assert.match(STEPS, /STEP_BINDERS\.get\(kind\)\?\.\(id, arg, pose\)/, "begin does not use the typed map");
  assert.ok(!/if \(kind === "/.test(STEPS), "the begin if-chain is still present");
  assert.match(BRAIN, /exec\.kind === "pickup"/, "the pickup read is not kind-based");
  assert.match(BRAIN, /exec\.kind === "seekHealth"/, "the seekHealth kind is not read");
  assert.match(BRAIN, /exec\.kind === "reload"/, "the reload kind is not read");
  assert.ok(!/exec\.id\.startsWith\("pickup:"\)/.test(BRAIN), "the pickup id is still parsed");
});

test("warm_plan_budget_is_600ms", () => {
  // 236 P0: the budgets moved from brain.ts's constants into the doctrine. The
  // test keeps its name (the `warm_plan_budget_is_600ms` @invariant reference).
  assert.equal(DEFAULT_DOCTRINE.plan.planBudgetMs, 600);
  assert.equal(DEFAULT_DOCTRINE.plan.coldPlanBudgetMs, 4_000);
  // A 300 ms warm plan: 250 ms expires after h(start); 600 ms fits (the budget math).
  const run = (deadlineMs: number) => {
    let clock = 0;
    let calls = 0;
    const heuristic = () => {
      if (calls++ === 0) clock += 300;
      return 1;
    };
    return plan(
      { at: "a" },
      { id: "g", want: { at: "b" }, priority: () => 1 },
      [{ id: "go", pre: {}, eff: { at: "b" }, cost: 1 }],
      undefined,
      { minCost: 0.5, heuristic, deadlineMs, now: () => clock },
    );
  };
  assert.equal(run(250), undefined);
  assert.ok(run(600));
});

test("mission_goal_uses_the_shared_heuristic", () => {
  const estimate = () => 7;
  assert.strictEqual(actionsForGoal(MISSION, SHARED, COMBAT), SHARED);
  assert.strictEqual(heuristicFor(MISSION, estimate, COMBAT, CTX), estimate);
});

test("combat_goal_keeps_the_combat_set", () => {
  const estimate = () => 1;
  assert.strictEqual(actionsForGoal(ASSAULT, SHARED, COMBAT), COMBAT);
  const heuristic = heuristicFor(ASSAULT, estimate, COMBAT, CTX);
  assert.equal(heuristic({} as WorldState), 2);
});

// Task 369 — the actionsForGoal missionId default: the mission set is selected by
// the explicit mission id (the brain always passes it) and by the goal's own id
// (the pure-test call); any other goal uses the union.
test("mission_goal_uses_the_explicit_mission_id", () => {
  const MISSION_ACTIONS = [{ id: "goTo:c", pre: {}, eff: { at: "c" }, cost: 1 }] as Action<BotCtx>[];
  assert.strictEqual(actionsForGoal(MISSION, SHARED, COMBAT, MISSION_ACTIONS, MISSION.id), MISSION_ACTIONS);
  assert.strictEqual(actionsForGoal(MISSION, SHARED, COMBAT, MISSION_ACTIONS, "reach:other"), SHARED);
});
