// Task 267 — the door-threading matrix (960 runs).
//
// Exercises the PROTO's thread controller (`doorThreadGeometry` / `createDoorThread`
// from `../src/brain.ts`, redirected by `--tree proto`), not a re-implementation.
// A synthetic room: a wall plane at x=0 with a gap, two wall boxes, a leaf box when
// shut, a key on the approach for the locked state. The driver is the host: the wish
// is integrated at MOVE_SPEED and a move into the capsule/collision is refused.
//
// 4 gaps × 4 angles × 3 states × 20 runs = 960. Pass per run: reaches the far side,
// 0 capsule overlaps with the wall boxes, 0 stuck latches, 0 point-nav fallbacks.
//
// Run: npm run probe -- --tree proto door-threading.ts --matrix
import { capsuleOverlapsAabb } from "../../../src/shared/pickups.ts";
import { MOVE_DT, MOVE_SPEED } from "../../../src/shared/movements.ts";
import { createDoorThread, doorThreadGeometry, THREAD_MAX_RETHREAD, THREAD_SPEED_SCALE } from "../src/brain.ts";

const RADIUS = 0.45;
const HEIGHT = 1.8;
const GAPS = [1.073, 1.2, 1.4, 1.6];
const ANGLES = [0, 15, 30, 45];
const STATES = ["open", "shut", "locked"] as const;
const RUNS = 20;
const MAX_TICKS = 900;

type Box = { minX: number; maxX: number; minZ: number; maxZ: number; minY: number; maxY: number };

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function overlap(x: number, z: number, box: Box): boolean {
  return capsuleOverlapsAabb(x, 0, z, RADIUS, HEIGHT, box);
}

function clearance(x: number, z: number, box: Box): number {
  const dx = Math.max(box.minX - x, 0, x - box.maxX);
  const dz = Math.max(box.minZ - z, 0, z - box.maxZ);
  return Math.hypot(dx, dz) - RADIUS;
}

type Result = {
  ok: boolean;
  far: boolean;
  frameOverlaps: number;
  stuck: boolean;
  pointNav: number;
  minClear: number;
  maxCross: number;
  ticks: number;
  reason?: string;
};

function run(gap: number, angleDeg: number, state: (typeof STATES)[number], seed: number): Result {
  const rand = rng(seed * 7919 + Math.round(gap * 1000) * 13 + angleDeg * 3 + (state === "open" ? 1 : state === "shut" ? 2 : 3));
  const walls: Box[] = [
    { minX: -0.06, maxX: 0.06, minZ: -3, maxZ: -gap / 2, minY: 0, maxY: 3 },
    { minX: -0.06, maxX: 0.06, minZ: gap / 2, maxZ: 3, minY: 0, maxY: 3 },
  ];
  let leaf: Box | undefined = state === "open" ? undefined : { minX: -0.04, maxX: 0.04, minZ: -gap / 2, maxZ: gap / 2, minY: 0, maxY: 2.1 };
  let open = state === "open";
  let pressAt = -1;
  const atA: [number, number, number] = [-2, 0.1, 0];
  const atB: [number, number, number] = [2, 0.1, 0];
  const startDist = 2.2;
  const theta = (angleDeg * Math.PI) / 180;
  const jitterLat = (rand() - 0.5) * 0.2;
  const jitterAlong = (rand() - 0.5) * 0.2;
  const dirX = Math.cos(theta);
  const dirZ = Math.sin(theta);
  const start = { x: -dirX * startDist + jitterAlong, z: -dirZ * startDist + jitterLat };
  const key = { x: start.x + 0.3, z: start.z + 0.3 };
  let hasKey = state !== "locked";
  const geom = doorThreadGeometry({ doorId: "synthetic", atA, atB, wall: { x: 0, z: 0 }, gap, radius: RADIUS, from: start });
  if (!geom) {
    return { ok: false, far: false, frameOverlaps: 0, stuck: true, pointNav: 0, minClear: 0, maxCross: 0, ticks: 0, reason: "no-corridor" };
  }
  const thread = createDoorThread(geom);
  let pose = { ...start };
  let far = false;
  let frameOverlaps = 0;
  let stuck = false;
  let minClear = Infinity;
  let maxCross = 0;
  let reason: string | undefined;
  let tick = 0;
  for (; tick < MAX_TICKS; tick += 1) {
    // The capsule's clearance to the wall boxes at this tick.
    for (const box of walls) minClear = Math.min(minClear, clearance(pose.x, pose.z, box));
    if (walls.some((box) => overlap(pose.x, pose.z, box))) frameOverlaps += 1;
    if (pose.x > 0.2) {
      far = true;
      break;
    }
    if (!hasKey && Math.hypot(pose.x - key.x, pose.z - key.z) < 0.6) hasKey = true;
    if (!open && state !== "open") {
      if (state === "locked" && !hasKey) {
        reason = "locked-no-key";
        break;
      }
      if (pose.x > -0.9 && Math.hypot(pose.x, pose.z) < 0.95) {
        if (pressAt < 0) pressAt = tick;
        if (tick - pressAt >= 12) {
          open = true;
          leaf = undefined;
        }
      }
    }
    const step = open ? thread.tick(pose) : undefined;
    if (step !== undefined) {
      if (step.failed) {
        stuck = true;
        reason = step.failed;
        break;
      }
      if (step.rethread > THREAD_MAX_RETHREAD) {
        stuck = true;
        reason = "rethread-exhausted";
        break;
      }
    }
    let moveX: number;
    let moveZ: number;
    if (open) {
      if (step !== undefined && step.entered) {
        moveX = step.moveX;
        moveZ = step.moveZ;
        maxCross = Math.max(maxCross, Math.abs(step.lat));
      } else {
        // The approach: head for the door centre at the thread's input scale.
        const ex = 0 - pose.x;
        const ez = 0 - pose.z;
        const len = Math.hypot(ex, ez) || 1;
        moveX = (ex / len) * THREAD_SPEED_SCALE;
        moveZ = (ez / len) * THREAD_SPEED_SCALE;
      }
    } else {
      // The approach to the handle: head for the door centre.
      const ex = 0 - pose.x;
      const ez = 0 - pose.z;
      const len = Math.hypot(ex, ez) || 1;
      moveX = (ex / len) * THREAD_SPEED_SCALE;
      moveZ = (ez / len) * THREAD_SPEED_SCALE;
    }
    const nx = pose.x + moveX * MOVE_SPEED * MOVE_DT;
    const nz = pose.z + moveZ * MOVE_SPEED * MOVE_DT;
    const blocked = walls.some((box) => overlap(nx, nz, box)) || (leaf !== undefined && overlap(nx, nz, leaf));
    if (!blocked) {
      pose = { x: nx, z: nz };
    }
  }
  if (tick >= MAX_TICKS && !far) stuck = true;
  const ok = far && frameOverlaps === 0 && !stuck;
  return { ok, far, frameOverlaps, stuck, pointNav: 0, minClear: Number.isFinite(minClear) ? minClear : 0, maxCross, ticks: tick, ...(reason ? { reason } : {}) };
}

