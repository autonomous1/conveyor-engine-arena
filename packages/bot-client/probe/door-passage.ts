// Task 256 — the portal-passage spike, offline.
//
// Question: can a 0.25 m follower grid be carved free along an open door portal
// (opening wider than the pawn) so the follower crosses the leaf, avoiding the
// 0.1 m raster and its alignment lottery?
//
// Method: load the real arena; planRoute/planLegs the hall leaf and the narrowest
// 1.0472 m leaf; build the follower grid the bot builds (`gridFor` area = path
// bbox + 3 m, `navBoxes`, cell 0.25, r = 0.45); carve the open door portals whose
// free strip exceeds MARGIN; step `createFollower` with a grid-rejecting host
// surrogate. Each door runs twice (no carve / carve). A synthetic 0.8 m portal
// (strip < 0) must not carve and must not pass.
//
// Run: node --import ./scripts/ts-ext-register.mjs packages/bot-client/probe/door-passage.ts
//
// The carve here is the executable spec; `proto/brain.ts` carries the same
// function for the live run (walks only, prototype).
import { loadArena } from "../../../src/server/world-loader.ts";
import { placeAt, type SceneGraph } from "../../../src/shared/scene-graph.ts";
import type { ScenePortal } from "../../../src/shared/scene-graph.ts";
import { planRoute } from "../../../src/shared/nav/route.ts";
import { planLegs } from "../../../src/shared/nav/legs.ts";
import { buildGrid, navBoxes, type Grid } from "../../../src/shared/nav/grid.ts";
import { createFollower, type FollowInput, type Pose } from "../../../src/shared/nav/follow.ts";
import { MOVE_DT, approachVelocity, wishPlanar } from "../../../src/shared/movements.ts";
import { capsuleOverlapsAabb } from "../../../src/shared/pickups.ts";

type Vec3 = { x: number; y: number; z: number };
type Triple = [number, number, number];
type Box = { minX: number; maxX: number; minZ: number; maxZ: number; minY: number; maxY: number; source?: string };

const CELL = 0.25;
const MARGIN = 0.05;
const EXTEND = 0.2;
const MAX_TICKS = 600;

const loaded = loadArena();
const graph = loaded.sceneGraph as SceneGraph;
const view = {
  aabbs: loaded.view.aabbs,
  doors: loaded.view.doors.map((door) => ({ ...door, open: true, locked: false })),
  pawnRadius: loaded.view.pawnRadius,
  pawnHeight: loaded.view.pawnHeight,
};
const gate = (): "open" => "open";

// --- carve (mirror of proto/brain.ts `carvePassages`) ----------------------

function pointSegDist(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  const len2 = dx * dx + dz * dz;
  const t = len2 > 1e-12 ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / len2)) : 0;
  return Math.hypot(px - (ax + dx * t), pz - (az + dz * t));
}

function pointBoxDist(px: number, pz: number, minX: number, maxX: number, minZ: number, maxZ: number): number {
  const dx = Math.max(minX - px, 0, px - maxX);
  const dz = Math.max(minZ - pz, 0, pz - maxZ);
  return Math.hypot(dx, dz);
}

/** Exact XZ distance from an axis-aligned cell to a segment (both convex). */
function segBoxDist(minX: number, maxX: number, minZ: number, maxZ: number, ax: number, az: number, bx: number, bz: number): number {
  return Math.min(
    pointSegDist(minX, minZ, ax, az, bx, bz),
    pointSegDist(minX, maxZ, ax, az, bx, bz),
    pointSegDist(maxX, minZ, ax, az, bx, bz),
    pointSegDist(maxX, maxZ, ax, az, bx, bz),
    pointBoxDist(ax, az, minX, maxX, minZ, maxZ),
    pointBoxDist(bx, bz, minX, maxX, minZ, maxZ),
  );
}

