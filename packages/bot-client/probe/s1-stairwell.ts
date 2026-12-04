// Task 261 — the s1 stairwell door, offline.
//
// The 259 rank-2 rearm failed at `goToDoor:…building-2-cbake.door-1-1-9:…s1`
// with `no plan: target-blocked` (the queue point), after 251/256 showed the
// landing stall. This probe prints, for the real arena:
//   1. the s1 portal's at/width, the door state, the landing depth and its steps;
//   2. the `doorStand` in/out points, their places, and capsule clearance;
//   3. the `beginDoor` queue/nearStand points for ranks 0..3 and whether
//      `planPath` reaches each (the 259 target-blocked);
//   4. the outside→s1 landing walk: route/legs/path, the follower grid at 0.1
//      and 0.25, the follower status/ticks/end/crossed/frameOverlap.
//
// Run: node --import ./scripts/ts-ext-register.mjs packages/bot-client/probe/s1-stairwell.ts
import { loadArena } from "../../../src/server/world-loader.ts";
import { placeAt, type SceneGraph } from "../../../src/shared/scene-graph.ts";
import { planRoute } from "../../../src/shared/nav/route.ts";
import { planLegs } from "../../../src/shared/nav/legs.ts";
import { planPath } from "../../../src/shared/nav/path.ts";
import { buildGrid, navBoxes, type Grid } from "../../../src/shared/nav/grid.ts";
import { createFollower, doorStand, type FollowInput, type Pose } from "../../../src/shared/nav/follow.ts";
import { MOVE_DT, approachVelocity, wishPlanar } from "../../../src/shared/movements.ts";
import { capsuleOverlapsAabb } from "../../../src/shared/pickups.ts";

type Vec3 = { x: number; y: number; z: number };
type Triple = [number, number, number];

const DOOR_ID = "brutalist-building-2-cbake.door-1-1-9";
const TEAM_QUEUE_M = 2;
const MAX_TICKS = 600;

const loaded = loadArena();
const graph = loaded.sceneGraph as SceneGraph;
const baseDoors = loaded.view.doors;
const door = baseDoors.find((row) => row.id === DOOR_ID);
if (!door) {
  console.log(`S1 door=${DOOR_ID} MISSING`);
  process.exit(0);
}
const portal = graph.portals.find((row) => row.kind === "door" && (row.door ?? row.id) === DOOR_ID);
console.log(`S1 door=${DOOR_ID} state=${door.open ? "open" : door.locked ? "locked" : "closed-unlocked"} width=${door.size[0].toFixed(4)}`);
if (!portal) {
  console.log("S1 portal=MISSING");
  process.exit(0);
}
console.log(`S1 portal at.a=${portal.at.a.map((v) => v.toFixed(2)).join(",")} at.b=${portal.at.b.map((v) => v.toFixed(2)).join(",")} width=${portal.width.toFixed(4)}`);
const strip = portal.width - 2 * loaded.view.pawnRadius;
console.log(`S1 strip=${strip.toFixed(4)} (r=${loaded.view.pawnRadius})`);

// --- geometry: the landing and its first step ------------------------------
const steps = loaded.view.aabbs
  .filter((box) => (box.source ?? "").includes(".step"))
  .filter((box) => box.minX >= 28 && box.maxX <= 35 && box.minZ >= -1 && box.maxZ <= 4)
  .sort((a, b) => a.minZ - b.minZ);
console.log(`S1 steps=${steps.length}`);
for (const box of steps.slice(0, 4)) {
  console.log(`S1 step ${box.source ?? "?"} x=${box.minX.toFixed(2)}..${box.maxX.toFixed(2)} z=${box.minZ.toFixed(2)}..${box.maxZ.toFixed(2)} y=${(box.minY ?? 0).toFixed(2)}..${(box.maxY ?? 0).toFixed(2)}`);
}
const doorPlane = door.position[2];
const firstStep = steps[0];
const landingDepth = firstStep ? firstStep.minZ - (doorPlane + door.size[2] / 2) : NaN;
console.log(`S1 landing z=${doorPlane.toFixed(2)}..${firstStep ? firstStep.minZ.toFixed(2) : "?"} depth=${Number.isFinite(landingDepth) ? landingDepth.toFixed(2) : "?"}`);

