// Task 251 — the offline pre-check for the follower walk-grid cell.
//
// Question: does the follower's 0.25 m walk grid stall at the live hall leaf
// (and at the narrowest 1.0472 m leaf), and does a 0.1 m grid cross?
//
// Method: load the real arena, plan the route/legs/path the bot plans, rebuild
// the `gridFor` follower grid (path bbox + 3 m, `navBoxes`) at 0.25 and 0.1,
// then step `createFollower` with a grid-rejecting host surrogate: a move into
// a blocked cell is refused exactly as the host's collision stops the pawn.
// This is an open-loop reproduction of the live stall, not a host run.
//
// Run: node --import ./scripts/ts-ext-register.mjs packages/bot-client/probe/door-grid.ts
//
// Expected (task 251 evidence 1): hall 0.25 → `stuck` at x ≈ -24.66;
// hall 0.1 → `arrived` at x > -22.58; the narrowest door the same shape.
import { loadArena } from "../../../src/server/world-loader.ts";
import { placeAt, type SceneGraph } from "../../../src/shared/scene-graph.ts";
import { planRoute } from "../../../src/shared/nav/route.ts";
import { planLegs } from "../../../src/shared/nav/legs.ts";
import { planPath } from "../../../src/shared/nav/path.ts";
import { buildGrid, navBoxes, type Grid } from "../../../src/shared/nav/grid.ts";
import { createFollower, type FollowInput, type Pose } from "../../../src/shared/nav/follow.ts";
import { MOVE_DT, approachVelocity, wishPlanar } from "../../../src/shared/movements.ts";

type Vec3 = { x: number; y: number; z: number };
type Triple = [number, number, number];

const CELLS = [0.25, 0.1] as const;
const MAX_TICKS = 600;

const loaded = loadArena();
const graph = loaded.sceneGraph as SceneGraph;
// Every leaf open: this probe measures the follower grid, not the door state.
const view = {
  aabbs: loaded.view.aabbs,
  doors: loaded.view.doors.map((door) => ({ ...door, open: true, locked: false })),
  pawnRadius: loaded.view.pawnRadius,
  pawnHeight: loaded.view.pawnHeight,
};
const gate = (): "open" => "open";

function blockedCell(grid: Grid, x: number, z: number): boolean {
  const i = Math.floor((x - grid.minX) / grid.cell);
  const j = Math.floor((z - grid.minZ) / grid.cell);
  if (i < 0 || j < 0 || i >= grid.w || j >= grid.h) return true;
  return grid.blocked[j * grid.w + i] !== 0;
}

/** The host surrogate: accept the wish, refuse the step onto a blocked cell. */
function integrate(pose: Pose, input: FollowInput, grid: Grid): void {
  const wish = wishPlanar(input.moveX, input.moveZ);
  const vel = approachVelocity({ x: pose.vx, z: pose.vz }, wish);
  let nx = pose.x + vel.x * MOVE_DT;
  let nz = pose.z + vel.z * MOVE_DT;
  if (blockedCell(grid, nx, nz)) {
    nx = pose.x;
    nz = pose.z;
    vel.x = 0;
    vel.z = 0;
  }
  pose.x = nx;
  pose.z = nz;
  pose.vx = vel.x;
  pose.vz = vel.z;
  pose.yaw = input.yaw;
}

/** The leaf centre: the hinge is the placement origin, the panel extends along local X. */
function leafCentre(door: { position: [number, number, number]; yaw: number; hinge: string; size: [number, number, number] }): { x: number; z: number } {
  const theta = (door.yaw * Math.PI) / 180;
  const mid = (door.hinge === "left" ? 1 : -1) * door.size[0] * 0.5;
  return {
    x: door.position[0] + mid * Math.cos(theta),
    z: door.position[2] - mid * Math.sin(theta),
  };
}

/** Two points along the leaf normal (local +Z): `outDist` one side, `inDist` the other. */
function acrossLeaf(
  door: { position: [number, number, number]; yaw: number; hinge: string; size: [number, number, number] },
  outDist: number,
  inDist: number,
): { from: Vec3; to: Vec3 } {
  const centre = leafCentre(door);
  const theta = (door.yaw * Math.PI) / 180;
  const nx = Math.sin(theta);
  const nz = Math.cos(theta);
  return {
    from: { x: centre.x + nx * outDist, y: door.position[1], z: centre.z + nz * outDist },
    to: { x: centre.x - nx * inDist, y: door.position[1], z: centre.z - nz * inDist },
  };
}

