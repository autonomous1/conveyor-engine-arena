/**
 * Task 486 — the offline/inspection check for the DAG point nav and the
 * grid-free follower, at the four 486 live failure sites.
 *
 * It loads the real scene and drives the real proto `createWalker`/`walkToPoint`/
 * `makeFollow` from the team-b seats 5/6/8 and the team-a seat-4 reload target.
 * No host, no build. The follower steps are integrated with a simple AABB
 * stop/slide model (the host collision authority is approximated only for this
 * inspection).
 *
 * Run: npm run probe -- --tree proto 486-dag-nav-offline.ts
 */
import { readFileSync } from "node:fs";
import { createBotWorld } from "../src/world.ts";
import { createWalker, doorGate } from "../src/nav/move.ts";
import { createVelocityBook } from "../src/nav/velocity.ts";
import { loadBrain } from "../src/brain-json.ts";
import { createNavCache } from "../../../src/shared/nav/legs.ts";
import { loadArena } from "../../../src/server/world-loader.ts";
import { placeAt } from "../../../src/shared/scene-graph.ts";
import { capsuleOverlapsAabb } from "../../../src/shared/pickups.ts";
import { doorLeafBox } from "../../../src/shared/doors.ts";
import { approachVelocity, floorAlongMove, wishPlanar, MOVE_DT, MOVE_SPEED } from "../../../src/shared/movements.ts";
import type { BotSession } from "../src/connection.ts";
import type { Pose } from "../../../src/shared/nav/follow.ts";

const arena = loadArena();
const view = arena.view;
const world = createBotWorld(view);
const graph = (() => {
  const raw = JSON.parse(readFileSync("web/game/scene-graph.json", "utf8"));
  const err = world.loadSceneGraph(raw);
  if (err) {
    console.error(`offline: loadSceneGraph rejected: ${err}`);
    process.exit(1);
  }
  return world.sceneGraph();
})();
if (!graph) {
  console.error("offline: no scene graph");
  process.exit(1);
}
const doors = view.doors.map((door) => ({ id: door.id, open: door.open, locked: door.locked === true }));
world.applyWelcome({
  pickups: view.pickups?.map((p) => p.id) ?? [],
  doors,
  elevators: (view.elevators ?? []).map((cab) => ({ id: cab.id, y: 0, doorsOpen: false, stop: 0 })),
  players: [],
  weapon: "",
  ammo: 0,
  keys: [],
  role: "qa",
} as unknown as Parameters<typeof world.applyWelcome>[0]);
world.noteOwned(9);
world.applySnapshot({
  spawns: [{
    entity: 9,
    view: { position: { x: 0, y: 0, z: 0 }, rotation: { y: 0, w: 1 }, render: { type: "pawn" } },
  }],
});
const session = { world } as unknown as BotSession;
const doctrine = loadBrain("brains/soldier-default.json").doctrine;
console.log(`OFFLINE dag=${world.spatialDagHash() ?? "none"} nodes=${world.spatialDag()?.nodes.length ?? 0} aabbs=${world.aabbs.length} radius=${world.pawnRadius} tree=proto`);

type Case = { name: string; start: { x: number; z: number; yaw: number }; target: { x: number; z: number } };
const cases: Case[] = [
  { name: "team-b-seat6", start: { x: 8.69, z: 11.55, yaw: -0.93 }, target: { x: -14.67, z: 30.52 } },
  { name: "team-b-seat5", start: { x: -5.0, z: 20.45, yaw: -0.8 }, target: { x: -13.47, z: 29.32 } },
  { name: "team-b-seat8", start: { x: 34.97, z: -4.29, yaw: -0.99 }, target: { x: -14.67, z: 28.12 } },
  { name: "team-a-seat4", start: { x: -25.56, z: 32.46, yaw: 1.55 }, target: { x: -47.15, z: 31.66 } },
];

const shutDoorBoxes = () => {
  const out = [];
  for (const state of world.doors()) {
    if (state.open) continue;
    const body = world.doorBody(state.id);
    if (body) out.push(doorLeafBox(body));
  }
  return out;
};
const wallBoxes = () => world.aabbs.filter((box) => {
  const source = (box as { source?: string }).source ?? "";
  return !(source.endsWith("-box") || source === "aabb");
});
const obstructionBoxes = () => [...wallBoxes(), ...shutDoorBoxes()];

