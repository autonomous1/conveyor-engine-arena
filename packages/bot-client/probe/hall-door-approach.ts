// Task 269 — the -0-7 door-step approach fixture.
//
// Reproduces the 267 `goToDoor:…-0-7:…hall` stall at (-22.25,27.28): the pawn is
// outside, the step's named side is the hall (the `chooseStand` result), and the
// walk from outside must reach a stand across the shut leaf. Prints the door
// stands/places, the route/path, the walk grid and the follower status, and the
// blocked cells at the pose.
//
// Run: npm run probe -- --tree proto hall-door-approach.ts
import { loadArena } from "../../../src/server/world-loader.ts";
import { placeAt, type SceneGraph } from "../../../src/shared/scene-graph.ts";
import { planRoute } from "../../../src/shared/nav/route.ts";
import { planPath } from "../../../src/shared/nav/path.ts";
import { buildGrid, navBoxes, type Grid } from "../../../src/shared/nav/grid.ts";
import { createFollower, doorStand, type FollowInput, type Pose } from "../../../src/shared/nav/follow.ts";
import { MOVE_DT, approachVelocity, wishPlanar } from "../../../src/shared/movements.ts";
import { capsuleOverlapsAabb } from "../../../src/shared/pickups.ts";

type Vec3 = { x: number; y: number; z: number };
type Triple = [number, number, number];
type Box = { minX: number; maxX: number; minZ: number; maxZ: number; minY?: number; maxY?: number };

const DOOR_ID = "brutalist-building-1-cbake.door-1-1-9-22-0-7";
const TEAM_QUEUE_M = 2;

const loaded = loadArena();
const graph = loaded.sceneGraph as SceneGraph;
const body = loaded.view.doors.find((row) => row.id === DOOR_ID);
if (!body) {
  console.log(`door=${DOOR_ID} MISSING`);
  process.exit(0);
}
const portal = graph.portals.find((row) => row.kind === "door" && (row.door ?? row.id) === DOOR_ID);
console.log(`door=${DOOR_ID} pos=${body.position.map((v) => v.toFixed(2)).join(",")} yaw=${body.yaw} open=${body.open} locked=${body.locked === true ? 1 : 0}`);
if (portal) console.log(`portal at.a=${portal.at.a.map((v) => v.toFixed(2)).join(",")} at.b=${portal.at.b.map((v) => v.toFixed(2)).join(",")} width=${portal.width.toFixed(3)} from=${portal.a} to=${portal.b}`);

const aabbs: Box[] = loaded.view.aabbs as Box[];
function blockedPoint(p: Vec3): boolean {
  return aabbs.some((box) =>
    capsuleOverlapsAabb(p.x, p.y, p.z, loaded.view.pawnRadius, loaded.view.pawnHeight, {
      minX: box.minX,
      maxX: box.maxX,
      minY: box.minY ?? 0,
      maxY: box.maxY ?? loaded.view.pawnHeight,
      minZ: box.minZ,
      maxZ: box.maxZ,
    }),
  );
}
function fmt(p: Vec3): string {
  return `${p.x.toFixed(2)},${p.z.toFixed(2)}`;
}
const view = {
  aabbs: loaded.view.aabbs,
  doors: loaded.view.doors,
  pawnRadius: loaded.view.pawnRadius,
  pawnHeight: loaded.view.pawnHeight,
};
const gate = (p: { kind: string; door?: string; id: string; locked?: boolean }): "open" | "closed-unlocked" | "locked" => {
  if (p.kind !== "door") return "open";
  const row = loaded.view.doors.find((door) => door.id === (p.door ?? p.id));
  if (!row) return p.locked === true ? "locked" : "closed-unlocked";
  return row.open ? "open" : row.locked === true ? "locked" : "closed-unlocked";
};

const stands: Record<string, Vec3> = {};
for (const side of ["in", "out"] as const) {
  const stand = doorStand(body, side);
  stands[side] = { x: stand.x, y: stand.y, z: stand.z };
  console.log(`stand=${side} at=${fmt(stands[side])} place=${placeAt(graph, stand.x, stand.y, stand.z).id} blocked=${blockedPoint(stands[side]) ? 1 : 0}`);
}
const chosen = { x: -42.36, y: 0, z: 29.0 };
const dx = chosen.x - body.position[0];
const dz = chosen.z - body.position[2];
const len = Math.hypot(dx, dz) || 1;
const nx = dx / len;
const nz = dz / len;
const rank = 2;
const queue = { x: chosen.x + nx * TEAM_QUEUE_M * rank, y: 0, z: chosen.z + nz * TEAM_QUEUE_M * rank };
const near = { x: chosen.x - nz * TEAM_QUEUE_M * rank, y: 0, z: chosen.z + nx * TEAM_QUEUE_M * rank };
console.log(`targets stand=${fmt(chosen)} queue=${fmt(queue)} near=${fmt(near)} n=${nx.toFixed(3)},${nz.toFixed(3)}`);