function fmt(p: Vec3): string {
  return `${p.x.toFixed(2)},${p.z.toFixed(2)}`;
}

function scenario(label: string, from: Vec3, to: Vec3, leaf?: { x: number; z: number; nx: number; nz: number }): void {
  console.log(`\n=== door=${label} from=${fmt(from)} to=${fmt(to)}`);
  const route = planRoute(graph, from, to, gate);
  console.log(`ROUTE door=${label} ok=${route.ok}${route.ok ? ` steps=${route.steps.length}` : ` reason=${route.reason}`}`);
  if (!route.ok) return;
  for (const step of route.steps) console.log(`  step ${step.portal.kind}:${step.from}->${step.to}`);

  const legsAt: Record<string, Triple[]> = {};
  for (const cell of CELLS) {
    const legs = planLegs(graph, view, route, from, { cell });
    console.log(`LEGS door=${label} cell=${cell.toFixed(2)} ok=${legs.ok}${legs.ok ? ` points=${legs.points.length}` : ""}`);
    if (!legs.ok) continue;
    const xs = legs.points.map((p) => p[0]);
    console.log(`  x ${Math.min(...xs).toFixed(2)}..${Math.max(...xs).toFixed(2)} points=${legs.points.map((p) => fmt({ x: p[0], y: p[1], z: p[2] })).join(" ")}`);
    legsAt[String(cell)] = legs.points.map((p) => [p[0], p[1], p[2]] as Triple);
  }
  // The bot's leg planner: default 0.25 (legOpts passes no cell).
  const path = planPath(graph, from, to, gate, { view });
  console.log(`PATH door=${label} ok=${path.ok}${path.ok ? ` points=${path.points.length}` : ` reason=${path.reason}`}`);

  const points = legsAt["0.25"];
  if (!points) return;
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
  const area = { minX: minX - 3, maxX: maxX + 3, minZ: minZ - 3, maxZ: maxZ + 3 };
  const shut = new Set(view.doors.filter((door) => !door.open).map((door) => door.id));
  for (const cell of CELLS) {
    const started = Date.now();
    const grid = buildGrid(area, navBoxes(view, graph, shut), {
      cell,
      radius: view.pawnRadius,
      height: view.pawnHeight,
      baseY: 0,
    });
    const ms = Date.now() - started;
    const follower = createFollower(points, grid, { radius: view.pawnRadius });
    const pose: Pose = { x: points[0]![0], y: points[0]![1], z: points[0]![2], vx: 0, vz: 0, yaw: 0 };
    let status: "running" | "arrived" | "stuck" = "running";
    let ticks = 0;
    let zeroWishTicks = 0;
    let blockedTicks = 0;
    const trace: string[] = [];
    for (; ticks < MAX_TICKS && status === "running"; ticks += 1) {
      if (blockedCell(grid, pose.x, pose.z)) blockedTicks += 1;
      const step = follower.step(pose, [], ticks);
      status = step.status;
      if (step.input.moveX === 0 && step.input.moveZ === 0) zeroWishTicks += 1;
      trace.push(
        `    tick=${ticks} pose=${pose.x.toFixed(3)},${pose.z.toFixed(3)} wish=${step.input.moveX.toFixed(3)},${step.input.moveZ.toFixed(3)} yaw=${step.input.yaw.toFixed(2)} blocked=${blockedCell(grid, pose.x, pose.z) ? 1 : 0}`,
      );
      if (trace.length > 12) trace.shift();
      if (status !== "running") break;
      integrate(pose, step.input, grid);
    }
    const signed = leaf ? (pose.x - leaf.x) * leaf.nx + (pose.z - leaf.z) * leaf.nz : 0;
    const toSigned = leaf ? (to.x - leaf.x) * leaf.nx + (to.z - leaf.z) * leaf.nz : 0;
    const crossed = leaf !== undefined && Math.sign(toSigned) * signed > 0.05;
    console.log(
      `FOLLOW door=${label} cell=${cell.toFixed(2)} status=${status} ticks=${ticks} end=${pose.x.toFixed(2)},${pose.z.toFixed(2)} crossed=${crossed ? 1 : 0} zeroWishTicks=${zeroWishTicks} blockedTicks=${blockedTicks} grid=${grid.w}x${grid.h} ms=${ms}`,
    );
    if (status === "stuck") {
      console.log(`  last ${trace.length} ticks:`);
      for (const row of trace) console.log(row);
      if (leaf && cell === 0.1) {
        const i0 = Math.floor((leaf.x - 0.7 - grid.minX) / grid.cell);
        const i1 = Math.floor((leaf.x + 0.7 - grid.minX) / grid.cell);
        const j0 = Math.floor((leaf.z - 0.5 - grid.minZ) / grid.cell);
        const j1 = Math.floor((leaf.z + 0.5 - grid.minZ) / grid.cell);
        console.log(`  grid ${cell} around door (${leaf.x.toFixed(2)},${leaf.z.toFixed(2)}): x ${i0}..${i1} z ${j0}..${j1}`);
        for (let j = j0; j <= j1; j += 1) {
          let row = "";
          for (let i = i0; i <= i1; i += 1) row += blockedCell(grid, grid.minX + (i + 0.5) * grid.cell, grid.minZ + (j + 0.5) * grid.cell) ? "#" : ".";
          console.log(`    z=${(grid.minZ + (j + 0.5) * grid.cell).toFixed(2)} ${row}`);
        }
      }
    }
  }
}

