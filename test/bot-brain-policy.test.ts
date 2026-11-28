import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  DEFAULT_BRAIN_PATH,
  evaluate,
  loadBrain,
  mergePolicy,
  policyActions,
  policyOrder,
  type BrainPolicy,
  type PolicyObservation,
} from "../packages/bot-client/src/brain-json.ts";

const good = {
  params: { a: 1 },
  facts: { f: true },
  actions: [{ id: "x", exec: "pickup", bind: "healthCrate", cost: 1 }],
  goals: [{ id: "g", want: { f: true }, priority: 1 }],
  orders: {},
};
const clone = (over: (b: typeof good) => void): unknown => {
  const b = JSON.parse(JSON.stringify(good)) as typeof good;
  over(b);
  return b;
};

test("evaluator_whitelist_and_validation", () => {
  // The pure interpreter: vars, comparisons, boolean/numeric ops, if.
  assert.equal(evaluate({ "<=": [{ var: "hp" }, { var: "p.hpWounded" }] }, { hp: 40, p: { hpWounded: 50 } }), true);
  assert.equal(evaluate({ "<=": [{ var: "hp" }, { var: "p.hpWounded" }] }, { hp: 60, p: { hpWounded: 50 } }), false);
  assert.equal(evaluate({ and: [true, { ">": [3, 2] }] }, {}), true);
  assert.equal(evaluate({ if: [false, 1, 2] }, {}), 2);
  assert.equal(evaluate({ min: [4, 2] }, {}), 2);
  // No eval/Function in the module.
  const source = readFileSync("packages/bot-client/src/brain-json.ts", "utf8");
  assert.equal(/eval\(|new Function/.test(source), false, "the evaluator must be a pure interpreter");

  // The load-time validation matrix: every case names its JSON path.
  const cases: Array<{ name: string; raw: unknown; path: string }> = [
    { name: "unknown-op", raw: clone((b) => { (b.facts as Record<string, unknown>).f = { bogus: [1] }; }), path: "policy.facts.f" },
    { name: "unknown-var", raw: clone((b) => { (b.facts as Record<string, unknown>).f = { var: "x.hp" }; }), path: "policy.facts.f" },
    { name: "depth-9", raw: clone((b) => {
      let e: unknown = true;
      for (let i = 0; i < 9; i += 1) e = { if: [true, e, false] };
      (b.facts as Record<string, unknown>).f = e;
    }), path: "policy.facts.f" },
    { name: "nodes-over-64", raw: clone((b) => {
      const args: unknown[] = [];
      for (let i = 0; i < 70; i += 1) args.push(true);
      (b.facts as Record<string, unknown>).f = { and: args };
    }), path: "policy.facts.f" },
    { name: "non-finite-literal", raw: clone((b) => { (b.actions[0] as Record<string, unknown>).cost = Infinity; }), path: "policy.actions[0].cost" },
    { name: "unknown-exec", raw: clone((b) => { (b.actions[0] as Record<string, unknown>).exec = "dance"; }), path: "policy.actions[0].exec" },
    { name: "goal-fact-unproduced", raw: clone((b) => { b.goals[0]!.want = { unicorn: true } as never; }), path: "policy.goals[0].want.unicorn" },
    { name: "bare-string-cost", raw: clone((b) => { (b.actions[0] as Record<string, unknown>).cost = "eight"; }), path: "policy.actions[0].cost" },
  ];
  for (const one of cases) {
    assert.throws(() => mergePolicy(one.raw), new RegExp(one.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), one.name);
  }
  assert.ok(mergePolicy(good), "a valid policy loads");
});

test("load_brain_accepts_the_policy_tier", () => {
  const brain = loadBrain(DEFAULT_BRAIN_PATH);
  assert.ok(brain.policy, "brains/soldier-default.json carries a policy");
  const count = (p: BrainPolicy) => ({
    params: Object.keys(p.params).length,
    facts: Object.keys(p.facts).length,
    actions: p.actions.length,
    goals: p.goals.length,
    orders: Object.keys(p.orders).length,
  });
  assert.deepEqual(count(brain.policy!), { params: 15, facts: 15, actions: 7, goals: 6, orders: 3 });
});

test("policy_grounds_the_same_actions", () => {
  const policy = mergePolicy({
    params: { minM: 0.5, walkMps: 4 },
    facts: {},
    actions: [{ id: "seekHealth:$crate", exec: "seekHealth", bind: "healthCrate", pre: { hpWounded: true, avail: "$crate", at: "$place" }, eff: { hpHigh: true, used: "$crate" }, cost: { "/": [{ max: [{ var: "p.minM" }, { var: "routeM" }] }, { var: "p.walkMps" }] } }],
    goals: [{ id: "heal", want: { hpHigh: true }, priority: 80 }],
    orders: { assault: { id: "assault:$target", want: { threatDown: true }, priority: 60 } },
  });
  const obs: PolicyObservation = {
    vars: { hp: 40 },
    healthCrates: [{ id: "crate-a", place: "hall", straight: 3 }, { id: "crate-b", place: "outside", straight: 9 }],
    ammoCrates: [],
  };
  const before = JSON.stringify(policy);
  const first = policyActions(policy, obs, {} as never);
  const second = policyActions(policy, obs, {} as never);
  assert.deepEqual(first.map((a) => a.id), ["seekHealth:crate-a", "seekHealth:crate-b"]);
  assert.notEqual(first[0], second[0], "each grounding makes fresh actions");
  assert.equal(JSON.stringify(policy), before, "grounding never mutates a template");
  assert.deepEqual(first[0]!.pre, { hpWounded: true, "avail:crate-a": true, at: "hall" });
  assert.deepEqual(first[0]!.eff, { hpHigh: true, "avail:crate-a": false });
  // A cost expression reads the live route (routeM) and the params.
  assert.equal((first[0]!.cost as (s: { at: string }, c: unknown) => number)({ at: "hall" }, { routeCost: () => 8 }), 2);
  // The verb order substitutes $target into the id and want.
  const order = policyOrder(policy, "assault", { target: 7 });
  assert.equal(order.id, "assault:7");
  assert.deepEqual(order.want, { threatDown: true });
  assert.equal(order.priority(), 60);
  assert.throws(() => policyOrder(policy, "nope"), /orders: no "nope" order/);
});
