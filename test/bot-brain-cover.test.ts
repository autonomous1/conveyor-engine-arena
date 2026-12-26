import assert from "node:assert/strict";
import test from "node:test";
import { observeCombat } from "../packages/bot-client/src/brain-json.ts";
import type { BotSession } from "../packages/bot-client/src/connection.ts";

type Pawn = { id: number; x: number; y: number; z: number };

/**
 * A session stub for `observeCombat`: the self at the origin, one hostile at
 * (5, 0, 0), and an optional wall between them at x 2..3.
 */
function sessionWith(wall: boolean, others: Pawn[]): BotSession {
  const aabbs = wall ? [{ minX: 2, maxX: 3, minY: 0, maxY: 2.5, minZ: -1, maxZ: 1 }] : [];
  return {
    world: {
      self: () => ({ id: 1, x: 0, y: 0, z: 0, yaw: 0 }),
      health: () => ({ hp: 100, dead: false }),
      others: () => others.map((pawn) => ({ ...pawn, yaw: 0 })),
      playerIds: () => new Set([1]),
      teamOf: () => "a",
      healthOf: () => ({ hp: 100, dead: false }),
      aabbs,
      weapon: () => "laser",
      ammo: () => 10,
      pickups: () => [],
      pickupPlacements: () => [],
      spatialDag: () => undefined,
      sceneGraph: () => undefined,
      placeOf: () => undefined,
      claims: {},
    },
  } as unknown as BotSession;
}

function inCoverOf(wall: boolean, others: Pawn[]): boolean {
  return observeCombat(sessionWith(wall, others), { hp: 100, at: 0 }, 0, {}).vars.inCover;
}

test("inCover_is_true_when_a_hostiles_sight_line_is_blocked", () => {
  assert.equal(inCoverOf(false, [{ id: 2, x: 5, y: 0, z: 0 }]), false, "an open sight line is not cover");
  assert.equal(inCoverOf(true, [{ id: 2, x: 5, y: 0, z: 0 }]), true, "the wall breaks the threat's LOS");
  assert.equal(inCoverOf(true, []), false, "no hostile, no cover fact");
});

test("inCover_ignores_a_distant_hostile", () => {
  // 25 m away is outside the 20 m cover range even with a wall.
  assert.equal(inCoverOf(true, [{ id: 2, x: 25, y: 0, z: 0 }]), false);
});