console.log(`radius=${view.pawnRadius} doors=${view.doors.length} cells=${CELLS.join(",")}`);

// 1. The hall leaf (the run-28 baseline shape; coordinates from 251-door-path.ts).
const hallId = "brutalist-building-1-cbake.door-1-1-9-22-0";
const hall = view.doors.find((door) => door.id === hallId);
if (!hall) {
  console.log(`door=hall MISSING id=${hallId}`);
} else {
  scenario("hall", { x: -24.88, y: 0, z: 27.16 }, { x: -21.5, y: 0, z: 27.9 }, { x: -22.58, z: 27.15, nx: 1, nz: 0 });
  console.log(`  (door ${hall.id} width=${hall.size[0]} yaw=${hall.yaw})`);
}

// 2. The narrowest leaf on the map (1.047216 m). The narrowest portals are
//    stairwell doors: the walk ends 0.9 m inside the leaf, on the flat landing
//    before the steps, so the run measures the leaf, not the 2D surrogate's
//    inability to climb steps.
const narrowestWidth = Math.min(...view.doors.map((door) => door.size[0]));
const candidates = view.doors
  .filter((door) => door.size[0] === narrowestWidth && door.position[1] === 0)
  .sort((a, b) => a.id.localeCompare(b.id));
console.log(`\nnarrowest width=${narrowestWidth} candidates=${candidates.length}`);
let chosen: { id: string; from: Vec3; to: Vec3; leaf: { x: number; z: number; nx: number; nz: number } } | undefined;
for (const door of candidates) {
  const pair = acrossLeaf(door, 2.5, 0.9);
  const fromPlace = placeAt(graph, pair.from.x, pair.from.y, pair.from.z).id;
  const toPlace = placeAt(graph, pair.to.x, pair.to.y, pair.to.z).id;
  const route = planRoute(graph, pair.from, pair.to, gate);
  // Require the planned leg to straddle the leaf plane: a same-place route
  // (both sides outside) walks around the wall, not through the door.
  const centre = leafCentre(door);
  const theta = (door.yaw * Math.PI) / 180;
  const nx = Math.sin(theta);
  const nz = Math.cos(theta);
  const plane = centre.x * nx + centre.z * nz;
  const legs = route.ok ? planLegs(graph, view, route, pair.from, { cell: 0.25 }) : undefined;
  const proj = legs?.ok ? legs.points.map((p) => p[0] * nx + p[2] * nz) : [];
  const crosses = proj.length > 0 && Math.min(...proj) < plane - 0.3 && Math.max(...proj) > plane + 0.3;
  console.log(
    `  try ${door.id} from=${fmt(pair.from)}(${fromPlace}) to=${fmt(pair.to)}(${toPlace}) route=${route.ok} crosses=${crosses ? 1 : 0}`,
  );
  if (route.ok && legs?.ok && crosses) {
    chosen = { id: door.id, from: pair.from, to: pair.to, leaf: { ...centre, nx, nz } };
    break;
  }
}
if (!chosen) {
  console.log("door=narrowest no connected candidate");
} else {
  console.log(`door=narrowest id=${chosen.id}`);
  scenario("narrowest", chosen.from, chosen.to, chosen.leaf);
}
