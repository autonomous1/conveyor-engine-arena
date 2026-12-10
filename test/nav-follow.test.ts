import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { doorUseVolume, pickDoorForUse, type DoorRuntime } from "../dist/shared/doors.js";
import { MOVE_DT, MOVE_SPEED, approachVelocity, wishPlanar } from "../dist/shared/movements.js";
import { buildGrid, findLocalPath, type Grid } from "../dist/shared/nav/grid.js";
import { createFollower, doorStand, shouldYield, wishTo, type FollowInput, type FollowPawn, type Pose } from "../dist/shared/nav/follow.js";
import { capsuleOverlapsAabb } from "../dist/shared/pickups.js";

const root = path.join(import.meta.dirname, "..");
const ROOM_DOOR = "brutalist-building-2-cbake.room-a-1-5-8-6-2.door-1-1-9-22-5";
const PAWN_RADIUS = 0.5;
const PAWN_HEIGHT = 1.8;

type Box = { minX: number; maxX: number; minZ: number; maxZ: number; minY?: number; maxY?: number };

function gridOf(
  area: { minX: number; maxX: number; minZ: number; maxZ: number },
  boxes: readonly Box[] = [],
  radius = PAWN_RADIUS,
): Grid {
  return buildGrid(area, boxes, { cell: 0.25, radius, height: PAWN_HEIGHT, baseY: 0 });
}

function lengthOf(path: ReadonlyArray<readonly [number, number, number]>): number {
  let total = 0;
  for (let i = 1; i < path.length; i += 1) {
    const a = path[i - 1]!;
    const b = path[i]!;
    total += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  }
  return total;
}

/** Host tick, plus a blocked cell rejecting the step the way a wall stops the pawn. */
function integrate(pose: Pose, input: FollowInput, grid: Grid): void {
  const wish = wishPlanar(input.moveX, input.moveZ);
  const vel = approachVelocity({ x: pose.vx, z: pose.vz }, wish);
  let nx = pose.x + vel.x * MOVE_DT;
  let nz = pose.z + vel.z * MOVE_DT;
  const i = Math.floor((nx - grid.minX) / grid.cell);
  const j = Math.floor((nz - grid.minZ) / grid.cell);
  const bad = i < 0 || j < 0 || i >= grid.w || j >= grid.h || grid.blocked[j * grid.w + i] !== 0;
  if (bad) {
    nx = pose.x;
    nz = pose.z;
    vel.x = 0;
    vel.z = 0;
  }
  const fi = Math.floor((nx - grid.minX) / grid.cell);
  const fj = Math.floor((nz - grid.minZ) / grid.cell);
  if (fi >= 0 && fj >= 0 && fi < grid.w && fj < grid.h) pose.y = grid.floor[fj * grid.w + fi] ?? pose.y;
  pose.x = nx;
  pose.z = nz;
  pose.vx = vel.x;
  pose.vz = vel.z;
  pose.yaw = input.yaw;
}

function poseAt(x: number, z: number, y = 0): Pose {
  return { x, y, z, vx: 0, vz: 0, yaw: 0 };
}

test("wishTo faces world +Z when the target is straight ahead", () => {
  const wish = wishTo(poseAt(0, 0), { x: 0, z: 4 }, 1);
  assert.ok(Math.abs(wish.yaw) < 1e-9);
  assert.ok(Math.abs(wish.moveX) < 1e-9);
  assert.ok(wish.moveZ > 0.99);
});