/** Clears the grid cells that overlap the open portals' free strips. */
function carvePassages(grid: Grid, portals: readonly ScenePortal[], radius: number): { rows: string[]; total: number } {
  const rows: string[] = [];
  let total = 0;
  for (const portal of portals) {
    if (portal.kind !== "door") continue;
    const strip = portal.width - 2 * radius;
    if (!(strip > MARGIN)) continue;
    const half = strip / 2;
    let ax = portal.at.a[0]!;
    let az = portal.at.a[2]!;
    let bx = portal.at.b[0]!;
    let bz = portal.at.b[2]!;
    const len = Math.hypot(bx - ax, bz - az);
    if (!(len > 1e-6)) continue;
    const ux = (bx - ax) / len;
    const uz = (bz - az) / len;
    ax -= ux * EXTEND;
    az -= uz * EXTEND;
    bx += ux * EXTEND;
    bz += uz * EXTEND;
    const i0 = Math.max(0, Math.floor((Math.min(ax, bx) - half - grid.minX) / grid.cell) - 1);
    const i1 = Math.min(grid.w - 1, Math.floor((Math.max(ax, bx) + half - grid.minX) / grid.cell) + 1);
    const j0 = Math.max(0, Math.floor((Math.min(az, bz) - half - grid.minZ) / grid.cell) - 1);
    const j1 = Math.min(grid.h - 1, Math.floor((Math.max(az, bz) + half - grid.minZ) / grid.cell) + 1);
    let cells = 0;
    for (let j = j0; j <= j1; j += 1) {
      for (let i = i0; i <= i1; i += 1) {
        const minX = grid.minX + i * grid.cell;
        const minZ = grid.minZ + j * grid.cell;
        if (segBoxDist(minX, minX + grid.cell, minZ, minZ + grid.cell, ax, az, bx, bz) > half + 1e-9) continue;
        const idx = j * grid.w + i;
        if (grid.blocked[idx] !== 0) {
          grid.blocked[idx] = 0;
          cells += 1;
        }
      }
    }
    rows.push(`PASSAGE door=${portal.door ?? portal.id} width=${portal.width.toFixed(3)} strip=${strip.toFixed(3)} cells=${cells}`);
    total += cells;
  }
  return { rows, total };
}

// --- follower / host surrogate ---------------------------------------------

function blockedCell(grid: Grid, x: number, z: number): boolean {
  const i = Math.floor((x - grid.minX) / grid.cell);
  const j = Math.floor((z - grid.minZ) / grid.cell);
  if (i < 0 || j < 0 || i >= grid.w || j >= grid.h) return true;
  return grid.blocked[j * grid.w + i] !== 0;
}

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

/** The wall boxes flanking the leaf (not the leaf: it has no AABB). */
function framesNear(aabbs: ReadonlyArray<{ minX: number; maxX: number; minZ: number; maxZ: number; minY?: number; maxY?: number }>, portals: readonly ScenePortal[]): Box[] {
  const out: Box[] = [];
  for (const portal of portals) {
    const ax = portal.at.a[0]!;
    const az = portal.at.a[2]!;
    const bx = portal.at.b[0]!;
    const bz = portal.at.b[2]!;
    for (const box of aabbs) {
      const cx = (box.minX + box.maxX) / 2;
      const cz = (box.minZ + box.maxZ) / 2;
      if (pointSegDist(cx, cz, ax, az, bx, bz) > portal.width / 2 + 0.9) continue;
      if ((box.maxY ?? 0) <= 0.05) continue;
      const framed: Box = { minX: box.minX, maxX: box.maxX, minZ: box.minZ, maxZ: box.maxZ, minY: box.minY ?? 0, maxY: box.maxY ?? view.pawnHeight };
      if (!out.includes(framed)) out.push(framed);
    }
  }
  return out;
}

function leafCrossed(pose: Vec3, to: Vec3, portal: ScenePortal): boolean {
  // The portal `at` segment runs along the crossing direction (side to side).
  const ax = portal.at.a[0]!;
  const az = portal.at.a[2]!;
  const bx = portal.at.b[0]!;
  const bz = portal.at.b[2]!;
  const len = Math.hypot(bx - ax, bz - az);
  if (!(len > 1e-9)) return false;
  const ux = (bx - ax) / len;
  const uz = (bz - az) / len;
  const cx = (ax + bx) / 2;
  const cz = (az + bz) / 2;
  const sideTo = Math.sign((to.x - cx) * ux + (to.z - cz) * uz);
  return sideTo * ((pose.x - cx) * ux + (pose.z - cz) * uz) > 0.05;
}

