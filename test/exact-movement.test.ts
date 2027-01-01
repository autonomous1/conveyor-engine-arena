import assert from "node:assert/strict";
import { test } from "node:test";
import { Box3, BufferGeometry, Float32BufferAttribute } from "three";
import { MeshBVH } from "three-mesh-bvh";
import { classifyExactAabbs, exactFloorAt, exactFloorAlongMove, exactStaticBlocked, type ExactStaticSource } from "../src/shared/nav/exact-static.ts";
import { enqueueOwnedMove } from "../src/shared/movements.ts";
import { loadArena } from "../src/server/world-loader.ts";
import type { SpatialDAG, StaticChunk } from "../src/shared/spatial-dag.ts";

const RADIUS = 0.4;
const HEIGHT = 1.8;
const STEP = 0.3;

type Tri = [[number, number, number], [number, number, number], [number, number, number]];

function syntheticDag(triangles: Tri[]): SpatialDAG {
  const positions = triangles.flatMap((tri) => tri.flat());
  const indices = triangles.flatMap((_, index) => [index * 3, index * 3 + 1, index * 3 + 2]);
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  const bvh = new MeshBVH(geometry);
  const chunk: StaticChunk = {
    id: "synthetic",
    nodeId: "synthetic",
    place: "synthetic",
    geometry,
    bvh,
    bounds: new Box3(),
  };
  return { hash: "synthetic", nodes: [], chunks: [chunk] } as unknown as SpatialDAG;
}

function floorQuad(y: number, x0: number, x1: number, z0: number, z1: number): Tri[] {
  // Upward winding: the exact floor query only uses the up-facing triangles.
  return [
    [[x0, y, z0], [x0, y, z1], [x1, y, z1]],
    [[x0, y, z0], [x1, y, z1], [x1, y, z0]],
  ];
}

function wallQuad(z: number, x0: number, x1: number, y0: number, y1: number): Tri[] {
  return [
    [[x0, y0, z], [x1, y0, z], [x1, y1, z]],
    [[x0, y0, z], [x1, y1, z], [x0, y1, z]],
  ];
}

function riserQuad(x: number, z0: number, z1: number, y0: number, y1: number): Tri[] {
  return [
    [[x, y0, z0], [x, y0, z1], [x, y1, z1]],
    [[x, y0, z0], [x, y1, z1], [x, y1, z0]],
  ];
}

/** The synthetic exact: a floor at y 1.0 (x 0..5, z 0..4), a 0.2 step at x 2..3
 *  (the top at 1.2), a tall 0.5 step at x 3.4..4.2 (the top at 1.5, above the
 *  step) and a wall at z 3.0 (y 1..4). */
const floorDag = syntheticDag([
  ...floorQuad(1.0, 0, 5, 0, 4),
  ...floorQuad(1.2, 2, 3, 0, 3),
  ...riserQuad(2, 0, 3, 1.0, 1.2),
  ...floorQuad(1.5, 3.4, 4.2, 0, 3),
  ...riserQuad(3.4, 0, 3, 1.0, 1.5),
  ...wallQuad(3.0, 0, 5, 1.0, 4.0),
]);
const floorSource: ExactStaticSource = { dag: floorDag, exception: [] };

function fakeWorld(position: { x: number; y: number; z: number }, boxes: Array<{ minX: number; maxX: number; minZ: number; maxZ: number; minY?: number; maxY?: number }> = []) {
  const commands: Array<Record<string, unknown>> = [];
  const view = {
    position: { ...position },
    velocity: { x: 0, y: 0, z: 0 },
    scale: { x: 1, y: 1, z: 1 },
    clip: "idle",
    speed: 0,
    radius: RADIUS,
  };
  const world = {
    store: { view: () => view },
    enqueue: (cmd: Record<string, unknown>) => {
      commands.push(cmd);
      if (cmd.kind === "setTransform") {
        const p = cmd.position as { x: number; y: number; z: number };
        view.position.x = p.x;
        view.position.y = p.y;
        view.position.z = p.z;
      }
      if (cmd.kind === "setVelocity") {
        const v = cmd.linear as { x: number; y: number; z: number };
        view.velocity.x = v.x;
        view.velocity.y = v.y;
        view.velocity.z = v.z;
      }
    },
    listObstacles: () => boxes,
    pawnHeight: HEIGHT,
  };
  return { world: world as unknown as Parameters<typeof enqueueOwnedMove>[0], view, commands };
}