test("an L path arrives inside the time budget and stops short of 0.3 m", () => {
  const path: Array<[number, number, number]> = [[0.5, 0, 0.5], [8, 0, 0.5], [8, 0, 8]];
  const grid = gridOf({ minX: -1, maxX: 10, minZ: -1, maxZ: 10 });
  const limit = Math.ceil((1.2 * (lengthOf(path) / MOVE_SPEED) + 1) / MOVE_DT);
  const pose = poseAt(0.5, 0.5);
  const follower = createFollower(path, grid, { radius: PAWN_RADIUS });
  let status = "running";
  let tick = 0;
  for (; tick < limit; tick += 1) {
    const step = follower.step(pose, [], tick);
    status = step.status;
    if (status !== "running") break;
    integrate(pose, step.input, grid);
  }
  assert.equal(status, "arrived");
  assert.ok(tick < limit, `arrived at tick ${tick}, budget ${limit}`);
  const overshoot = Math.hypot(pose.x - 8, pose.z - 8);
  assert.ok(overshoot < 0.3, `overshoot ${overshoot}`);
});

test("a static pawn on the path is passed with body clearance", () => {
  const grid = gridOf({ minX: -2, maxX: 12, minZ: -2, maxZ: 4 });
  const pawn: FollowPawn = { x: 5, z: 1, radius: PAWN_RADIUS };
  const pose = poseAt(0, 1);
  const follower = createFollower([[0, 0, 1], [10, 0, 1]], grid, { radius: PAWN_RADIUS });
  let status = "running";
  let closest = Infinity;
  for (let tick = 0; tick < 400 && status === "running"; tick += 1) {
    closest = Math.min(closest, Math.hypot(pose.x - pawn.x, pose.z - pawn.z));
    const step = follower.step(pose, [pawn], tick);
    status = step.status;
    if (status !== "running") break;
    integrate(pose, step.input, grid);
  }
  assert.equal(status, "arrived");
  assert.ok(closest >= PAWN_RADIUS + pawn.radius, `clearance ${closest}`);
});

test("a blocked cell on the right passes the pawn on the left", () => {
  const wall: Box = { minX: -1.7, maxX: -0.9, minZ: -1, maxZ: 12, minY: 0, maxY: 2 };
  const grid = gridOf({ minX: -3, maxX: 4, minZ: -1, maxZ: 12 }, [wall]);
  const pawn: FollowPawn = { x: 0, z: 5, radius: PAWN_RADIUS };
  const pose = poseAt(0, 0);
  const follower = createFollower([[0, 0, 0], [0, 0, 10]], grid, { radius: PAWN_RADIUS });
  let status = "running";
  let closest = Infinity;
  let passX = 0;
  for (let tick = 0; tick < 400 && status === "running"; tick += 1) {
    const apart = Math.hypot(pose.x - pawn.x, pose.z - pawn.z);
    if (apart < closest) {
      closest = apart;
      passX = pose.x;
    }
    const step = follower.step(pose, [pawn], tick);
    status = step.status;
    if (status !== "running") break;
    integrate(pose, step.input, grid);
  }
  assert.equal(status, "arrived");
  assert.ok(closest >= PAWN_RADIUS + pawn.radius, `clearance ${closest}`);
  assert.ok(passX > 0.2, `passed at x ${passX}`);
});

test("a wall straight ahead reports stuck between 40 and 60 ticks", () => {
  const area = { minX: 0, maxX: 8, minZ: 0, maxZ: 2 };
  const wall: Box = { minX: 3, maxX: 3.25, minZ: -1, maxZ: 3, minY: 0, maxY: 2 };
  const grid = gridOf(area, [wall]);
  const pose = poseAt(0.4, 1);
  const follower = createFollower([[0.4, 0, 1], [7, 0, 1]], grid, { radius: PAWN_RADIUS });
  let status = "running";
  let tick = 0;
  for (; tick < 80 && status === "running"; tick += 1) {
    const step = follower.step(pose, [], tick);
    status = step.status;
    if (status !== "running") break;
    integrate(pose, step.input, grid);
  }
  assert.equal(status, "stuck");
  assert.ok(tick >= 40 && tick <= 60, `stuck at tick ${tick}, pose ${pose.x}, ${pose.z}`);
});

