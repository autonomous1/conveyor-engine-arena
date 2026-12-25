import assert from "node:assert/strict";
import { test } from "node:test";
import { AuthoritativeWorld } from "conveyor-engine-world";
import type { SnapshotEnvelope } from "conveyor-engine-replication";
import { blockedByFor, liveBlockedBy } from "../src/server/game.ts";
import { loadArena } from "../src/server/world-loader.ts";
import type { SnapshotBlockedBy } from "../src/shared/arena-view.ts";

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

function envelope(): SnapshotEnvelope & SnapshotBlockedBy {
  return {
    kind: "full",
    seq: 1,
    tick: 1n,
    baseline: 0,
    lastProcessedInput: 0,
    worldVersion: "world-v1",
    protocol: 1,
    spawns: [],
    updates: [],
    despawns: [],
  };
}

test("live_blockedby_names_the_elevator_in_the_snapshot", () => {
  const { world, view } = loadArena();
  const entity = 9001;
  spawn(world, entity, -34.71, 28.01);
  world.commit(1n);
  const live = blockedByFor(world, view, entity);
  assert.ok(live, "the host live query has no elevator blocker");
  assert.equal(live.kind, "elevator");
  assert.equal(live.source, "lift:brutalist-building-1-cbake.e1");
  const env = envelope();
  liveBlockedBy(env, entity, (id) => blockedByFor(world, view, id));
  assert.ok(env.blockedBy, "the per-tick snapshot has no live blockedBy");
  assert.equal(env.blockedBy.kind, "elevator");
  assert.equal(env.blockedBy.source, "lift:brutalist-building-1-cbake.e1");
  assert.equal(env.blockedBy.component, "aabb");
  assert.deepEqual(env.blockedBy, live);
  // The 431 welcome field is the connect-time blocker, not the live field: an
  // owned pawn without a blocker leaves the live field absent.
  const free = envelope();
  liveBlockedBy(free, 9002, (id) => blockedByFor(world, view, id));
  assert.equal(free.blockedBy, undefined);
  // The welcome at the connect pose (-25.92,28.08 from the 432 run) is free.
  spawn(world, 9003, -25.92, 28.08);
  world.commit(2n);
  assert.equal(blockedByFor(world, view, 9003), undefined);
});

test("live_blockedby_covers_pawn_bounds_door_pickup_and_no_blocker", () => {
  const { view } = loadArena();
  const pawns = new AuthoritativeWorld();
  pawns.actorSeparation = true;
  spawn(pawns, 1, 0, 0);
  spawn(pawns, 2, 0.5, 0);
  pawns.commit(1n);
  const pawnEnv = envelope();
  liveBlockedBy(pawnEnv, 1, (id) => blockedByFor(pawns, view, id));
  assert.equal(pawnEnv.blockedBy?.kind, "pawn");

  const bounded = new AuthoritativeWorld();
  bounded.setWorldBounds({ minX: 0, maxX: 10, minY: 0, maxY: 10, minZ: 0, maxZ: 10 });
  spawn(bounded, 1, -1, 5);
  bounded.commit(1n);
  const boundsEnv = envelope();
  liveBlockedBy(boundsEnv, 1, (id) => blockedByFor(bounded, view, id));
  assert.equal(boundsEnv.blockedBy?.kind, "bounds");

  const doors = new AuthoritativeWorld();
  doors.addObstacle({ id: 9999, minX: 10.4, maxX: 11.6, minZ: -1, maxZ: 1 });
  spawn(doors, 1, 10.5, 0);
  doors.commit(1n);
  const doorEnv = envelope();
  liveBlockedBy(doorEnv, 1, (id) => blockedByFor(doors, view, id));
  assert.equal(doorEnv.blockedBy?.kind, "door");
  assert.equal(doorEnv.blockedBy?.source, view.doors[0]?.id);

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
  const pickupEnv = envelope();
  liveBlockedBy(pickupEnv, 1, (id) => blockedByFor(pickups, view, id));
  assert.equal(pickupEnv.blockedBy?.kind, "pickup");
  assert.equal(pickupEnv.blockedBy?.source, `${pickup.id}-box`);

  const empty = new AuthoritativeWorld();
  spawn(empty, 1, 0, 0);
  empty.commit(1n);
  const emptyEnv = envelope();
  liveBlockedBy(emptyEnv, 1, (id) => blockedByFor(empty, view, id));
  assert.equal(emptyEnv.blockedBy, undefined);
  // An unowned snapshot carries no live field.
  const unownedEnv = envelope();
  liveBlockedBy(unownedEnv, undefined, (id) => blockedByFor(empty, view, id));
  assert.equal(unownedEnv.blockedBy, undefined);
});