test("exact_capsule_blocks_the_wall_and_steps_the_floor", () => {
  // The exact floor is the DAG's floor, not the AABB floor: a floor at 1.0, a
  // 0.2 step at 1.2, a tall 0.5 step at 1.5 (above the 0.3 step).
  const near = (actual: number, expected: number, label: string): void => {
    assert.ok(Math.abs(actual - expected) < 1e-4, `${label}: ${actual} !== ${expected}`);
  };
  near(exactFloorAt(floorSource, 1, 1, RADIUS, 1.0, STEP), 1.0, "floor");
  near(exactFloorAt(floorSource, 2.5, 1, RADIUS, 1.0, STEP), 1.2, "step");
  near(exactFloorAlongMove(floorSource, 1, 1, 2.5, 1, RADIUS, 1.0, STEP), 1.2, "step along move");
  // The step-up is mounted (the floor query runs before the capsule check);
  // the exact floor is the float32 triangle y.
  assert.equal(exactStaticBlocked(floorSource, 2.5, exactFloorAt(floorSource, 2.5, 1, RADIUS, 1.0, STEP), 1, RADIUS, HEIGHT), false);
  // The tall step is not mountable: the floor stays at 1.0 and the riser blocks.
  assert.equal(exactFloorAt(floorSource, 3.8, 1, RADIUS, 1.0, STEP), 1.0);
  assert.equal(exactStaticBlocked(floorSource, 3.8, 1.0, 1, RADIUS, HEIGHT), true);
  // The wall at z 3.0 blocks; the free floor does not.
  assert.equal(exactStaticBlocked(floorSource, 1, 1.0, 2.8, RADIUS, HEIGHT), true);
  assert.equal(exactStaticBlocked(floorSource, 1, 1.0, 1.0, RADIUS, HEIGHT), false);
  // The floor at the feet (the feet are on the floor) does not block.
  assert.equal(exactStaticBlocked(floorSource, 1, 1.0, 1.0, RADIUS, HEIGHT), false);
});

test("the host movement uses the exact floor/step and stops at the exact wall", () => {
  // The host movement on the exact floor: it steps up the 0.2 step and stops at
  // the wall; the AABB floor (no exact) stays on the AABB world.
  const { world, view, commands } = fakeWorld({ x: 1.5, y: 1.0, z: 1.0 });
  for (let i = 0; i < 30; i += 1) {
    enqueueOwnedMove(world, 1, 1, 0, 0, { dt: 0.05, exact: floorSource });
  }
  const transforms = commands.filter((cmd) => cmd.kind === "setTransform") as Array<{ position: { x: number; y: number; z: number } }>;
  assert.ok(transforms.length > 0);
  assert.ok(transforms.some((cmd) => Math.abs(cmd.position.y - 1.2) < 1e-6), "the pawn did not step up to 1.2");
  assert.ok(view.position.x > 3.4, `the pawn did not cross the step: x=${view.position.x}`);
  // The wall at z 3: walk toward it; the host exact stops before it.
  const intoWall = fakeWorld({ x: 1.0, y: 1.0, z: 2.2 });
  for (let i = 0; i < 30; i += 1) {
    enqueueOwnedMove(intoWall.world, 1, 0, 1, 0, { dt: 0.05, exact: floorSource });
  }
  assert.ok(intoWall.view.position.z < 3.0 - RADIUS + 0.05, `the pawn entered the wall: z=${intoWall.view.position.z}`);
  assert.ok(intoWall.view.position.z > 2.2, "the pawn did not move toward the wall");
});

test("the host movement stays on the 1,654-AABB fallback and the exact source is the 521 DAG", () => {
  // The loaded arena: the 1,654 AABBs remain; the exact source is the 521 DAG
  // (4,552 tris, hash 0a812699) + the 325 exception (props 301 + lifts 24).
  const loaded = loadArena();
  assert.ok(loaded.spatialDag);
  assert.equal(loaded.spatialDag!.hash, "0a812699");
  assert.equal(loaded.view.aabbs.length, 1654);
  const classified = classifyExactAabbs(loaded.view.aabbs);
  assert.equal(classified.staticCount, 1329);
  assert.equal(classified.exceptionCount, 325);
  assert.equal(classified.props, 301);
  assert.equal(classified.lifts, 24);
  // The 486 start cases: the exact 3D/floor query is clear (the 520 2.5D stuck
  // at the same starts); the host movement moves.
  const source: ExactStaticSource = { dag: loaded.spatialDag, exception: classified.exception };
  for (const [x, z] of [[8.69, 11.55], [-5.0, 20.45]]) {
    assert.equal(exactFloorAt(source, x, z, RADIUS, 0, STEP), 0);
    assert.equal(exactStaticBlocked(source, x, 0, z, RADIUS, HEIGHT), false);
    const fake = fakeWorld({ x, y: 0, z });
    const before = { x: fake.view.position.x, z: fake.view.position.z };
    for (let i = 0; i < 10; i += 1) enqueueOwnedMove(fake.world, 1, -1, 1, 0, { dt: 0.05, exact: source });
    assert.ok(fake.view.position.x !== before.x || fake.view.position.z !== before.z, "the host exact did not move at the 486 start");
  }
  // The exception (a lift) blocks the capsule; the AABB fallback floor still
  // uses the box top when no exact source is given.
  const lift = loaded.view.aabbs.find((box) => box.source?.startsWith("lift:"));
  assert.ok(lift);
  const cx = (lift.minX + lift.maxX) / 2;
  const cz = (lift.minZ + lift.maxZ) / 2;
  const liftY = lift.minY ?? 0;
  assert.equal(exactStaticBlocked(source, cx, liftY, cz, RADIUS, HEIGHT), true);
  const fallback = fakeWorld({ x: 1, y: 0, z: 1 }, [{ minX: 0, maxX: 3, minZ: 0, maxZ: 3, minY: 0, maxY: 0.2 }]);
  enqueueOwnedMove(fallback.world, 1, 0, 0, 0, 0.05);
  const fallbackTransform = fallback.commands.find((cmd) => cmd.kind === "setTransform") as { position: { y: number } } | undefined;
  assert.ok(fallbackTransform);
  assert.equal(fallbackTransform.position.y, 0.2);
});
