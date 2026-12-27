/**
 * Task 480 — the offline repro of the seat-2/seat-3 arm-wall `extendWedgeGoal`.
 *
 * Loads the real web/game scene (loadArena) into the bot world and runs the real
 * `createWalker`/`walkToPoint`/`planWedge`/`extendWedgeGoal` at the 479 geometry:
 * seat 2 `-32.08,23.52` (the ext goal=clear) and seat 3 `-29.31,23.52` (the ext
 * extends to 0.29 m), then the real follower (`makeFollow`) at the wedge to see
 * the arrival on the under-arrival wedge.
 *
 * Run: npm run probe -- --tree proto 480-arm-wall-offline.ts
 */
import { readFileSync } from "node:fs";
import { createBotWorld } from "../src/world.ts";
import { createWalker, doorGate } from "../src/nav/move.ts";
import { createVelocityBook } from "../src/nav/velocity.ts";
import { loadBrain } from "../src/brain-json.ts";
import { createNavCache } from "../../../src/shared/nav/legs.ts";
import { placeAt } from "../../../src/shared/scene-graph.ts";
import { loadArena } from "../../../src/server/world-loader.ts";
import type { BotSession } from "../src/connection.ts";
import type { Pose } from "../../../src/shared/nav/follow.ts";

const arena = loadArena();
const view = arena.view;
const world = createBotWorld(view);
const rawSceneGraph = JSON.parse(readFileSync("web/game/scene-graph.json", "utf8"));
const loadErr = world.loadSceneGraph(rawSceneGraph);
if (loadErr) {
  console.error(`offline: loadSceneGraph rejected: ${loadErr}`);
  process.exit(1);
}
const doors = view.doors.map((door) => ({ id: door.id, open: door.open, locked: door.locked === true }));
world.applyWelcome({
  pickups: view.pickups?.map((p) => p.id) ?? [],
  doors,
  elevators: view.elevators ?? [],
  players: [{ id: 10, team: "a" }],
  weapon: "",
  ammo: 0,
  keys: [],
  role: "qa",
} as unknown as Parameters<typeof world.applyWelcome>[0]);
const graph = world.sceneGraph();
if (!graph) {
  console.error("offline: no scene graph");
  process.exit(1);
}
// The seat's place: the 479 start place (the hall).
const hall = placeAt(graph, -32.08, 0, 23.52).id;
const session = { world } as unknown as BotSession;
const doctrine = loadBrain("brains/soldier-default.json").doctrine;
const walker = createWalker({
  session,
  doctrine,
  clock: () => Date.now(),
  log: (line) => console.log(line),
  send: () => undefined,
  here: () => hall,
  gate: doorGate(session),
  cache: createNavCache(),
  velocityBook: createVelocityBook(),
});

// The 480 diagnosis: the boxes near the seat-2 ext goal (-31.87, 23.73).
const nearX = -31.87;
const nearZ = 23.73;
for (const box of view.aabbs) {
  if (box.minX - 0.5 > nearX || box.maxX + 0.5 < nearX || box.minZ - 0.5 > nearZ || box.maxZ + 0.5 < nearZ) continue;
  console.log(
    `OFFLINE box id=${box.id} src=${box.source ?? "-"} x=${box.minX.toFixed(2)}..${box.maxX.toFixed(2)} ` +
      `z=${box.minZ.toFixed(2)}..${box.maxZ.toFixed(2)}`,
  );
}
for (const pickup of view.pickups ?? []) {
  console.log(`OFFLINE pickup id=${pickup.id} kind=${(pickup as { kind?: string }).kind ?? "-"}`);
}

const seats: Array<{ name: string; pose: Pose; target: { x: number; y: number; z: number } }> = [
  { name: "seat2", pose: { x: -32.08, y: 0, z: 23.52, yaw: 0 }, target: { x: -26.28, y: 0, z: 26.66 } },
  { name: "seat3", pose: { x: -29.31, y: 0, z: 23.52, yaw: 0 }, target: { x: -28.28, y: 0, z: 26.66 } },
];

for (const seat of seats) {
  console.log(`OFFLINE start=${seat.name} at=${seat.pose.x},${seat.pose.z} target=${seat.target.x},${seat.target.z}`);
  const walked = walker.walkToPoint(seat.pose, seat.target, new Set());
  if (!walked) {
    console.log(`OFFLINE ${seat.name} walked=none`);
    continue;
  }
  const last = walked.points[walked.points.length - 1]!;
  console.log(
    `OFFLINE ${seat.name} walked=1 points=${walked.points.length} last=${last[0].toFixed(2)},${last[2].toFixed(2)} ` +
      `len=${Math.hypot(last[0] - seat.pose.x, last[2] - seat.pose.z).toFixed(3)}`,
  );
  const follow = walker.makeFollow(walked);
  const step = follow.step(seat.pose, [], 1);
  console.log(
    `OFFLINE ${seat.name} follow=${step.status} rem=${step.rem.toFixed(2)} scale=${step.scale.toFixed(2)} ` +
      `input=${step.input.moveX.toFixed(2)},${step.input.moveZ.toFixed(2)}`,
  );
}
