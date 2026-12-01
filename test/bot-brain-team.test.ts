import assert from "node:assert/strict";
import { test } from "node:test";
import {
  crossingArm,
  crossingGuard,
  failedGiveUp,
  pickupHeld,
  queueGate,
  slideYaw,
  walkCell,
  type DoorDone,
} from "../packages/bot-client/src/brain.ts";
import type { BotSession } from "../packages/bot-client/src/connection.ts";

type Box = { minX: number; maxX: number; minY: number; maxY: number; minZ: number; maxZ: number };

function sessionWith(boxes: readonly Box[], radius = 0.45, height = 1.8): BotSession {
  return { world: { aabbs: boxes, pawnRadius: radius, pawnHeight: height } } as unknown as BotSession;
}

const AT = { x: 0, y: 0, z: 0 };
const RING: Box[] = [
  { minX: -2, maxX: 2, minY: 0, maxY: 2, minZ: 1, maxZ: 2 },
  { minX: -2, maxX: 2, minY: 0, maxY: 2, minZ: -2, maxZ: -1 },
  { minX: 1, maxX: 2, minY: 0, maxY: 2, minZ: -2, maxZ: 2 },
  { minX: -2, maxX: -1, minY: 0, maxY: 2, minZ: -2, maxZ: 2 },
];

test("slideYaw_turns_away_from_a_wall_box", () => {
  assert.notEqual(slideYaw(sessionWith([RING[0]!]), AT, 0, 1.2), 0);
});

test("slideYaw_keeps_a_clear_yaw", () => {
  assert.equal(slideYaw(sessionWith([]), AT, 0, 1.2), 0);
});

test("slideYaw_keeps_a_cornered_yaw", () => {
  assert.equal(slideYaw(sessionWith(RING), AT, 0, 1.2), 0);
});

test("queueGate_defers_until_the_previous_rank_releases", () => {
  const defer = queueGate(1, 7, 7, false, 0, 1_000);
  assert.equal(defer.pass, false);
  assert.equal(defer.prevSeen, true);
  const after = queueGate(1, 7, undefined, defer.prevSeen, defer.gateWait, 2_000);
  assert.equal(after.pass, true);
  assert.equal(after.timeout, undefined);
});

test("queueGate_times_out_at_12s", () => {
  const neverClaimed = queueGate(1, 7, undefined, false, 1_000, 13_000);
  assert.equal(neverClaimed.pass, true);
  assert.equal(neverClaimed.timeout, "prev-never-claimed");
  const notReleased = queueGate(1, 7, 7, true, 1_000, 13_000);
  assert.equal(notReleased.pass, true);
  assert.equal(notReleased.timeout, "prev-not-released");
});

test("failedGiveUp_is_true_on_the_second_identical_signature", () => {
  const first = failedGiveUp("a|p", "", 0);
  assert.equal(first.count, 1);
  assert.equal(first.giveUp, false);
  const second = failedGiveUp("a|p", "a|p", first.count);
  assert.equal(second.count, 2);
  assert.equal(second.giveUp, true);
  const different = failedGiveUp("b|p", "a|p", 2);
  assert.equal(different.count, 1);
  assert.equal(different.giveUp, false);
});

test("crossingGuard_suppresses_the_reverse_step_within_10s", () => {
  const done: DoorDone = { id: "d1", at: 1_000, place: "hall" };
  assert.equal(crossingGuard("goToDoor:d1:outside", done, 5_000), true);
  assert.equal(crossingGuard("goToDoor:d1:outside", done, 12_000), false);
  assert.equal(crossingGuard("goToDoor:d2:outside", done, 5_000), false);
  assert.equal(crossingGuard(undefined, done, 5_000), false);
});

test("walkCell_uses_the_approach_cell_on_a_door_route", () => {
  assert.equal(walkCell({ steps: [{ portal: { kind: "door" } }] }), 0.1);
  assert.equal(walkCell({ steps: [] }), 0.25);
});

test("pickupHeld_holds_a_door_or_outside_step", () => {
  assert.equal(pickupHeld({ kind: "goToDoor", arg: "d:near" }), true);
  assert.equal(pickupHeld({ kind: "goTo", arg: "outside" }), true);
  assert.equal(pickupHeld({ kind: "goTo", arg: "hall" }), false);
  assert.equal(pickupHeld({ kind: "pickup", arg: "item" }), false);
  assert.equal(pickupHeld(undefined), false);
});

test("crossingArm_returns_the_pending_door_only_on_a_place_change", () => {
  const pending: DoorDone = { id: "d1", at: 1_000, place: "hall" };
  assert.deepEqual(crossingArm(pending, "outside"), pending);
  assert.equal(crossingArm(pending, "hall"), undefined);
  assert.equal(crossingArm(undefined, "outside"), undefined);
});