test("two bots crossing head-on both arrive on their right", () => {
  const grid = gridOf({ minX: -4, maxX: 4, minZ: -1, maxZ: 13 });
  const a = poseAt(0, 0);
  const b = poseAt(0, 12);
  b.yaw = Math.PI;
  const followA = createFollower([[0, 0, 0], [0, 0, 12]], grid, { radius: PAWN_RADIUS });
  const followB = createFollower([[0, 0, 12], [0, 0, 0]], grid, { radius: PAWN_RADIUS });
  let statusA = "running";
  let statusB = "running";
  let closest = Infinity;
  let ax = 0;
  let bx = 0;
  for (let tick = 0; tick < 500 && (statusA === "running" || statusB === "running"); tick += 1) {
    const apart = Math.hypot(a.x - b.x, a.z - b.z);
    if (apart < closest) {
      closest = apart;
      ax = a.x;
      bx = b.x;
    }
    const otherA: FollowPawn = { x: b.x, z: b.z, radius: PAWN_RADIUS };
    const otherB: FollowPawn = { x: a.x, z: a.z, radius: PAWN_RADIUS };
    if (statusA === "running") {
      const step = followA.step(a, [otherA], tick);
      statusA = step.status;
      if (statusA === "running") integrate(a, step.input, grid);
    }
    if (statusB === "running") {
      const step = followB.step(b, [otherB], tick);
      statusB = step.status;
      if (statusB === "running") integrate(b, step.input, grid);
    }
  }
  assert.equal(statusA, "arrived");
  assert.equal(statusB, "arrived");
  assert.ok(closest >= PAWN_RADIUS * 2, `clearance ${closest}`);
  assert.ok(ax < bx, `pass sides ${ax}, ${bx}`);
});

test("a step stack from the grid fixture is climbed without a stuck report", () => {
  const steps: Box[] = [];
  for (let i = 0; i < 11; i += 1) {
    const top = 0.25 * (i + 1);
    steps.push({ minX: i * 0.4, maxX: (i + 1) * 0.4, minZ: 0, maxZ: 1.5, minY: top - 0.25, maxY: top });
  }
  const grid = gridOf({ minX: -1, maxX: 5, minZ: -0.25, maxZ: 1.75 }, steps, 0.3);
  const path = findLocalPath(grid, { x: -0.5, z: 0.75 }, { x: 4.2, z: 0.75 });
  assert.ok(path);
  const goal = path[path.length - 1]!;
  const pose = poseAt(path[0]![0], path[0]![2], path[0]![1]);
  const follower = createFollower(path, grid, { radius: 0.3 });
  let status = "running";
  for (let tick = 0; tick < 400 && status === "running"; tick += 1) {
    const step = follower.step(pose, [], tick);
    status = step.status;
    if (status !== "running") break;
    integrate(pose, step.input, grid);
  }
  assert.equal(status, "arrived");
  assert.ok(Math.abs(pose.y - goal[1]) < 0.05, `feet at ${pose.y}, step top ${goal[1]}`);
});

test("doorStand for a room door overlaps that door's use volume", () => {
  const file = JSON.parse(readFileSync(path.join(root, "web/game/rooms.placements.json"), "utf8")) as {
    placements: Array<{
      id?: string;
      hinge?: "left" | "right";
      position?: [number, number, number];
      yaw?: number;
      size?: [number, number, number];
      open?: boolean;
      locked?: boolean;
      key?: string;
    }>;
  };
  const doors: DoorRuntime[] = [];
  for (const item of file.placements) {
    if ((item.hinge !== "left" && item.hinge !== "right") || !item.id || !item.position || !item.size || item.yaw === undefined) {
      continue;
    }
    doors.push({
      id: item.id,
      hinge: item.hinge,
      open: item.open === true,
      locked: item.locked === true,
      ...(item.key ? { key: item.key } : {}),
      position: item.position,
      size: item.size,
      yaw: item.yaw,
    });
  }
  const door = doors.find((item) => item.id === ROOM_DOOR);
  assert.ok(door);
  for (const side of ["out", "in"] as const) {
    const stand = doorStand(door, side);
    const volume = doorUseVolume(door);
    assert.equal(
      capsuleOverlapsAabb(stand.x, stand.y, stand.z, PAWN_RADIUS, PAWN_HEIGHT, volume),
      true,
      side,
    );
    const picked = pickDoorForUse(doors, {
      id: 1,
      x: stand.x,
      y: stand.y,
      z: stand.z,
      radius: PAWN_RADIUS,
      height: PAWN_HEIGHT,
      alive: true,
    });
    assert.equal(picked?.id, ROOM_DOOR, side);
  }
});