function overlaps(x: number, y: number, z: number): boolean {
  for (const box of obstructionBoxes()) {
    if (capsuleOverlapsAabb(x, y, z, world.pawnRadius, world.pawnHeight, box)) return true;
  }
  return false;
}

function tryMove(pose: Pose, velX: number, velZ: number): { pose: Pose; wall: boolean } {
  const nx = pose.x + velX * MOVE_DT;
  const nz = pose.z + velZ * MOVE_DT;
  if (!overlaps(nx, pose.y, nz)) {
    return { pose: { x: nx, y: pose.y, z: nz, yaw: pose.yaw }, wall: false };
  }
  // Host-like slide: one axis alone, whichever is clear.
  for (const candidate of [{ x: nx, z: pose.z }, { x: pose.x, z: nz }]) {
    if (!overlaps(candidate.x, pose.y, candidate.z)) {
      return { pose: { x: candidate.x, y: pose.y, z: candidate.z, yaw: pose.yaw }, wall: false };
    }
  }
  return { pose, wall: true };
}

for (const item of cases) {
  let pose: Pose = { x: item.start.x, y: 0, z: item.start.z, yaw: item.start.yaw };
  let vx = 0;
  let vz = 0;
  let ticks = 0;
  let wallTicks = 0;
  let planNo = 0;
  let success = false;
  let finalReason = "plan";
  const target = { x: item.target.x, y: 0, z: item.target.z };
  const velocityBook = createVelocityBook();
  console.log(`OFFLINE ${item.name} START at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} target=${target.x.toFixed(2)},${target.z.toFixed(2)}`);
  for (; planNo < 5 && ticks < 5000 && !success;) {
    planNo += 1;
    const walker = createWalker({
      session,
      doctrine,
      clock: () => Date.now(),
      log: (line) => console.log(`OFFLINE ${item.name} ${line}`),
      send: () => undefined,
      here: () => placeAt(graph, pose.x, pose.y, pose.z).id,
      gate: doorGate(session),
      cache: createNavCache(),
      velocityBook,
    });
    const walked = walker.walkToPoint(pose, target, new Set());
    if (!walked) {
      finalReason = "no-plan";
      break;
    }
    const walkFinal = walked.points[walked.points.length - 1]!;
    const follow = walker.makeFollow(walked);
    let arrived = false;
    let stuck = false;
    for (let i = 0; i < 1600; i += 1) {
      ticks += 1;
      const step = follow.step(pose, [], ticks);
      const wish = wishPlanar(step.input.moveX, step.input.moveZ, MOVE_SPEED);
      const vel = approachVelocity({ x: vx, z: vz }, wish);
      const moved = tryMove(pose, vel.x, vel.z);
      if (moved.wall) {
        wallTicks += 1;
        vx = 0;
        vz = 0;
      } else {
        vx = (moved.pose.x - pose.x) / MOVE_DT;
        vz = (moved.pose.z - pose.z) / MOVE_DT;
      }
      const ny = floorAlongMove(wallBoxes() as never, pose.x, pose.z, moved.pose.x, moved.pose.z, world.pawnRadius, pose.y);
      pose = { x: moved.pose.x, y: ny, z: moved.pose.z, yaw: step.input.yaw };
      if (step.status === "arrived") {
        arrived = true;
        break;
      }
      if (step.status === "stuck") {
        const store = (globalThis as unknown as Record<symbol, Map<number, string> | undefined>)[Symbol.for("ce.bot.followerTrace")];
        const trace = store?.get(9);
        console.log(`OFFLINE ${item.name} TRACE ${trace ?? "-"}`);
        stuck = true;
        finalReason = "stuck";
        break;
      }
    }
    if (!arrived || stuck) {
      finalReason = stuck ? "stuck" : "timeout";
      break;
    }
    if (Math.hypot(walkFinal[0] - target.x, walkFinal[2] - target.z) <= 0.25 &&
        Math.hypot(pose.x - walkFinal[0], pose.z - walkFinal[2]) <= 0.35) {
      success = true;
      finalReason = "arrived";
    }
  }
  const dist = Math.hypot(target.x - pose.x, target.z - pose.z);
  console.log(`OFFLINE ${item.name} RESULT success=${success ? 1 : 0} reason=${finalReason} plans=${planNo} ticks=${ticks} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} dist=${dist.toFixed(2)} wallTicks=${wallTicks}`);
}
