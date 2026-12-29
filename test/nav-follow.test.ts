import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { doorUseVolume, pickDoorForUse, type DoorRuntime } from "../dist/shared/doors.js";
import { doorStand, shouldYield, wishTo, type Pose } from "../dist/shared/nav/follow.js";
import { capsuleOverlapsAabb } from "../dist/shared/pickups.js";

const root = path.join(import.meta.dirname, "..");
const ROOM_DOOR = "brutalist-building-2-cbake.room-a-1-5-8-6-2.door-1-1-9-22-5";
const PAWN_RADIUS = 0.5;
const PAWN_HEIGHT = 1.8;

function poseAt(x: number, z: number, y = 0): Pose {
  return { x, y, z, vx: 0, vz: 0, yaw: 0 };
}

test("wishTo faces world +Z when the target is straight ahead", () => {
  const wish = wishTo(poseAt(0, 0), { x: 0, z: 4 }, 1);
  assert.ok(Math.abs(wish.yaw) < 1e-9);
  assert.ok(Math.abs(wish.moveX) < 1e-9);
  assert.ok(wish.moveZ > 0.99);
});

test("doorStand for a room door overlaps that door's use volume", () => {
  const file = JSON.parse(readFileSync(path.join(root, "web/game/rooms.placements.json"), "utf8")) as {
    placements: Array<{
      id?: string;
      hinge?: "left" | "right";
      position?: [number, number, number];
      yaw?: number;
      size?: [number, number, number];
      open?: boolean;
      locked?: boolean;
      key?: string;
    }>;
  };
  const doors: DoorRuntime[] = [];
  for (const item of file.placements) {
    if ((item.hinge !== "left" && item.hinge !== "right") || !item.id || !item.position || !item.size || item.yaw === undefined) {
      continue;
    }
    doors.push({
      id: item.id,
      hinge: item.hinge,
      open: item.open === true,
      locked: item.locked === true,
      ...(item.key ? { key: item.key } : {}),
      position: item.position,
      size: item.size,
      yaw: item.yaw,
    });
  }
  const door = doors.find((item) => item.id === ROOM_DOOR);
  assert.ok(door);
  for (const side of ["out", "in"] as const) {
    const stand = doorStand(door, side);
    const volume = doorUseVolume(door);
    assert.equal(
      capsuleOverlapsAabb(stand.x, stand.y, stand.z, PAWN_RADIUS, PAWN_HEIGHT, volume),
      true,
      side,
    );
    const picked = pickDoorForUse(doors, {
      id: 1,
      x: stand.x,
      y: stand.y,
      z: stand.z,
      radius: PAWN_RADIUS,
      height: PAWN_HEIGHT,
      alive: true,
    });
    assert.equal(picked?.id, ROOM_DOOR, side);
  }
});

test("shouldYield_is_the_lower_id_rule", () => {
  const other = { x: 0, z: 0, radius: 0.5 };
  // 324: the lower id leads; the higher yields. Both pawns compute it from ids.
  assert.equal(shouldYield(5, { ...other, id: 3 }), true);
  assert.equal(shouldYield(3, { ...other, id: 5 }), false);
  assert.equal(shouldYield(5, other), false, "an unknown id has no priority");
  assert.equal(shouldYield(undefined, { ...other, id: 3 }), false);
});
