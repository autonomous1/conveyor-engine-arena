import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Vector3 } from "three";
import { loadArena } from "../src/server/world-loader.ts";
import { createBotWorld } from "../packages/bot-client/src/world.ts";
import { closestPointToPoint, loadSpatialDAG, nodeAt, raycastFirst, shapecast } from "../src/shared/spatial-dag.ts";

const raw = JSON.parse(readFileSync("web/game/spatial-dag.json", "utf8")) as { hash: string };

test("dag_loads_and_has_a_hash", () => {
  const dag = loadSpatialDAG(raw);
  assert.ok(dag);
  assert.equal(dag.hash, raw.hash);
  assert.ok(dag.nodes.length > 0);
  assert.ok(dag.chunks.length > 0);
  assert.equal(loadSpatialDAG({ formatVersion: 1, hash: "x", nodes: [], chunks: [] })?.hash, "x");
  assert.equal(loadSpatialDAG({ nope: true }), undefined);
});

test("exact_dag_rays_and_points_agree_with_the_raw_mesh", () => {
  const rawDag = loadSpatialDAG(raw);
  assert.ok(rawDag);
  const rawChunk = rawDag.chunks[0]!;
  const positions = rawChunk.geometry.getAttribute("position");
  const index = rawChunk.geometry.getIndex()!;
  const v0 = new Vector3().fromBufferAttribute(positions, index.getX(0));
  const v1 = new Vector3().fromBufferAttribute(positions, index.getX(1));
  const v2 = new Vector3().fromBufferAttribute(positions, index.getX(2));
  const centroid = v0.clone().add(v1).add(v2).multiplyScalar(1 / 3);
  const normal = v1.clone().sub(v0).cross(v2.clone().sub(v0)).normalize();
  const origin = centroid.clone().addScaledVector(normal, 2);

  const loaded = loadArena();
  const dag = loaded.spatialDag;
  assert.ok(dag);
  const hit = raycastFirst(dag, origin, normal.clone().negate(), 4);
  assert.ok(hit);
  assert.ok(hit.point.distanceTo(centroid) < 0.05);

  const near = closestPointToPoint(dag, origin);
  assert.ok(near);
  assert.ok(near.distance < 2.2);
  const sphereHits = shapecast(dag, centroid.clone().addScaledVector(normal, 0.25), 0.5);
  assert.ok(sphereHits.length > 0);
});

test("dag_nodes_are_places_not_dynamic_objects", () => {
  const dag = loadSpatialDAG(raw);
  assert.ok(dag);
  assert.ok(dag.nodes.every((node) => node.kind !== "door" && node.kind !== "pawn"));
  const place = dag.nodes.find((node) => node.kind === "hall" || node.kind === "room");
  assert.ok(place);
  const center = place.bounds.getCenter(new Vector3());
  assert.ok(nodeAt(dag, center));
});

test("bot_world_exposes_the_same_hash_and_dag", () => {
  const loaded = loadArena();
  assert.ok(loaded.view.spatialDagHash);
  assert.ok(loaded.view.spatialDag);
  assert.equal(loaded.spatialDag?.hash, loaded.view.spatialDagHash);
  const bot = createBotWorld({ aabbs: [], spatialDag: raw, spatialDagHash: raw.hash });
  assert.equal(bot.spatialDagHash(), raw.hash);
  assert.equal(bot.spatialDag()?.hash, raw.hash);
  assert.ok(bot.spatialDag()?.chunks.length);
});

import { hasLineOfSight, hasLineOfSightDag, sweepDag, traceHitscanDag } from "../src/shared/hitscan.ts";

test("dag_los_agrees_with_the_flat_boxes_and_keeps_dynamic", () => {
  const loaded = loadArena();
  const dag = loaded.spatialDag;
  assert.ok(dag);
  const boxes = loaded.view.aabbs.filter((item) => item.maxX - item.minX > 1).slice(0, 5);
  assert.ok(boxes.length > 0);
  for (const box of boxes) {
    const from = { x: box.minX - 1, y: 1, z: (box.minZ + box.maxZ) / 2 };
    const to = { x: box.maxX + 1, y: 1, z: from.z };
    assert.equal(hasLineOfSight(from, to, loaded.view.aabbs), false);
    assert.equal(hasLineOfSightDag(dag, from, to), false);
  }
  const box = boxes[0]!;
  const openFrom = { x: box.maxX + 2, y: 5, z: box.maxZ + 2 };
  const openTo = { x: openFrom.x + 1, y: 5, z: openFrom.z };
  assert.equal(hasLineOfSightDag(dag, openFrom, openTo), true);
  const dynamic = [{ minX: openFrom.x + 0.6, maxX: openFrom.x + 0.8, minY: 4, maxY: 6, minZ: openFrom.z - 1, maxZ: openFrom.z + 1 }];
  assert.equal(hasLineOfSightDag(dag, openFrom, openTo, dynamic), false);
  assert.equal(hasLineOfSight(openFrom, openTo, dynamic), false);
});;

test("exact_dag_is_the_raw_bake", () => {
  const loaded = loadArena();
  assert.ok(loaded.spatialDag);
  assert.equal(loaded.spatialDag.hash, raw.hash);
  assert.equal(loaded.view.spatialDagHash, raw.hash);
  assert.equal((loaded.view.spatialDag as { hash?: string } | undefined)?.hash, raw.hash);
  const triangles = loaded.spatialDag.chunks.reduce((sum, chunk) => sum + chunk.geometry.index.count / 3, 0);
  assert.equal(triangles, 7080);
  assert.equal(loaded.view.aabbs.length, 1654);
  const bot = createBotWorld({ aabbs: [], spatialDag: loaded.view.spatialDag, spatialDagHash: loaded.view.spatialDagHash });
  assert.equal(bot.spatialDagHash(), raw.hash);
  assert.equal(bot.spatialDag()?.hash, raw.hash);
});