function blockedCell(grid: Grid, x: number, z: number): boolean {
  const i = Math.floor((x - grid.minX) / grid.cell);
  const j = Math.floor((z - grid.minZ) / grid.cell);
  if (i < 0 || j < 0 || i >= grid.w || j >= grid.h) return true;
  return grid.blocked[j * grid.w + i] !== 0;
}
function integrate(p: Pose, input: FollowInput, grid: Grid): void {
  const wish = wishPlanar(input.moveX, input.moveZ);
  const vel = approachVelocity({ x: p.vx, z: p.vz }, wish);
  let nx2 = p.x + vel.x * MOVE_DT;
  let nz2 = p.z + vel.z * MOVE_DT;
  if (blockedCell(grid, nx2, nz2)) {
    nx2 = p.x;
    nz2 = p.z;
    vel.x = 0;
    vel.z = 0;
  }
  p.x = nx2;
  p.z = nz2;
  p.vx = vel.x;
  p.vz = vel.z;
  p.yaw = input.yaw;
}

function run(from: Vec3, label: string): void {
  const herePlace = placeAt(graph, from.x, from.y, from.z).id;
  console.log(`\n=== pose=${fmt(from)} ${label} place=${herePlace} blockedPoint=${blockedPoint(from) ? 1 : 0}`);
  for (const [name, target] of [
    ["stand", chosen],
    ["queue", queue],
    ["near", near],
    ["near-stand", stands.in],
  ] as const) {
    const route = planRoute(graph, from, target, gate);
    const path = planPath(graph, from, target, gate, { view });
    console.log(
      `target=${name} at=${fmt(target)} place=${placeAt(graph, target.x, target.y, target.z).id} route=${route.ok ? `steps=${route.steps.map((s) => `${s.portal.kind}:${s.from}->${s.to}`).join("|")}` : `FAIL ${route.reason}`} path=${path.ok ? `points=${path.points.length}` : `FAIL ${path.reason}`}`,
    );
    if (!path.ok) continue;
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
    const grid = buildGrid(
      { minX: minX - 3, maxX: maxX + 3, minZ: minZ - 3, maxZ: maxZ + 3 },
      navBoxes(view, graph, new Set()),
      { cell: 0.1, radius: view.pawnRadius, height: view.pawnHeight, baseY: 0 },
    );
    const follower = createFollower(points, grid, { radius: view.pawnRadius });
    const pose: Pose = { x: points[0]![0], y: points[0]![1], z: points[0]![2], vx: 0, vz: 0, yaw: 0 };
    // 269: the de-wedge — if the start cell is blocked, move to the nearest free
    // cell under physical collision (the host resolves), then the follower.
    let dewedge = "";
    if (blockedCell(grid, pose.x, pose.z)) {
      let best: { x: number; z: number; d: number } | undefined;
      for (let j = Math.floor((pose.z - grid.minZ) / grid.cell) - 15; j <= Math.floor((pose.z - grid.minZ) / grid.cell) + 15; j += 1) {
        for (let i = Math.floor((pose.x - grid.minX) / grid.cell) - 15; i <= Math.floor((pose.x - grid.minX) / grid.cell) + 15; i += 1) {
          if (i < 0 || j < 0 || i >= grid.w || j >= grid.h) continue;
          if (grid.blocked[j * grid.w + i] !== 0) continue;
          const x = grid.minX + (i + 0.5) * grid.cell;
          const z = grid.minZ + (j + 0.5) * grid.cell;
          const d = Math.hypot(x - pose.x, z - pose.z);
          if (!best || d < best.d) best = { x, z, d };
        }
      }
      if (best) {
        let guard = 0;
        while (guard < 40 && blockedCell(grid, pose.x, pose.z)) {
          guard += 1;
          const yaw = Math.atan2(best.x - pose.x, best.z - pose.z);
          const nx = pose.x + Math.sin(yaw) * MOVE_DT * 5 * 0.27;
          const nz = pose.z + Math.cos(yaw) * MOVE_DT * 5 * 0.27;
          if (blockedPoint({ x: nx, y: pose.y, z: nz })) break;
          pose.x = nx;
          pose.z = nz;
        }
        dewedge = `${best.x.toFixed(2)},${best.z.toFixed(2)}`;
      }
    }
    let status: "running" | "arrived" | "stuck" = "running";
    let ticks = 0;
    let blockedTicks = 0;
    const trace: string[] = [];
    for (; ticks < 600 && status === "running"; ticks += 1) {
      if (blockedCell(grid, pose.x, pose.z)) blockedTicks += 1;
      const step = follower.step(pose, [], ticks);
      status = step.status;
      trace.push(`    tick=${ticks} pose=${pose.x.toFixed(2)},${pose.z.toFixed(2)} wish=${step.input.moveX.toFixed(2)},${step.input.moveZ.toFixed(2)} blocked=${blockedCell(grid, pose.x, pose.z) ? 1 : 0}`);
      if (trace.length > 8) trace.shift();
      if (status !== "running") break;
      integrate(pose, step.input, grid);
    }
    console.log(`FOLLOW target=${name} status=${status} ticks=${ticks} end=${fmt(pose)} blockedTicks=${blockedTicks} grid=${grid.w}x${grid.h} startBlocked=${blockedCell(grid, points[0]![0], points[0]![2]) ? 1 : 0}${dewedge ? ` dewedge=${dewedge}` : ""}`);
    if (status === "stuck") for (const row of trace) console.log(row);
  }
}

// The 267 rank-2 seat's stuck pose, and the step's creation pose.
run({ x: -22.25, y: 0, z: 27.28 }, "the stuck pose");
run({ x: -14.84, y: 0, z: 21.28 }, "the step creation pose");