test("follower_stays_out_of_blocked_cells", () => {
  // The 248 offline repro: an L wall, a 0.25 m grid at the pawn radius, the
  // planned path around the corner, and the follower integrated at MOVE_SPEED/20 Hz
  // with no collision rejection — the pose the bot's own grid calls blocked is the
  // live wall contact. HEAD enters a blocked cell at tick 22.
  const R = 0.35;
  const area = { minX: 0, minZ: 0, maxX: 12, maxZ: 12 };
  const boxes: Box[] = [
    { minX: 3, maxX: 3.4, minZ: 0, maxZ: 6, minY: 0, maxY: 2.1 },
    { minX: 3, maxX: 8, minZ: 6, maxZ: 6.4, minY: 0, maxY: 2.1 },
  ];
  const grid = gridOf(area, boxes, R);
  const path = findLocalPath(grid, { x: 2, z: 1 }, { x: 7.5, z: 7.5 });
  assert.ok(path);
  const blockedAt = (x: number, z: number): number => {
    const i = Math.floor((x - grid.minX) / grid.cell);
    const j = Math.floor((z - grid.minZ) / grid.cell);
    if (i < 0 || j < 0 || i >= grid.w || j >= grid.h) return 2;
    return grid.blocked[j * grid.w + i] ?? 2;
  };
  const follower = createFollower(path, grid, { radius: R });
  let pose = poseAt(path[0]![0], path[0]![2], path[0]![1]);
  let blocked = 0;
  let first = "";
  let status = "running";
  for (let tick = 0; tick < 400 && status === "running"; tick += 1) {
    const step = follower.step(pose, [], tick);
    status = step.status;
    if (status !== "running") break;
    const stepLen = MOVE_SPEED * MOVE_DT;
    const next = {
      x: pose.x + Math.sin(step.input.yaw) * stepLen,
      z: pose.z + Math.cos(step.input.yaw) * stepLen,
    };
    if (blockedAt(next.x, next.z) !== 0) {
      blocked += 1;
      if (first === "") first = `tick=${tick} pose=${next.x.toFixed(2)},${next.z.toFixed(2)}`;
    }
    pose = { ...pose, x: next.x, z: next.z, yaw: step.input.yaw };
  }
  assert.equal(status, "arrived", `status ${status} at ${pose.x.toFixed(2)},${pose.z.toFixed(2)}`);
  assert.equal(blocked, 0, `blocked-cell ticks ${blocked}; first ${first}`);
});