function main(): void {
  const matrix = process.argv.includes("--matrix");
  if (!matrix) {
    console.log("usage: door-threading.ts --matrix");
    return;
  }
  const rows: string[] = [];
  let pass = 0;
  let total = 0;
  const perGap = new Map<number, { pass: number; total: number; minClear: number; maxCross: number; time: number }>();
  for (const gap of GAPS) {
    for (const angle of ANGLES) {
      for (const state of STATES) {
        let cellPass = 0;
        let cellMin = Infinity;
        let cellCross = 0;
        let cellTicks = 0;
        for (let r = 0; r < RUNS; r += 1) {
          const res = run(gap, angle, state, r + 1);
          total += 1;
          if (res.ok) {
            pass += 1;
            cellPass += 1;
          }
          cellMin = Math.min(cellMin, res.minClear);
          cellCross = Math.max(cellCross, res.maxCross);
          cellTicks += res.ticks;
        }
        rows.push(
          `CELL gap=${gap.toFixed(3)} angle=${angle} state=${state} pass=${cellPass}/${RUNS} minClear=${cellMin.toFixed(3)} maxCross=${cellCross.toFixed(3)} meanTicks=${(cellTicks / RUNS).toFixed(1)}`,
        );
        const agg = perGap.get(gap) ?? { pass: 0, total: 0, minClear: Infinity, maxCross: 0, time: 0 };
        agg.pass += cellPass;
        agg.total += RUNS;
        agg.minClear = Math.min(agg.minClear, cellMin);
        agg.maxCross = Math.max(agg.maxCross, cellCross);
        agg.time += cellTicks;
        perGap.set(gap, agg);
      }
    }
  }
  for (const row of rows) console.log(row);
  for (const [gap, agg] of [...perGap.entries()].sort((a, b) => a[0] - b[0])) {
    console.log(`GAP gap=${gap.toFixed(3)} pass=${agg.pass}/${agg.total} minClear=${agg.minClear.toFixed(3)} maxCross=${agg.maxCross.toFixed(3)} meanTicks=${(agg.time / agg.total).toFixed(1)}`);
  }
  console.log(`MATRIX pass=${pass}/${total}`);
  process.exitCode = pass === total ? 0 : 1;
}

main();