function run(label: string, from: Vec3, to: Vec3, doorId: string, carve: boolean): void {
  const route = planRoute(graph, from, to, gate);
  if (!route.ok) {
    console.log(`RUN door=${label} route=FAIL reason=${route.reason}`);
    return;
  }
  const routePortal = route.steps.map((step) => step.portal).find((portal) => portal.kind === "door" && (portal.door ?? portal.id) === doorId);
  if (!routePortal) {
    console.log(`RUN door=${label} portal=FAIL steps=${route.steps.map((s) => `${s.portal.kind}:${s.portal.id}`).join(",")}`);
    return;
  }
  console.log(`ROUTE door=${label} steps=${route.steps.map((s) => `${s.portal.kind}:${s.from}->${s.to}`).join(" | ")}`);
  const legs = planLegs(graph, view, route, from, { cell: CELL });
  if (!legs.ok) {
    console.log(`RUN door=${label} legs=FAIL`);
    return;
  }
  const points = legs.points.map((p) => [p[0], p[1], p[2]] as Triple);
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
  const started = Date.now();
  const grid = buildGrid(
    { minX: minX - 3, maxX: maxX + 3, minZ: minZ - 3, maxZ: maxZ + 3 },
    navBoxes(view, graph, new Set()),
    { cell: CELL, radius: view.pawnRadius, height: view.pawnHeight, baseY: 0 },
  );
  const gridMs = Date.now() - started;
  const carved = carve ? carvePassages(grid, [routePortal], view.pawnRadius) : { rows: [] as string[], total: 0 };
  const rows = carved.rows;
  const frames = framesNear(view.aabbs, [routePortal]);
  const follower = createFollower(points, grid, { radius: view.pawnRadius });
  const pose: Pose = { x: points[0]![0], y: points[0]![1], z: points[0]![2], vx: 0, vz: 0, yaw: 0 };
  let status: "running" | "arrived" | "stuck" = "running";
  let ticks = 0;
  let zeroWishTicks = 0;
  let blockedTicks = 0;
  let frameOverlap = 0;
  const trace: string[] = [];
  for (; ticks < MAX_TICKS && status === "running"; ticks += 1) {
    if (blockedCell(grid, pose.x, pose.z)) blockedTicks += 1;
    for (const box of frames) {
      if (capsuleOverlapsAabb(pose.x, pose.y, pose.z, view.pawnRadius, view.pawnHeight, box)) {
        frameOverlap += 1;
        break;
      }
    }
    const step = follower.step(pose, [], ticks);
    status = step.status;
    if (step.input.moveX === 0 && step.input.moveZ === 0) zeroWishTicks += 1;
    trace.push(`    tick=${ticks} pose=${pose.x.toFixed(3)},${pose.z.toFixed(3)} wish=${step.input.moveX.toFixed(3)},${step.input.moveZ.toFixed(3)} blocked=${blockedCell(grid, pose.x, pose.z) ? 1 : 0}`);
    if (trace.length > 12) trace.shift();
    if (status !== "running") break;
    integrate(pose, step.input, grid);
  }
  const crossed = leafCrossed(pose, to, routePortal) ? 1 : 0;
  for (const row of rows) console.log(row);
  console.log(
    `RUN door=${label} carve=${carve ? 1 : 0} status=${status} ticks=${ticks} end=${pose.x.toFixed(2)},${pose.z.toFixed(2)} crossed=${crossed} frameOverlap=${frameOverlap} blockedTicks=${blockedTicks} zeroWishTicks=${zeroWishTicks} grid=${grid.w}x${grid.h} gridMs=${gridMs}`,
  );
  if (status === "stuck") {
    console.log(`  last ${trace.length} ticks:`);
    for (const row of trace) console.log(row);
    const cx = routePortal.at.a[0];
    const cz = (routePortal.at.a[2] + routePortal.at.b[2]) / 2;
    const i0 = Math.floor((cx - 0.6 - grid.minX) / grid.cell);
    const i1 = Math.floor((cx + 0.6 - grid.minX) / grid.cell);
    const j0 = Math.floor((cz - 0.6 - grid.minZ) / grid.cell);
    const j1 = Math.floor((cz + 0.6 - grid.minZ) / grid.cell);
    console.log(`  grid around portal (${cx.toFixed(2)},${cz.toFixed(2)}):`);
    for (let j = j0; j <= j1; j += 1) {
      let row = "";
      for (let i = i0; i <= i1; i += 1) row += blockedCell(grid, grid.minX + (i + 0.5) * grid.cell, grid.minZ + (j + 0.5) * grid.cell) ? "#" : ".";
      console.log(`    z=${(grid.minZ + (j + 0.5) * grid.cell).toFixed(2)} ${row}`);
    }
  }
}

