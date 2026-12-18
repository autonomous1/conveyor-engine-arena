// Task 369 — the planner correctness POC (the code review's #1/#2/#4): the
// replanWithout fresh deadline, the hoisted cold-retry deadline and the
// mission/combat action-set filtering. The source checks are the fail-first on
// the 368 base (the planner still passes the initial planDeadline, recomputes
// the cold deadline per goal and reuses the union as the mission set).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Action, Goal } from "../src/shared/bots/goap.ts";
import type { BotCtx } from "../src/shared/bots/actions.ts";
import { actionsForGoal } from "../packages/bot-client/src/brain.ts";

const PLANNER = readFileSync(new URL("../packages/bot-client/proto/brain/planner.ts", import.meta.url), "utf8");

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
