import assert from "node:assert/strict";
import test from "node:test";
import type { DagScan } from "../packages/bot-client/src/nav/dag-sensor.ts";
import { createGapPlanner } from "../packages/bot-client/src/nav/gap.ts";

/** A minimal sensor scan: only the fields the 412 planner reads. */
function scan(free: DagScan["free"], goalRelative = 0, goalClearM?: number): DagScan {
  return { free, goalRelative, goalClearM } as unknown as DagScan;
}

/** One free interval (the sensor's DagGap shape). */
function gap(from: number, to: number, widthM: number): DagScan["free"][number] {
  return { from, to, centre: (from + to) / 2, widthM, minDistM: 8, boundaryM: 8 };
}

const POSE = { x: 0, y: 0, z: 0, yaw: 0 };
const GOAL = { x: 0, z: 5 };

test("the 412 gap planner arrives inside arriveM at rest", () => {
  const plan = createGapPlanner().plan(scan([gap(-0.4, 0.4, 2)], 0), POSE, { x: 0, z: 0.1 }, [], { speedMps: 0 });
  assert.equal(plan.status, "arrived");
  assert.equal(plan.speedScale, 0);
  assert.equal(plan.moveX, 0);
  assert.equal(plan.moveZ, 0);
});

test("the 412 gap planner reports the 405 token wait without moving", () => {
  const plan = createGapPlanner().plan(scan([gap(-0.4, 0.4, 2)], 0), POSE, GOAL, [], { tokenWait: true });
  assert.equal(plan.status, "token-wait");
  assert.equal(plan.reason, "405-token");
  assert.equal(plan.speedScale, 0);
});

test("the 412 gap planner steers into the gap that contains the goal", () => {
  const plan = createGapPlanner().plan(scan([gap(-0.6, 0.6, 2)], 0.1), POSE, GOAL);
  assert.equal(plan.status, "go");
  assert.ok(plan.speedScale > 0);
  assert.ok(plan.moveZ > 0);
  assert.ok(Math.abs(plan.yaw - 0.1) < 1e-6);
});

test("the 412 gap planner reports no-gap when every gap is too narrow", () => {
  const plan = createGapPlanner().plan(scan([gap(-0.2, 0.2, 0.4)], 0), POSE, GOAL);
  assert.equal(plan.status, "no-gap");
  assert.equal(plan.speedScale, 0);
  assert.match(plan.reason, /no gap >= 0\.85m/);
});

test("the 416 start-blocked escapeNow takes the shared wedge first", () => {
  const plan = createGapPlanner({
    escape: () => ({ ok: true, target: { x: 1, z: 0 }, points: [[0, 0, 0], [1, 0, 0]], clear: { x: 1, z: 0 }, placeId: "hall", maxM: 2 }),
  }).plan(scan([gap(-0.6, 0.6, 2)], 0), POSE, GOAL, [], { escapeNow: true });
  assert.equal(plan.status, "go");
  assert.ok(plan.wedge?.ok);
  assert.match(plan.reason, /wedge ok to=1\.00,0\.00/);
  assert.equal(plan.targetHeading, Math.PI / 2);
});
