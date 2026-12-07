import assert from "node:assert/strict";
import { test } from "node:test";
import { buildGrid } from "../src/shared/nav/grid.ts";
import {
  clampClearEnd,
  createDoorThread,
  doneClaimKey,
  crossingArm,
  crossingGuard,
  doorThreadGeometry,
  failedGiveUp,
  nearestFreeCell,
  pickupHeld,
  queueGate,
  slideYaw,
  standFree,
  walkCell,
  type DoorDone,
} from "../packages/bot-client/src/brain.ts";
import type { BotSession } from "../packages/bot-client/src/connection.ts";
import { DEFAULT_DOCTRINE } from "../packages/bot-client/src/brain-json.ts";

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
  assert.notEqual(slideYaw(sessionWith([RING[0]!]), AT, 0, 1.2, DEFAULT_DOCTRINE.attack.slideOffsetsRad), 0);
});

test("slideYaw_keeps_a_clear_yaw", () => {
  assert.equal(slideYaw(sessionWith([]), AT, 0, 1.2, DEFAULT_DOCTRINE.attack.slideOffsetsRad), 0);
});

test("slideYaw_keeps_a_cornered_yaw", () => {
  assert.equal(slideYaw(sessionWith(RING), AT, 0, 1.2, DEFAULT_DOCTRINE.attack.slideOffsetsRad), 0);
});

test("queueGate_defers_until_the_previous_rank_releases", () => {
  const defer = queueGate(1, 7, 7, false, 0, 1_000, DEFAULT_DOCTRINE.movement.queueHoldMs);
  assert.equal(defer.pass, false);
  assert.equal(defer.prevSeen, true);
  const after = queueGate(1, 7, undefined, defer.prevSeen, defer.gateWait, 2_000, DEFAULT_DOCTRINE.movement.queueHoldMs);
  assert.equal(after.pass, true);
  assert.equal(after.timeout, undefined);
});

test("queueGate_holds_instead_of_passing_at_12s", () => {
  // 285: the 12 s clock is a hold, not a crossing. A follower that never saw the
  // previous rank claim (or release) keeps waiting; the rank claim is the release.
  const neverClaimed = queueGate(1, 7, undefined, false, 1_000, 13_000, DEFAULT_DOCTRINE.movement.queueHoldMs);
  assert.equal(neverClaimed.pass, false);
  assert.equal(neverClaimed.timeout, "prev-never-claimed");
  const notReleased = queueGate(1, 7, 7, true, 1_000, 13_000, DEFAULT_DOCTRINE.movement.queueHoldMs);
  assert.equal(notReleased.pass, false);
  assert.equal(notReleased.timeout, "prev-not-released");
});

/** A session for the clamp: static boxes, no doors, a named self, no graph. */
function clampSession(boxes: readonly Box[], radius = 0.45, height = 1.8): BotSession {
  return {
    world: {
      aabbs: boxes,
      pawnRadius: radius,
      pawnHeight: height,
      doors: () => [],
      doorBody: () => undefined,
      self: () => ({ id: 9, x: 0, y: 0, z: 0 }),
    },
  } as unknown as BotSession;
}

// An L wall: the last point sits inside the 281 margin of the x=0.95 face.
const L_WALL: Box[] = [{ minX: 0.95, maxX: 2, minY: 0, maxY: 2, minZ: -1, maxZ: 1 }];

test("clampClearEnd_trims_the_end_at_a_wall", () => {
  const lines: string[] = [];
  const kept = clampClearEnd(clampSession(L_WALL), [[0, 0, 0], [0.4, 0, 0], [0.9, 0, 0]], (line) => lines.push(line), DEFAULT_DOCTRINE.movement.walkClearanceM);
  assert.equal(kept.length, 2, JSON.stringify(kept));
  assert.deepEqual(kept[1], [0.4, 0, 0]);
  assert.deepEqual(lines, ["CLAMP seat=9 n=3->2 at=0.40,0.00 clear=1"]);
});

