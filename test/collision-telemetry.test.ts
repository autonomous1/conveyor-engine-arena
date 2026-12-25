import assert from "node:assert/strict";
import { test } from "node:test";
import { AuthoritativeWorld, type StaticObstacle } from "conveyor-engine-world";
import { blockedByFor } from "../src/server/game.ts";
import { loadArena } from "../src/server/world-loader.ts";

const unit = { x: 0, y: 0, z: 0, w: 1 };
const scale = { x: 1, y: 1, z: 1 };

function spawn(world: AuthoritativeWorld, id: number, x: number, z: number, radius = 0.4): void {
  world.pawnHeight = 1.8;
  world.enqueue({ kind: "create", entity: id, tick: 0n });
  world.enqueue({ kind: "setBounds", entity: id, radius });
  world.enqueue({
    kind: "setTransform",
    entity: id,
    position: { x, y: 0, z },
    rotation: unit,
    scale,
  });
}

test("collision_telemetry_names_the_elevator_blocker", () => {
  const loaded = loadArena();
  const { world, view } = loaded;
  assert.equal(view.aabbs.length, 1654);
  const elevator = view.aabbs.find((box) => box.id === 1306);
  const landing = view.aabbs.find((box) => box.id === 1311);
  assert.ok(elevator);
  assert.ok(landing);
  assert.equal(elevator.source, "lift:brutalist-building-1-cbake.e1");
  assert.equal(landing.source, "lift:brutalist-building-1-cbake.e1");
  const entity = 9001;
  spawn(world, entity, -34.71, 28.01);
  world.commit(1n);
  const blocker = world.lastBlocker(entity);
  assert.ok(blocker, "the world recorded no blocker at the elevator");
  assert.equal(blocker.component, "aabb");
  assert.ok(blocker.id === 1306 || blocker.id === 1311, "the blocker is not an elevator box");
  assert.equal(blocker.axis, "x");
  assert.ok(blocker.push < 0);
  const host = blockedByFor(world, view, entity);
  assert.ok(host, "the host mapped no blocker at the elevator");
  assert.equal(host.kind, "elevator");
  assert.equal(host.component, "aabb");
  assert.ok(host.id === 1306 || host.id === 1311, "the host blocker is not an elevator box");
  assert.equal(host.source, "lift:brutalist-building-1-cbake.e1");
  assert.equal(host.axis, blocker.axis);
  assert.equal(host.push, blocker.push);
  // The collision resolution is unchanged: the pawn is pushed out of the box.
  const moved = world.store.view(entity);
  assert.ok(moved);
  assert.ok(moved.position.x < -34.71, "the pawn was not pushed west");
  assert.equal(world.listObstacles().length, 1654);
});

test("collision_telemetry_covers_pawn_bounds_door_pickup_and_no_blocker", () => {
  const { view } = loadArena();
  // Pawn: circle-circle separation names the other pawn.
  const pawns = new AuthoritativeWorld();
  pawns.actorSeparation = true;
  spawn(pawns, 1, 0, 0);
  spawn(pawns, 2, 0.5, 0);
  pawns.commit(1n);
  const pawnBlocker = pawns.lastBlocker(1);
  assert.ok(pawnBlocker);
  assert.equal(pawnBlocker.component, "pawn");
  assert.equal(pawnBlocker.id, 2);
  const pawn = blockedByFor(pawns, view, 1);
  assert.ok(pawn);
  assert.equal(pawn.kind, "pawn");
  assert.equal(pawn.id, 2);

  // Bounds: the world clamp names the bounds, not an AABB.
  const bounded = new AuthoritativeWorld();
  bounded.setWorldBounds({ minX: 0, maxX: 10, minY: 0, maxY: 10, minZ: 0, maxZ: 10 });
  spawn(bounded, 1, -1, 5);
  bounded.commit(1n);
  const boundBlocker = bounded.lastBlocker(1);
  assert.ok(boundBlocker);
  assert.equal(boundBlocker.component, "bounds");
  const bounds = blockedByFor(bounded, view, 1);
  assert.ok(bounds);
  assert.equal(bounds.kind, "bounds");

  // Door: an obstacle not in the view AABBs maps through the door order.
  const doors = new AuthoritativeWorld();
  const doorId = 9999;
  const doorBox: StaticObstacle = { id: doorId, minX: 10.4, maxX: 11.6, minZ: -1, maxZ: 1 };
  doors.addObstacle(doorBox);
  spawn(doors, 1, 10.5, 0);
  doors.commit(1n);
  const doorBlocker = doors.lastBlocker(1);
  assert.ok(doorBlocker);
  assert.equal(doorBlocker.component, "aabb");
  const door = blockedByFor(doors, view, 1);
  assert.ok(door);
  assert.equal(door.kind, "door");
  assert.equal(door.source, view.doors[0]?.id);

  // Pickup: a view AABB whose source is a pickup box maps to the placement.
  const pickup = view.pickups?.find((item) => view.aabbs.some((box) => box.source === `${item.id}-box`));
  assert.ok(pickup, "the shipped arena has no pickup box");
  const pickupBox = view.aabbs.find((box) => box.source === `${pickup.id}-box`);
  assert.ok(pickupBox);
  const pickups = new AuthoritativeWorld();
  pickups.addObstacle({
    id: pickupBox.id,
    minX: pickupBox.minX,
    maxX: pickupBox.maxX,
    minZ: pickupBox.minZ,
    maxZ: pickupBox.maxZ,
    ...(pickupBox.minY !== undefined ? { minY: pickupBox.minY } : {}),
    ...(pickupBox.maxY !== undefined ? { maxY: pickupBox.maxY } : {}),
  });
  spawn(pickups, 1, pickupBox.minX - 0.1, (pickupBox.minZ + pickupBox.maxZ) / 2);
  pickups.commit(1n);
  const pickupBlocker = pickups.lastBlocker(1);
  assert.ok(pickupBlocker);
  const namedPickup = blockedByFor(pickups, view, 1);
  assert.ok(namedPickup);
  assert.equal(namedPickup.kind, "pickup");
  assert.equal(namedPickup.source, `${pickup.id}-box`);

  // No blocker: an empty world leaves the query undefined.
  const empty = new AuthoritativeWorld();
  spawn(empty, 1, 0, 0);
  empty.commit(1n);
  assert.equal(empty.lastBlocker(1), undefined);
  assert.equal(blockedByFor(empty, view, 1), undefined);
});
