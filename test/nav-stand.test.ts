import assert from "node:assert/strict";
import { test } from "node:test";
import { loadArena } from "../src/server/world-loader.ts";
import { doorStand } from "../src/shared/nav/follow.ts";
import { placeAt } from "../src/shared/scene-graph.ts";
import { resolveStand, standKey } from "../src/shared/nav/stand.ts";
import { landingStand, shutNearStand, standFree } from "../packages/bot-client/src/brain.ts";
import type { BotSession } from "../packages/bot-client/src/connection.ts";

const loaded = loadArena();
const graph = loaded.sceneGraph!;
const doors = loaded.view.doors;

const S1 = "brutalist-building-2-cbake.door-1-1-9";
const S1_PLACE = "brutalist-building-2-cbake.s1";
const HALL = "brutalist-building-1-cbake.door-1-1-9-22-0";
const s1 = doors.find((door) => door.id === S1);
const hall = doors.find((door) => door.id === HALL);
assert.ok(s1, "the s1 door is in the live arena");
assert.ok(hall, "the hall door is in the live arena");

/** The POC's radius case: the 261 stand table was measured at 0.45. */
function session(radius = 0.45): BotSession {
  return {
    world: {
      aabbs: loaded.view.aabbs,
      pawnRadius: radius,
      pawnHeight: loaded.view.pawnHeight,
      doorBody: (id: string) => doors.find((door) => door.id === id),
      spatialDag: () => undefined,
      sceneGraph: () => graph,
    },
  } as unknown as BotSession;
}

test("door_and_point_stands_resolve", () => {
  const door = doors.find((item) => item.id.startsWith("brutalist-building-1-cbake.door-1-1"));
  assert.ok(door, "fixture door missing");
  const sides = ["in", "out"].map((side) => resolveStand({ kind: "door", doorId: door.id, side: side as "in" | "out" }, graph, doors));
  assert.ok(sides[0] && sides[1]);
  const inside = sides.find((stand) => placeAt(graph, stand!.x, stand!.y, stand!.z).kind !== "outside");
  assert.ok(inside, "one side must be inside the building");
  assert.equal(standKey({ kind: "door", doorId: door.id }), `door:${door.id}:auto`);

  const p = { kind: "point", x: 0.54, y: 0, z: -1.78, yaw: 0 } as const;
  const stand = resolveStand(p, graph, doors);
  assert.ok(stand);
  assert.equal(stand!.place, placeAt(graph, 0.54, 0, -1.78).id);
  assert.equal(standKey(p), "point:0.540,0.000,-1.780");
});

test("door_stand_auto_picks_the_reachable_side", () => {
  const door = doors.find((item) => item.id === "brutalist-building-1-cbake.door-1-1-9-22-0");
  assert.ok(door, "locked exterior door missing");
  const outside = resolveStand({ kind: "door", doorId: door.id, side: "out" }, graph, doors);
  const hall = resolveStand({ kind: "door", doorId: door.id, side: "in" }, graph, doors);
  assert.ok(outside && hall);
  assert.equal(outside.place, "outside");
  assert.notEqual(hall.place, "outside");

  const fromPlaza = resolveStand({ kind: "door", doorId: door.id }, graph, doors, {
    from: { x: outside.x, y: outside.y, z: outside.z },
  });
  assert.equal(fromPlaza?.place, "outside", "the locked hall side must not be chosen from the plaza");

  const fromHall = resolveStand({ kind: "door", doorId: door.id }, graph, doors, {
    from: { x: hall.x, y: hall.y, z: hall.z },
  });
  assert.equal(fromHall?.place, hall.place);
});

test("standFree_rejects_the_s1_step_point", () => {
  const stand = doorStand(s1!, "in");
  assert.ok(Math.abs(stand.x - 31.11) < 0.01 && Math.abs(stand.z - 2.35) < 0.01, `the 261 s1 stand ${stand.x},${stand.z}`);
  assert.equal(standFree(session(), stand.x, stand.z, stand.y), false);
});

test("landingStand_returns_a_free_s1_landing", () => {
  const landing = landingStand(session(), S1, S1_PLACE);
  assert.ok(landing, "no landing stand for the s1");
  assert.equal(standFree(session(), landing.x, landing.z, landing.y), true);
  assert.ok(landing.z < doorStand(s1!, "in").z, `landing z ${landing.z} is not shallower than the default`);
});

test("landingStand_leaves_the_hall_stand", () => {
  const stand = doorStand(hall!, "out");
  assert.equal(standFree(session(), stand.x, stand.z, stand.y), true, "the hall out stand is clear");
  const landing = landingStand(session(), HALL, "outside");
  assert.ok(landing, "no hall landing stand");
  assert.ok(Math.abs(landing.x - stand.x) < 1e-6 && Math.abs(landing.z - stand.z) < 1e-6, `the hall stand moved to ${landing.x},${landing.z}`);
});

test("shutNearStand_picks_the_pawn_side_on_a_shut_door", () => {
  const near = { x: 1, y: 0.1, z: 2 };
  assert.deepEqual(shutNearStand(true, "outside", "hall", near, "outside"), near);
  assert.equal(shutNearStand(false, "outside", "hall", near, "outside"), undefined);
  assert.equal(shutNearStand(true, "outside", "outside", near, "outside"), undefined);
  assert.equal(shutNearStand(true, undefined, "hall", near, "outside"), undefined);
  assert.equal(shutNearStand(true, "outside", undefined, near, "outside"), undefined);
  assert.equal(shutNearStand(true, "outside", "hall", near, "hall"), undefined);
  assert.equal(shutNearStand(true, "outside", "hall", undefined, "outside"), undefined);
});