test("clampClearEnd_keeps_the_original_when_the_first_point_is_blocked", () => {
  const lines: string[] = [];
  const points: Array<[number, number, number]> = [[0.9, 0, 0], [0.95, 0, 0], [1.2, 0, 0]];
  const kept = clampClearEnd(clampSession(L_WALL), points, (line) => lines.push(line), DEFAULT_DOCTRINE.movement.walkClearanceM);
  assert.equal(kept.length, 3);
  assert.deepEqual(kept, points);
  assert.deepEqual(lines, ["CLAMP seat=9 n=3->3 at=0.90,0.00 clear=0"]);
});


test("queueGate_holds_for_the_configured_hold_ms", () => {
  // The hold is the doctrine's `movement.queueHoldMs`, not a literal: a 4 s
  // clock times out at 4 s, while the 12 s default is still holding.
  const notYet = queueGate(1, 7, undefined, false, 1_000, 3_999, 4_000);
  assert.equal(notYet.timeout, undefined);
  const timedOut = queueGate(1, 7, undefined, false, 1_000, 5_000, 4_000);
  assert.equal(timedOut.timeout, "prev-never-claimed");
});

test("done_claim_key_is_per_team_door_rank", () => {
  // 287: the crossing seat writes `<door>:done:<rank>`; the next rank reads the
  // previous rank's key, never its own.
  assert.equal(doneClaimKey("a", "door-1", 0), "door:a:door-1:done:0");
  assert.equal(doneClaimKey(undefined, "door-1", 2), "door:-:door-1:done:2");
  assert.equal(DEFAULT_DOCTRINE.team.doneClaimTtlMs, 60_000, "the 287 TTL is doctrine");
});

test("standFree_uses_the_walk_clearance", () => {
  // A point that clears the 0.45 m radius but not the 0.06 m walk margin: the
  // 287 stand check is `standFree(..., walkClearanceM)`.
  const boxes: Box[] = [{ minX: 1, maxX: 2, minY: 0, maxY: 2, minZ: -1, maxZ: 1 }];
  const session = sessionWith(boxes);
  assert.equal(standFree(session, 0.54, 0, 0), true, "the radius alone clears");
  assert.equal(
    standFree(session, 0.54, 0, 0, DEFAULT_DOCTRINE.movement.walkClearanceM),
    false,
    "the walk margin blocks",
  );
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

test("doorThreadGeometry_enters_and_exits_the_wall_plane", () => {
  const geom = doorThreadGeometry({
    doorId: "d",
    atA: [0, 0, 0],
    atB: [0, 0, 2],
    wall: { x: 0, z: 1 },
    gap: 1.0,
    radius: 0.4,
    from: { x: 0, z: -1 },
  });
  assert.ok(geom, "no thread geometry for a 1.0 gap");
  assert.ok(Math.abs(geom.half - 0.095) < 1e-9, `half ${geom.half}`);
  const thread = createDoorThread(geom);
  const enter = thread.tick({ x: 0, z: 0.6 });
  assert.equal(enter.entered, true);
  assert.equal(enter.done, false);
  assert.ok(enter.moveZ > 0, `moveZ ${enter.moveZ}`);
  assert.ok(Math.abs(enter.lat) < 1e-9, `lat ${enter.lat}`);
  const done = thread.tick({ x: 0, z: 1.3 });
  assert.equal(done.done, true);
});

test("nearestFreeCell_leaves_a_blocked_start_cell", () => {
  const box = { minX: 1, maxX: 3, minZ: 1, maxZ: 3, minY: 0, maxY: 2 };
  const grid = buildGrid({ minX: 0, minZ: 0, maxX: 4, maxZ: 4 }, [box], { cell: 0.25, radius: 0.2, height: 1.8, baseY: 0 });
  const free = nearestFreeCell(grid, 2, 2, 1.5, 0);
  assert.ok(free, "no free cell within 1.5 m");
  const i = Math.floor((free!.x - grid.minX) / grid.cell);
  const j = Math.floor((free!.z - grid.minZ) / grid.cell);
  assert.equal(grid.blocked[j * grid.w + i], 0);
});