import { createArenaDoors } from "../src/server/doors.ts";
import { shutDoorBoxes } from "../src/shared/bots/cover.ts";
import { shutDoorBoxes as srcShutDoorBoxes } from "../packages/bot-client/src/brain/steps.ts";
import { doorLeafBox, doorYawRadians, type DoorRuntime } from "../src/shared/doors.ts";

function doorLeafRay(door: DoorRuntime) {
  const leaf = doorLeafBox(door);
  const yaw = doorYawRadians(door.yaw);
  const nx = Math.sin(yaw);
  const nz = Math.cos(yaw);
  const center = {
    x: (leaf.minX + leaf.maxX) / 2,
    y: (leaf.minY + leaf.maxY) / 2,
    z: (leaf.minZ + leaf.maxZ) / 2,
  };
  const from = { x: center.x - nx * 2, y: center.y, z: center.z - nz * 2 };
  const to = { x: center.x + nx * 2, y: center.y, z: center.z + nz * 2 };
  const dir = { x: to.x - from.x, y: to.y - from.y, z: to.z - from.z };
  return { from, to, dir, span: Math.hypot(dir.x, dir.y, dir.z), leaf };
}

test("host_live_door_blocks_then_opens", () => {
  const loaded = loadArena();
  const dag = loaded.spatialDag;
  assert.ok(dag);
  const door = loaded.view.doors.find((item) => {
    if (item.position[1] < 5 || item.yaw === 0) return false;
    const ray = doorLeafRay(item);
    return hasLineOfSightDag(dag, ray.from, ray.to);
  });
  assert.ok(door, "no rotated/raised door with an open static aperture");
  const host = createArenaDoors({
    doors: loaded.view.doors,
    pawnOf: () => undefined,
    keys: { hasKey: () => false, consumeKey: () => false },
    sendAll: () => {},
    ownedPawn: () => undefined,
    sessionId: () => undefined,
  });
  const boxes = () => shutDoorBoxes(loaded.view.doors.map((item) => {
    const live = host.snapshot().find((row) => row.id === item.id);
    return { ...item, open: live?.open ?? item.open };
  }));
  const ray = doorLeafRay(door);
  host.force(door.id, false);
  assert.equal(hasLineOfSightDag(dag, ray.from, ray.to, boxes()), false);
  host.force(door.id, true);
  assert.equal(hasLineOfSightDag(dag, ray.from, ray.to, boxes()), true);
});

test("closed_rotated_raised_door_blocks_dag_queries_and_open_passes", () => {
  const loaded = loadArena();
  const dag = loaded.spatialDag;
  assert.ok(dag);
  const door = loaded.view.doors.find((item) => {
    if (item.position[1] < 5 || item.yaw === 0) return false;
    const ray = doorLeafRay(item);
    return hasLineOfSightDag(dag, ray.from, ray.to);
  });
  assert.ok(door, "no rotated/raised door with an open static aperture");
  const ray = doorLeafRay(door);
  const closed = shutDoorBoxes([{ ...door, open: false }]);
  const open = shutDoorBoxes([{ ...door, open: true }]);
  assert.equal(hasLineOfSightDag(dag, ray.from, ray.to), true);
  assert.equal(hasLineOfSightDag(dag, ray.from, ray.to, closed), false);
  assert.equal(hasLineOfSightDag(dag, ray.from, ray.to, open), true);
  const closedShot = traceHitscanDag(ray.from, ray.dir, dag, closed, [], ray.span);
  assert.ok(closedShot.distance < ray.span, "the closed leaf is the first hit");
  const openShot = traceHitscanDag(ray.from, ray.dir, dag, open, [], ray.span);
  assert.equal(openShot.distance < ray.span, false, "the open leaf lets the trace through");
  assert.ok(sweepDag(ray.from, ray.to, dag, closed), "the closed leaf blocks the sweep");
  assert.equal(sweepDag(ray.from, ray.to, dag, open), undefined, "the open leaf lets the sweep through");

  const srcSession = (isOpen: boolean) => ({
    world: {
      doors: () => [{ id: door.id, open: isOpen, locked: false }],
      doorBody: (id: string) => id === door.id
        ? { id: door.id, model: "door", position: door.position, yaw: door.yaw, hinge: door.hinge, size: door.size }
        : undefined,
    },
  } as never);
  const srcClosed = srcShutDoorBoxes(srcSession(false));
  const srcOpen = srcShutDoorBoxes(srcSession(true));
  assert.deepEqual(srcClosed, closed);
  assert.deepEqual(srcOpen, open);
  assert.equal(hasLineOfSightDag(dag, ray.from, ray.to, srcClosed), false);
  assert.equal(hasLineOfSightDag(dag, ray.from, ray.to, srcOpen), true);
  const srcClosedShot = traceHitscanDag(ray.from, ray.dir, dag, srcClosed, [], ray.span);
  assert.ok(srcClosedShot.distance < ray.span, "the src duplicate's closed leaf is the first hit");
  const srcOpenShot = traceHitscanDag(ray.from, ray.dir, dag, srcOpen, [], ray.span);
  assert.equal(srcOpenShot.distance < ray.span, false, "the src duplicate's open leaf lets the trace through");
  assert.ok(sweepDag(ray.from, ray.to, dag, srcClosed), "the src duplicate's closed leaf blocks the sweep");
  assert.equal(sweepDag(ray.from, ray.to, dag, srcOpen), undefined, "the src duplicate's open leaf lets the sweep through");
});