test("follower_passes_a_doorway", () => {
  // Task-133's hall leaf: a 1.073 m gap between two 0.2 m frame boxes, radius
  // 0.35. The follower must pass without stopping and without its centre entering
  // a frame box (the old zero wish froze here for 90 s).
  const R = 0.35;
  const area = { minX: 0, minZ: 0, maxX: 10, maxZ: 4 };
  const frames: Box[] = [
    { minX: 4.8, maxX: 5, minZ: 0, maxZ: 1.4635, minY: 0, maxY: 2.1 },
    { minX: 4.8, maxX: 5, minZ: 2.5365, maxZ: 4, minY: 0, maxY: 2.1 },
  ];
  const grid = gridOf(area, frames, R);
  const path = findLocalPath(grid, { x: 2, z: 2 }, { x: 8, z: 2 });
  assert.ok(path);
  const follower = createFollower(path, grid, { radius: R });
  const pose = poseAt(path[0]![0], path[0]![2], path[0]![1]);
  let status = "running";
  let inFrame = "";
  for (let tick = 0; tick < 400 && status === "running"; tick += 1) {
    for (const box of frames) {
      if (pose.x > box.minX && pose.x < box.maxX && pose.z > box.minZ && pose.z < box.maxZ) {
        inFrame = `tick=${tick} pose=${pose.x.toFixed(2)},${pose.z.toFixed(2)}`;
      }
    }
    const step = follower.step(pose, [], tick);
    status = step.status;
    if (status !== "running") break;
    integrate(pose, step.input, grid);
  }
  assert.equal(status, "arrived", `status ${status} at ${pose.x.toFixed(2)},${pose.z.toFixed(2)}`);
  assert.equal(inFrame, "", `the centre entered a frame box: ${inFrame}`);
});

test("follower_keeps_clear_of_a_wall_parallel_path", () => {
  const R = 0.5;
  const area = { minX: -1, maxX: 10, minZ: -1, maxZ: 3 };
  const wall: Box = { minX: 0, maxX: 8, minZ: 0, maxZ: 0.4, minY: 0, maxY: 2 };
  const grid = gridOf(area, [wall], R);
  const path: Array<[number, number, number]> = [[1, 0, 1], [8, 0, 1]];
  const follower = createFollower(path, grid, { radius: R });
  const pose = poseAt(1, 1);
  let status = "running";
  let overlap = "";
  let blocked = 0;
  for (let tick = 0; tick < 400 && status === "running"; tick += 1) {
    if (capsuleOverlapsAabb(pose.x, pose.y, pose.z, R, PAWN_HEIGHT, wall)) overlap = `tick=${tick} pose=${pose.x.toFixed(2)},${pose.z.toFixed(2)}`;
    const i = Math.floor((pose.x - grid.minX) / grid.cell);
    const j = Math.floor((pose.z - grid.minZ) / grid.cell);
    if (i >= 0 && j >= 0 && i < grid.w && j < grid.h && grid.blocked[j * grid.w + i] !== 0) blocked += 1;
    const step = follower.step(pose, [], tick);
    status = step.status;
    if (status !== "running") break;
    integrate(pose, step.input, grid);
  }
  assert.equal(status, "arrived", `status ${status} at ${pose.x.toFixed(2)},${pose.z.toFixed(2)}`);
  assert.equal(blocked, 0, "the follower entered a blocked cell");
  assert.equal(overlap, "", `capsule overlap: ${overlap}`);
});

test("follower_never_holds_at_a_blocked_probe", () => {
  // The fake doorway the 0.25 m grid cannot represent: follower_passes_a_doorway's
  // two 0.2 m frames and 1.073 m gap at R = 0.45, plus a wall behind the start so
  // the back candidate is blocked too and `fitWish` reaches its final fallback.
  // 249 returned a zero wish at the blocked strip: the 133 freeze.
  const R = 0.45;
  const area = { minX: 0, minZ: 0, maxX: 10, maxZ: 4 };
  const boxes: Box[] = [
    { minX: 4.8, maxX: 5, minZ: 0, maxZ: 1.4635, minY: 0, maxY: 2.1 },
    { minX: 4.8, maxX: 5, minZ: 2.5365, maxZ: 4, minY: 0, maxY: 2.1 },
    { minX: 0, maxX: 2, minZ: 0, maxZ: 4, minY: 0, maxY: 2.1 },
  ];
  const grid = gridOf(area, boxes, R);
  const path: Array<[number, number, number]> = [[2.5, 0, 2], [8, 0, 2]];
  const follower = createFollower(path, grid, { radius: R });
  const pose = poseAt(2.5, 2);
  let hold = "";
  let furthest = pose.x;
  let status = "running";
  let tick = 0;
  for (; tick < 200 && status === "running"; tick += 1) {
    const step = follower.step(pose, [], tick);
    if (step.input.moveX ** 2 + step.input.moveZ ** 2 === 0 && hold === "") {
      hold = `tick=${tick} pose=${pose.x.toFixed(2)},${pose.z.toFixed(2)}`;
    }
    status = step.status;
    if (status !== "running") break;
    integrate(pose, step.input, grid);
    if (pose.x > furthest) furthest = pose.x;
  }
  assert.equal(hold, "", `held at a blocked probe: ${hold}`);
  assert.equal(status, "stuck", `status ${status} at ${pose.x.toFixed(2)},${pose.z.toFixed(2)}`);
  assert.ok(furthest > 4, `did not reach the blocked strip: x ${furthest.toFixed(2)}`);
});