// --- the two real leaves ---------------------------------------------------

const hallId = "brutalist-building-1-cbake.door-1-1-9-22-0";
const hallDoor = view.doors.find((door) => door.id === hallId);
if (!hallDoor) {
  console.log(`door=hall MISSING id=${hallId}`);
} else {
  console.log(`\n=== hall width=${hallDoor.size[0]} strip=${(hallDoor.size[0] - 2 * view.pawnRadius).toFixed(4)}`);
  run("hall", { x: -24.88, y: 0, z: 27.16 }, { x: -21.5, y: 0, z: 27.9 }, hallId, false);
  run("hall", { x: -24.88, y: 0, z: 27.16 }, { x: -21.5, y: 0, z: 27.9 }, hallId, true);
}

const narrowId = "brutalist-building-2-cbake.door-1-1-9";
const narrow = view.doors.find((door) => door.id === narrowId);
if (!narrow) {
  console.log(`door=narrowest MISSING id=${narrowId}`);
} else {
  // The real portal `at` runs across the wall; stand 2.5 m outside its b end and
  // aim 0.25 m past the wall's far face (z = 0.8), before the s1 steps.
  const cx = narrow.position[0] + (narrow.hinge === "left" ? 1 : -1) * narrow.size[0] * 0.5 * Math.cos((narrow.yaw * Math.PI) / 180);
  const cz = narrow.position[2] - (narrow.hinge === "left" ? 1 : -1) * narrow.size[0] * 0.5 * Math.sin((narrow.yaw * Math.PI) / 180);
  const from = { x: cx, y: 0, z: -0.54702 - 2.5 };
  const to = { x: cx, y: 0, z: 0.8 };
  console.log(`\n=== narrowest width=${narrow.size[0]} strip=${(narrow.size[0] - 2 * view.pawnRadius).toFixed(4)} from=${from.x.toFixed(2)},${from.z.toFixed(2)} to=${to.x.toFixed(2)},${to.z.toFixed(2)}`);
  run("narrowest", from, to, narrowId, false);
  run("narrowest", from, to, narrowId, true);
}

// --- synthetic 0.8 m portal: strip < 0, must not carve ---------------------

const synthFrames: Box[] = [
  { minX: 4.8, maxX: 5, minZ: 0, maxZ: 1.6, minY: 0, maxY: 2.1 },
  { minX: 4.8, maxX: 5, minZ: 2.4, maxZ: 4, minY: 0, maxY: 2.1 },
];
const synthPortal: ScenePortal = {
  id: "synthetic-0.8",
  kind: "door",
  a: "synthetic.a",
  b: "synthetic.b",
  door: "synthetic-0.8",
  at: { a: [4.6, 0, 2], b: [5.4, 0, 2] },
  width: 0.8,
  cost: 1,
};
const synthGrid = buildGrid({ minX: 0, maxX: 10, minZ: 0, maxZ: 4 }, synthFrames, {
  cell: CELL,
  radius: view.pawnRadius,
  height: view.pawnHeight,
  baseY: 0,
});
const synthCarve = carvePassages(synthGrid, [synthPortal], view.pawnRadius);
const synthPath: Triple[] = [[2, 0, 2], [8, 0, 2]];
const synthFollower = createFollower(synthPath, synthGrid, { radius: view.pawnRadius });
const synthPose: Pose = { x: 2, y: 0, z: 2, vx: 0, vz: 0, yaw: 0 };
let synthStatus: "running" | "arrived" | "stuck" = "running";
let synthTicks = 0;
for (; synthTicks < MAX_TICKS && synthStatus === "running"; synthTicks += 1) {
  const step = synthFollower.step(synthPose, [], synthTicks);
  synthStatus = step.status;
  if (synthStatus !== "running") break;
  integrate(synthPose, step.input, synthGrid);
}
for (const row of synthCarve.rows) console.log(row);
console.log(
  `RUN door=synthetic0.8 carve=1 status=${synthStatus} ticks=${synthTicks} end=${synthPose.x.toFixed(2)},${synthPose.z.toFixed(2)} crossed=${leafCrossed(synthPose, { x: 8, y: 0, z: 2 }, synthPortal) ? 1 : 0} cells=${synthCarve.total} strip=${(0.8 - 2 * view.pawnRadius).toFixed(3)}`,
);