// --- stands + queue points --------------------------------------------------
const aabbs = loaded.view.aabbs;
function blocks(p: Vec3): boolean {
  return aabbs.some((box) =>
    capsuleOverlapsAabb(p.x, p.y, p.z, loaded.view.pawnRadius, loaded.view.pawnHeight, {
      minX: box.minX,
      maxX: box.maxX,
      minY: box.minY ?? 0,
      maxY: box.maxY ?? 6,
      minZ: box.minZ,
      maxZ: box.maxZ,
    }),
  );
}
function fmt(p: Vec3): string {
  return `${p.x.toFixed(2)},${p.z.toFixed(2)}`;
}
const openView = {
  aabbs: loaded.view.aabbs,
  doors: baseDoors.map((row) => ({ ...row, open: true, locked: false })),
  pawnRadius: loaded.view.pawnRadius,
  pawnHeight: loaded.view.pawnHeight,
};
const shutGate = (): "open" => "open";

const stands: Record<string, Vec3> = {};
for (const side of ["in", "out"] as const) {
  const stand = doorStand(door, side);
  stands[side] = { x: stand.x, y: stand.y, z: stand.z };
  const place = placeAt(graph, stand.x, stand.y, stand.z).id;
  console.log(`S1 stand=${side} at=${fmt(stands[side])} place=${place} capsuleBlocked=${blocks(stands[side]) ? 1 : 0}`);
}

// A representative outside pose: 2 m out along the door normal from the stand.
const outN = Math.hypot(stands.out.x - door.position[0], stands.out.z - door.position[2]) || 1;
const outNx = (stands.out.x - door.position[0]) / outN;
const outNz = (stands.out.z - door.position[2]) / outN;
const fromPose: Vec3 = { x: stands.out.x + outNx * 2, y: 0, z: stands.out.z + outNz * 2 };
console.log(`S1 pose=${fmt(fromPose)} place=${placeAt(graph, fromPose.x, fromPose.y, fromPose.z).id}`);

const queuePoints: Array<{ label: string; p: Vec3 }> = [];
for (const rank of [0, 1, 2, 3]) {
  const dist = TEAM_QUEUE_M * rank;
  queuePoints.push({ label: `queue-rank${rank}`, p: { x: stands.out.x + outNx * dist, y: 0, z: stands.out.z + outNz * dist } });
}
queuePoints.push({ label: "stand-out", p: stands.out });
queuePoints.push({ label: "stand-in", p: stands.in });
queuePoints.push({ label: "near-stand", p: { x: stands.out.x - outNz * TEAM_QUEUE_M, y: 0, z: stands.out.z + outNx * TEAM_QUEUE_M } });
for (const row of queuePoints) {
  const blocked = blocks(row.p) ? 1 : 0;
  const place = placeAt(graph, row.p.x, row.p.y, row.p.z).id;
  const path = planPath(graph, fromPose, row.p, shutGate, { view: openView });
  console.log(`S1 ${row.label} at=${fmt(row.p)} place=${place} blocked=${blocked} path=${path.ok ? `ok points=${path.points.length}` : `FAIL ${path.reason}`}`);
}

// --- the walk from outside to the s1 landing (the stand-in) ----------------
const target = stands.in;
const route = planRoute(graph, fromPose, target, shutGate);
console.log(`S1 route ok=${route.ok}${route.ok ? ` steps=${route.steps.map((s) => `${s.portal.kind}:${s.from}->${s.to}`).join("|")}` : ` reason=${route.reason}`}`);
const path = planPath(graph, fromPose, target, shutGate, { view: openView });
console.log(`S1 path ok=${path.ok}${path.ok ? ` points=${path.points.length} ${path.points.map((p) => fmt({ x: p[0], y: p[1], z: p[2] })).join(" ")}` : ` reason=${path.reason}`}`);