test("the_aperture_stuck_is_named_earlier_than_the_open_walk", () => {
  // 319: a fixed pose at a door strip is a wedge (a crowd at the aperture); the
  // follower must name it at the shorter 20-tick window, not wait for 40.
  const grid = gridOf({ minX: -2, maxX: 4, minZ: -2, maxZ: 2 });
  const passage = { a: { x: 0.5, z: -1 }, b: { x: 0.5, z: 1 }, halfWidth: 0.3 };
  const pose = { x: 0, y: 0, z: 0, vx: 0, vz: 0, yaw: 0 };
  const atAperture = createFollower([[0, 0, 0], [0.5, 0, 0], [3, 0, 0]], grid, { radius: PAWN_RADIUS, passages: [passage] });
  let apertureStep = atAperture.step(pose, [], 1);
  for (let tick = 2; tick <= 21; tick += 1) apertureStep = atAperture.step(pose, [], tick);
  assert.equal(apertureStep.status, "stuck");
  assert.equal(apertureStep.reason, "aperture");

  // The same fixed pose away from any strip keeps the open-walk 40 ticks.
  const open = createFollower([[0, 0, 0], [3, 0, 0]], grid, { radius: PAWN_RADIUS });
  let openStep = open.step(pose, [], 1);
  for (let tick = 2; tick <= 21; tick += 1) openStep = open.step(pose, [], tick);
  assert.equal(openStep.status, "running", "an open walk has not wedged yet at 20");
  for (let tick = 22; tick <= 41; tick += 1) openStep = open.step(pose, [], tick);
  assert.equal(openStep.status, "stuck");
  assert.equal(openStep.reason, undefined);
});

test("shouldYield_is_the_lower_id_rule", () => {
  const other = { x: 0, z: 0, radius: 0.5 };
  // 324: the lower id leads; the higher yields. Both pawns compute it from ids.
  assert.equal(shouldYield(5, { ...other, id: 3 }), true);
  assert.equal(shouldYield(3, { ...other, id: 5 }), false);
  assert.equal(shouldYield(5, other), false, "an unknown id has no priority");
  assert.equal(shouldYield(undefined, { ...other, id: 3 }), false);
});

test("the_pawn_stuck_carries_the_pawn_reason", () => {
  // 324: a fixed pose with a pawn in the body gap is a dynamic blocker — the
  // reason lets the brain hold once before it replans.
  const grid = gridOf({ minX: -2, maxX: 4, minZ: -2, maxZ: 2 });
  const pose = { x: 0, y: 0, z: 0, vx: 0, vz: 0, yaw: 0 };
  const follower = createFollower([[0, 0, 0], [3, 0, 0]], grid, { radius: PAWN_RADIUS });
  const others = [{ id: 9, x: 0.6, z: 0, radius: PAWN_RADIUS }];
  let step = follower.step(pose, others, 1);
  for (let tick = 2; tick <= 41; tick += 1) step = follower.step(pose, others, tick);
  assert.equal(step.status, "stuck");
  assert.equal(step.reason, "pawn");
});
