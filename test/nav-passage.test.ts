import assert from "node:assert/strict";
import test from "node:test";
import { MOVE_DT, approachVelocity, wishPlanar } from "../dist/shared/movements.js";
import { buildGrid } from "../dist/shared/nav/grid.js";
import {
  createFollower,
  doorPassage,
  type FollowInput,
  type Passage,
  type Pose,
} from "../dist/shared/nav/follow.js";
import { capsuleOverlapsAabb } from "../dist/shared/pickups.js";
import { portalGap } from "../packages/bot-client/src/brain.ts";
import type { ScenePortal } from "../dist/shared/scene-graph.js";

const RADIUS = 0.45;
const HEIGHT = 1.8;
/** The hall leaf: two 0.2 m frames, 1.073 m gap. */
const GAP = 1.073;
const AREA = { minX: 0, minZ: 0, maxX: 10, maxZ: 4 };
const FRAMES = [
  { minX: 4.8, maxX: 5, minZ: 0, maxZ: 2 - GAP / 2, minY: 0, maxY: 2.1 },
  { minX: 4.8, maxX: 5, minZ: 2 + GAP / 2, maxZ: 4, minY: 0, maxY: 2.1 },
];
const PATH: Array<[number, number, number]> = [[2, 0, 2], [8, 0, 2]];
/** The crossing line through the leaf, from the near landing to the far one. */
const PORTAL = {
  kind: "door",
  width: GAP,
  at: { a: [4.3, 0, 2], b: [5.7, 0, 2] },
} as unknown as ScenePortal;

type Box = (typeof FRAMES)[number];

function gridOf(cell: number) {
  return buildGrid(AREA, FRAMES, { cell, radius: RADIUS, height: HEIGHT, baseY: 0 });
}

function poseAt(x: number, z: number): Pose {
  return { x, y: 0, z, vx: 0, vz: 0, yaw: 0 };
}