function blockedCell(grid: Grid, x: number, z: number): boolean {
  const i = Math.floor((x - grid.minX) / grid.cell);
  const j = Math.floor((z - grid.minZ) / grid.cell);
  if (i < 0 || j < 0 || i >= grid.w || j >= grid.h) return true;
  return grid.blocked[j * grid.w + i] !== 0;
}
function integrate(p: Pose, input: FollowInput, grid: Grid): void {
  const wish = wishPlanar(input.moveX, input.moveZ);
  const vel = approachVelocity({ x: p.vx, z: p.vz }, wish);
  let nx = p.x + vel.x * MOVE_DT;
  let nz = p.z + vel.z * MOVE_DT;
  if (blockedCell(grid, nx, nz)) {
    nx = p.x;
    nz = p.z;
    vel.x = 0;
    vel.z = 0;
  }
  p.x = nx;
  p.z = nz;
  p.vx = vel.x;
  p.vz = vel.z;
  p.yaw = input.yaw;
}
function crossed(p: Vec3, to: Vec3): boolean {
  // The s1 crossing is along z (the leaf plane at door z); the target is +z.
  return p.z > door!.position[2] + 0.1 && to.z > door!.position[2];
}

// --- the 261 prototype path: near stand -> at.b -> landing (direct) --------
const landing = { x: stands.out.x, y: 0, z: 0.95 };
const directPoints: Triple[] = [
  [stands.out.x, 0, stands.out.z],
  [portal.at.b[0], portal.at.b[1], portal.at.b[2]],
  [landing.x, 0, landing.z],
];
{
  const xs = directPoints.map((p) => p[0]);
  const zs = directPoints.map((p) => p[2]);
  const grid = buildGrid(
    { minX: Math.min(...xs) - 3, maxX: Math.max(...xs) + 3, minZ: Math.min(...zs) - 3, maxZ: Math.max(...zs) + 3 },
    navBoxes(openView, graph, new Set()),
    { cell: 0.1, radius: loaded.view.pawnRadius, height: loaded.view.pawnHeight, baseY: 0 },
  );
  const follower = createFollower(directPoints, grid, { radius: loaded.view.pawnRadius });
  const p: Pose = { x: directPoints[0]![0], y: directPoints[0]![1], z: directPoints[0]![2], vx: 0, vz: 0, yaw: 0 };
  let status: "running" | "arrived" | "stuck" = "running";
  let ticks = 0;
  let blockedTicks = 0;
  for (; ticks < MAX_TICKS && status === "running"; ticks += 1) {
    if (blockedCell(grid, p.x, p.z)) blockedTicks += 1;
    const step = follower.step(p, [], ticks);
    status = step.status;
    if (status !== "running") break;
    integrate(p, step.input, grid);
  }
  console.log(
    `S1 direct cell=0.1 status=${status} ticks=${ticks} end=${p.x.toFixed(2)},${p.z.toFixed(2)} crossed=${crossed(p, landing) ? 1 : 0} blockedTicks=${blockedTicks} grid=${grid.w}x${grid.h}`,
  );
}

if (path.ok) {
  const points = path.points.map((p) => [p[0], p[1], p[2]] as Triple);
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const p of points) {
    minX = Math.min(minX, p[0]);
    maxX = Math.max(maxX, p[0]);
    minZ = Math.min(minZ, p[2]);
    maxZ = Math.max(maxZ, p[2]);
  }
  for (const cell of [0.1, 0.25]) {
    const started = Date.now();
    const grid = buildGrid(
      { minX: minX - 3, maxX: maxX + 3, minZ: minZ - 3, maxZ: maxZ + 3 },
      navBoxes(openView, graph, new Set()),
      { cell, radius: loaded.view.pawnRadius, height: loaded.view.pawnHeight, baseY: 0 },
    );
    const ms = Date.now() - started;
    const follower = createFollower(points, grid, { radius: loaded.view.pawnRadius });
    const p: Pose = { x: points[0]![0], y: points[0]![1], z: points[0]![2], vx: 0, vz: 0, yaw: 0 };
    let status: "running" | "arrived" | "stuck" = "running";
    let ticks = 0;
    let blockedTicks = 0;
    for (; ticks < MAX_TICKS && status === "running"; ticks += 1) {
      if (blockedCell(grid, p.x, p.z)) blockedTicks += 1;
      const step = follower.step(p, [], ticks);
      status = step.status;
      if (status !== "running") break;
      integrate(p, step.input, grid);
    }
    console.log(
      `S1 follow cell=${cell} status=${status} ticks=${ticks} end=${p.x.toFixed(2)},${p.z.toFixed(2)} crossed=${crossed(p, target) ? 1 : 0} blockedTicks=${blockedTicks} grid=${grid.w}x${grid.h} ms=${ms}`,
    );
  }
}
