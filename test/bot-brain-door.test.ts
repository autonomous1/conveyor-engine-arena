import assert from "node:assert/strict";
import test from "node:test";
import { approachStalled, pursuitStalled, runAttack } from "../packages/bot-client/src/brain.ts";
import type { BotSession } from "../packages/bot-client/src/connection.ts";

test("pursuitStalled_fires_on_a_corner_slide", () => {
  // 6 s of oscillation between two wall faces: 18 m walked, 0 m net.
  const samples = [0, 3, 0, 3, 0, 3, 0].map((x, index) => ({ x, z: 0, at: index * 1_000 }));
  assert.equal(pursuitStalled(samples, 6_000, 6_000, 3, 0.5), true);
});

test("pursuitStalled_does_not_fire_on_a_straight_approach", () => {
  const samples = [0, 1, 2, 3, 4, 5, 6].map((x, index) => ({ x, z: 0, at: index * 1_000 }));
  assert.equal(pursuitStalled(samples, 6_000, 6_000, 3, 0.5), false, "the net is the whole path");
  // A curved but progressing approach still nets most of its path.
  const curve = [0, 1, 2, 3, 4].map((x, index) => ({ x, z: Math.sin(index) * 0.5, at: index * 1_000 }));
  assert.equal(pursuitStalled(curve, 4_000, 6_000, 3, 0.5), false);
});

test("pursuitStalled_needs_the_window_and_the_path", () => {
  const samples = [0, 3, 0, 3].map((x, index) => ({ x, z: 0, at: index * 1_000 }));
  assert.equal(pursuitStalled(samples, 3_000, 6_000, 3, 0.5), false, "the window has not elapsed");
  assert.equal(pursuitStalled([], 6_000, 6_000, 3, 0.5), false);
  assert.equal(pursuitStalled([{ x: 0, z: 0, at: 0 }], 6_000, 6_000, 3, 0.5), false);
  // A 2 m wiggle is under the 3 m path floor.
  assert.equal(pursuitStalled([{ x: 0, z: 0, at: 0 }, { x: 1, z: 0, at: 3_000 }, { x: 0, z: 0, at: 6_000 }], 6_000, 6_000, 3, 0.5), false);
});

test("approachStalled_fires_when_the_distance_stops_closing", () => {
  assert.equal(approachStalled([{ d: 5, at: 0 }, { d: 4.9, at: 6_000 }], 6_000, 6_000, 0.5), true);
  assert.equal(approachStalled([{ d: 5, at: 0 }, { d: 3, at: 6_000 }], 6_000, 6_000, 0.5), false, "2 m closed");
  assert.equal(approachStalled([], 6_000, 6_000, 0.5), false);
  assert.equal(approachStalled([{ d: 5, at: 0 }, { d: 4.9, at: 3_000 }], 3_000, 6_000, 0.5), false, "the window has not elapsed");
  // At the stand already: the jamb is not a stall.
  assert.equal(approachStalled([{ d: 0.8, at: 0 }, { d: 0.8, at: 6_000 }], 6_000, 6_000, 0.5), false);
});

/** A session stub for the 305 no-fire guard: one self (1), one roster pawn (2). */
function guardSession(): { session: BotSession; logs: string[] } {
  const logs: string[] = [];
  const session = {
    world: {
      self: () => ({ id: 1, x: 0, y: 0, z: 0, yaw: 0 }),
      others: () => [{ id: 2, x: 5, y: 0, z: 0, yaw: 0 }],
      playerIds: () => new Set([1, 2]),
      teamOf: (id: number) => (id === 2 ? "b" : "a"),
      weapon: () => "laser",
      ammo: () => 10,
      healthOf: () => ({ hp: 100, dead: false }),
      health: () => ({ hp: 100, dead: false }),
      spatialDag: () => undefined,
    },
  } as unknown as BotSession;
  return { session, logs };
}

test("the_305_no_fire_set_is_the_self_and_the_operator", async () => {
  const { session, logs } = guardSession();
  const code = await runAttack(session, 2, { operatorId: 2, log: (line) => logs.push(line) });
  assert.equal(code, 2);
  assert.deepEqual(logs, ["attack: refused why=operator"]);
  // A self-target is still refused.
  const selfHit = await runAttack(session, 1, { log: (line) => logs.push(line) });
  assert.equal(selfHit, 2);
  assert.match(logs.at(-1)!, /attack: refused why=self/);
});

test("a_roster_foe_is_not_refused_by_the_old_player_guard", async () => {
  // 305: the old `playerIds().has(target)` guard refused every roster pawn (the
  // host's players frame is the whole roster). The foe now reaches the planner
  // (the stub has no DAG, so it stops at no_dag — not at `refused`).
  const { session, logs } = guardSession();
  const code = await runAttack(session, 2, { enemies: new Set([2]), log: (line) => logs.push(line) });
  assert.equal(code, 2);
  assert.equal(logs.includes("attack: refused"), false, logs.join("\n"));
  assert.match(logs.join("\n"), /attack: no_dag/);
});