/** The host surrogate: accept the step unless the capsule overlaps a frame. */
function integrate(pose: Pose, input: FollowInput, frames: readonly Box[]): void {
  const wish = wishPlanar(input.moveX, input.moveZ);
  const vel = approachVelocity({ x: pose.vx, z: pose.vz }, wish);
  let nx = pose.x + vel.x * MOVE_DT;
  let nz = pose.z + vel.z * MOVE_DT;
  if (frames.some((frame) => capsuleOverlapsAabb(nx, pose.y, nz, RADIUS, HEIGHT, frame))) {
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

function run(path: ReadonlyArray<readonly [number, number, number]>, grid: ReturnType<typeof gridOf>, passages?: readonly Passage[]) {
  const follower = createFollower(path, grid, passages ? { radius: RADIUS, passages } : { radius: RADIUS });
  const pose = poseAt(path[0]![0], path[0]![2]);
  let status: "running" | "arrived" | "stuck" = "running";
  let overlap = "";
  let tick = 0;
  for (; tick < 200 && status === "running"; tick += 1) {
    const step = follower.step(pose, [], tick);
    status = step.status;
    if (status !== "running") break;
    integrate(pose, step.input, FRAMES);
    for (const frame of FRAMES) {
      if (capsuleOverlapsAabb(pose.x, pose.y, pose.z, RADIUS, HEIGHT, frame)) {
        overlap = `tick=${tick} pose=${pose.x.toFixed(2)},${pose.z.toFixed(2)}`;
      }
    }
  }
  return { status, tick, overlap, pose };
}

test("follower_crosses_a_0_25_door_with_a_passage", () => {
  const grid = gridOf(0.25);
  // The 251 baseline: the 0.25 raster blocks the strip, so the walk oscillates.
  const baseline = run(PATH, grid);
  assert.equal(baseline.status, "stuck", `baseline ${baseline.status} at ${baseline.pose.x.toFixed(2)},${baseline.pose.z.toFixed(2)}`);

  const passage = doorPassage(PORTAL, RADIUS, GAP);
  assert.ok(passage, "the 1.073 m leaf leaves a 0.173 m strip");
  const crossed = run(PATH, grid, [passage]);
  assert.equal(crossed.status, "arrived", `crossed ${crossed.status} at ${crossed.pose.x.toFixed(2)},${crossed.pose.z.toFixed(2)}`);
  assert.equal(crossed.overlap, "", `the capsule overlapped a frame: ${crossed.overlap}`);
});

test("passage_does_not_free_the_frame", () => {
  const passage = doorPassage(PORTAL, RADIUS, GAP);
  assert.ok(passage);
  // The builder's half-width is exactly the free half-strip (no inset, no bloom).
  assert.ok(Math.abs(passage.halfWidth - ((GAP - 2 * RADIUS) / 2 - 0.005)) < 1e-9, `halfWidth ${passage.halfWidth}`);
  // A point 0.01 m outside the strip is capsule-overlapping, so the passage must not claim it.
  const outsideZ = 2 + passage.halfWidth + 0.01;
  assert.equal(capsuleOverlapsAabb(4.9, 0, outsideZ, RADIUS, HEIGHT, FRAMES[1]!), true);
  // A strip of 0.05 (or less) is not a passage.
  assert.equal(doorPassage({ ...PORTAL, width: 0.90 } as ScenePortal, RADIUS, 0.90), undefined);
  assert.equal(doorPassage({ ...PORTAL, width: 0.8 } as ScenePortal, RADIUS, 0.8), undefined);
  assert.equal(doorPassage({ ...PORTAL, kind: "elevator" } as ScenePortal, RADIUS, GAP), undefined);
});

test("passage_rejects_a_cell_crossing", () => {
  // The 256 bug: a cell the portal line crosses must be freed by the point test,
  // not by clearing the whole cell. The grid stays untouched; a path 0.01 m
  // outside the strip is still blocked.
  const grid = gridOf(0.25);
  const cellI = Math.floor((4.25 - AREA.minX) / grid.cell);
  const cellJ = Math.floor((2 - AREA.minZ) / grid.cell);
  assert.notEqual(grid.blocked[cellJ * grid.w + cellI], 0, "the crossing cell is blocked at 0.25");
  const passage = doorPassage(PORTAL, RADIUS, GAP);
  assert.ok(passage);
  const crossed = run(PATH, grid, [passage]);
  assert.equal(crossed.status, "arrived");
  assert.notEqual(grid.blocked[cellJ * grid.w + cellI], 0, "the point test must not mutate the grid");
  const offsetZ = 2 + passage.halfWidth + 0.01;
  const offset = run([[2, 0, offsetZ], [8, 0, offsetZ]], grid, [passage]);
  assert.equal(offset.status, "stuck", `the offset path crossed at ${offset.pose.x.toFixed(2)},${offset.pose.z.toFixed(2)}`);
});

const FRAMES_1070 = [
  { ...FRAMES[0]!, maxZ: 2 - 1.070 / 2 },
  { ...FRAMES[1]!, minZ: 2 + 1.070 / 2 },
];

test("portalGap_returns_the_wall_gap_not_the_width", () => {
  assert.ok(Math.abs(portalGap(FRAMES, PORTAL, { x: 4.9, z: 2 }) - 1.073) < 1e-9);
  assert.ok(Math.abs(portalGap(FRAMES_1070, PORTAL, { x: 4.9, z: 2 }) - 1.070) < 1e-9);
  const gap = portalGap(FRAMES_1070, PORTAL, { x: 4.9, z: 2 });
  assert.ok(Math.abs(doorPassage(PORTAL, 0.40, gap)!.halfWidth - 0.130) < 1e-9);
  assert.ok(Math.abs(doorPassage(PORTAL, 0.45, 1.070)!.halfWidth - 0.080) < 1e-9);
  assert.equal(doorPassage(PORTAL, 0.45, 0.91), undefined);
  assert.ok(Math.abs(doorPassage(PORTAL, 0.45, 1.073)!.halfWidth - 0.0815) < 1e-9);
});

test("doorPassage_at_30deg_is_capsule_clear_at_the_live_half", () => {
  const angle = Math.PI / 6;
  const p40 = doorPassage(PORTAL, 0.40, 1.070);
  assert.ok(p40);
  const lat40 = { x: 4.9 - Math.sin(angle) * p40.halfWidth, z: 2 + Math.cos(angle) * p40.halfWidth };
  assert.equal(capsuleOverlapsAabb(lat40.x, 0, lat40.z, 0.40, HEIGHT, FRAMES[1]!), false);
  const p45 = doorPassage(PORTAL, 0.45, 1.070);
  assert.ok(p45);
  const lat45 = { x: 4.9 - Math.sin(angle) * p45.halfWidth, z: 2 + Math.cos(angle) * p45.halfWidth };
  assert.equal(capsuleOverlapsAabb(lat45.x, 0, lat45.z, 0.45, HEIGHT, FRAMES[1]!), false);
});
