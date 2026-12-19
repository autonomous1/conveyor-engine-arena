// Task 372 — the T0 tactics primitives (the 314 POC fixture): overwatch, roles/buddies,
// sectors, formations, the flank score and the spacing check. Pure, offline.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  angleTo,
  assignRoles,
  buddyPairs,
  flankScore,
  formationSlots,
  inSector,
  overwatchFor,
  sectorFor,
  spacingOk,
  type TacticsBox,
  type TacticsPawn,
} from "../packages/bot-client/src/tactics.ts";

const mover: TacticsPawn = { id: 1, x: 0, y: 0, z: 0 };
const threat: TacticsPawn = { id: 9, x: 10, y: 0, z: 0, yaw: 0 };
const mate: TacticsPawn = { id: 2, x: 0, y: 0, z: -3, ammo: 30 };
const wall: TacticsBox = [{ minX: 4, maxX: 6, minZ: -5, maxZ: 5, minY: 0, maxY: 3 }];

test("tactics_overwatch_on_off", () => {
  assert.equal(overwatchFor(mover, threat, [mate], [], 20)?.id, 2);
  assert.equal(overwatchFor(mover, threat, [{ ...mate, ammo: 0 }], [], 20), undefined);
  assert.equal(overwatchFor(mover, threat, [mate], wall, 20), undefined);
  assert.equal(overwatchFor(mover, threat, [{ ...mate, x: 0, z: -25 }], [], 20), undefined);
  assert.equal(overwatchFor(mover, undefined, [mate], [], 20), undefined);
});

test("tactics_roles_and_buddies", () => {
  const actors: TacticsPawn[] = [mover, { ...mate }, { ...mate, id: 3 }, { ...mate, id: 4 }];
  assert.deepEqual([...assignRoles(actors).entries()], [
    [1, "overwatch"],
    [2, "support"],
    [3, "assault"],
    [4, "assault"],
  ]);
  assert.deepEqual([...assignRoles([mover]).entries()], [[1, "overwatch"]]);
  assert.deepEqual([...assignRoles([mover, { ...mate }]).entries()], [[1, "overwatch"], [2, "assault"]]);
  assert.deepEqual(buddyPairs(actors).map((pair) => pair.map((actor) => actor.id)), [[1, 2], [3, 4]]);
  assert.deepEqual(buddyPairs(actors.slice(0, 3)).map((pair) => pair.map((actor) => actor.id)), [[1, 2], [3]]);
});

test("tactics_sectors", () => {
  const centers = [0, 1, 2, 3].map((i) => sectorFor(i, 4, 0.5));
  assert.ok(Math.abs(centers[0]! - 0.5) < 1e-12);
  assert.ok(Math.abs((centers[1]! - centers[0]!) - Math.PI / 2) < 1e-12);
  assert.ok(Math.abs((centers[3]! - centers[2]!) - Math.PI / 2) < 1e-12);
  assert.equal(sectorFor(0, 0, 0.5), 0.5);
  assert.equal(inSector(0.55, 0.5, Math.PI / 4), true);
  assert.equal(inSector(1.31, 0.5, Math.PI / 4), false);
  assert.ok(Math.abs(angleTo(0, Math.PI / 2) - Math.PI / 2) < 1e-12);
});

test("tactics_formations", () => {
  const slots = (kind: "wedge" | "file" | "line"): Array<[number, number, number]> =>
    formationSlots(kind, mover, 4, 2).map((slot) => [slot.index, slot.x, slot.z]);
  assert.deepEqual(slots("file"), [[1, 0, -2], [2, 0, -4], [3, 0, -6]]);
  assert.deepEqual(slots("line"), [[1, 2, 0], [2, -2, 0], [3, 4, 0]]);
  assert.deepEqual(slots("wedge"), [[1, 2, -2], [2, -2, -2], [3, 4, -4]]);
  assert.equal(formationSlots("file", mover, 1, 2).length, 0);
});

test("tactics_flank_score", () => {
  const weights = { flank: 2, spread: 1, move: 0.1, minSpacingM: 2 };
  const blind = flankScore({ x: 10, y: 0, z: -6 }, threat, [], [], weights, 0);
  const front = flankScore({ x: 16, y: 0, z: 0 }, threat, [], [], weights, 0);
  const coverWall: TacticsBox = [{ minX: 9, maxX: 11, minZ: -4, maxZ: -2, minY: 0, maxY: 3 }];
  const covered = flankScore({ x: 10, y: 0, z: -6 }, threat, [], coverWall, weights, 0);
  const crowded = flankScore({ x: 10, y: 0, z: -6 }, threat, [{ id: 3, x: 10, y: 0, z: -6.5 }], [], weights, 0);
  const moved = flankScore({ x: 10, y: 0, z: -6 }, threat, [], [], weights, 10);
  assert.ok(Math.abs(blind - 2) < 1e-12);
  assert.ok(Math.abs(front - 1) < 1e-12);
  assert.ok(Math.abs(covered - 3) < 1e-12);
  assert.ok(Math.abs(crowded - 0.5) < 1e-12);
  assert.ok(Math.abs(moved - 1) < 1e-12);
  assert.ok(blind > front && covered > blind && crowded < blind && moved < blind);
});

test("tactics_spacing", () => {
  assert.equal(spacingOk([{ x: 0, y: 0, z: 0 }, { x: 2.5, y: 0, z: 0 }], 2), true);
  assert.equal(spacingOk([{ x: 0, y: 0, z: 0 }, { x: 1.5, y: 0, z: 0 }], 2), false);
});
