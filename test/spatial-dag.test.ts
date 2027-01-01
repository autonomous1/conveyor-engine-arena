import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { test } from "node:test";
import { Vector3 } from "three";
import { loadArena } from "../src/server/world-loader.ts";
import { createBotWorld } from "../packages/bot-client/src/world.ts";
import { closestPointToPoint, elevatorDynamicBoxes, loadSpatialDAG, nodeAt, raycastFirst, shapecast } from "../src/shared/spatial-dag.ts";
import { capsuleOverlapsAabb } from "../src/shared/pickups.ts";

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
  // The 521 exact DAG is the placed static models; the 1,654 flat boxes remain
  // the legacy host collision, so a hollow room box and a cut wall do not agree
  // in general. A solid building wall still blocks in both.
  const boxes = loaded.view.aabbs.filter((item) => item.maxX - item.minX > 1);
  const box = boxes.find((item) => (item as { source?: string }).source === "brutalist-building-2-cbake-wall-0") ?? boxes[0];
  assert.ok(box);
  const from = { x: box.minX - 1, y: 1, z: (box.minZ + box.maxZ) / 2 };
  const to = { x: box.maxX + 1, y: 1, z: from.z };
  assert.equal(hasLineOfSight(from, to, loaded.view.aabbs), false);
  assert.equal(hasLineOfSightDag(dag, from, to), false);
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
  assert.equal(triangles, 4552);
  assert.equal(loaded.spatialDag.chunks.length, 1);
  assert.equal(loaded.spatialDag.nodes.length, 182);
  assert.equal(loaded.spatialDag.chunks[0]!.geometry.getAttribute("position").count, 3591);
  assert.equal(loaded.spatialDag.chunks[0]!.geometry.getIndex()!.count, 4552 * 3);
  assert.equal(raw.hash, "0a812699");
  assert.equal(statSync("web/game/spatial-dag.json").size, 391860);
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

test("elevator_dynamic_overlay_composes_the_a_hall_elevator", () => {
  const loaded = loadArena();
  const dag = loaded.spatialDag;
  assert.ok(dag);
  const elevator = loaded.view.elevators?.find((item) => item.id === "brutalist-building-1-cbake.e1");
  assert.ok(elevator, "the A-hall elevator is missing");
  assert.equal(loaded.view.aabbs.length, 1654);
  assert.equal(dag.hash, "0a812699");
  const lift = elevatorDynamicBoxes([elevator], loaded.view.aabbs);
  const boxes = lift.map((row) => row.box);
  const west = boxes.find((box) => box.minX === -34.514772 && box.maxX === -34.314772 && box.minZ === 27.40061 && box.maxZ === 27.61411);
  const landing = boxes.find((box) => box.minX === -34.314772 && box.maxX === -32.814772 && box.minZ === 27.61411 && box.maxZ === 27.81411);
  assert.ok(west, "the elevator west/door-frame box is not in the lift overlay");
  assert.ok(landing, "the elevator landing/threshold box is not in the lift overlay");
  // The 412 sensor's dynamic overlay includes mesh boxes; the lift boxes are
  // marked so the 430 can classify them from their `lift:` source.
  for (const box of boxes) {
    assert.equal(box.mesh, true);
    assert.ok(box.source?.startsWith("lift:"), "the lift box has no lift source");
  }
  const pose = { x: -34.71, y: 0, z: 28.01 };
  const from = { x: -35.2, y: 1, z: 27.7 };
  const to = { x: -32.0, y: 1, z: 27.7 };
  const dir = { x: to.x - from.x, y: to.y - from.y, z: to.z - from.z };
  const span = Math.hypot(dir.x, dir.y, dir.z);
  assert.equal(hasLineOfSightDag(dag, from, to), true);
  assert.equal(hasLineOfSightDag(dag, from, to, boxes), false);
  assert.ok(traceHitscanDag(from, dir, dag, boxes, [], span).distance < span);
  assert.ok(sweepDag(from, to, dag, boxes));
  // The QA's 0.4 capsule is 0.44 m from the landing: the ray/LOS close-hit floor
  // (MIN_HIT_DISTANCE 0.5) ignores it, but the sweep still sees the landing.
  assert.ok(sweepDag(pose, { x: -33.5, y: 1, z: 27.7 }, dag, boxes));
  // The 421's capsule geometry: the 0.4 QA capsule is clear of the boxes; the
  // 0.45 host capsule overlaps both (the host collision, not the overlay).
  const overlaps = (radius: number) => loaded.view.aabbs.filter((box) => capsuleOverlapsAabb(pose.x, pose.y, pose.z, radius, 1.8, box)).length;
  assert.equal(overlaps(0.4), 0);
  assert.equal(overlaps(0.45), 2);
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
