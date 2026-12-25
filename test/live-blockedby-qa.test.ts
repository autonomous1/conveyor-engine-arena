import assert from "node:assert/strict";
import { test } from "node:test";
import { AuthoritativeWorld } from "conveyor-engine-world";
import type { SnapshotEnvelope } from "conveyor-engine-replication";
import { blockedByFor, liveBlockedBy, ownedForClient } from "../src/server/game.ts";
import { loadArena } from "../src/server/world-loader.ts";
import { asSnapshot } from "../src/shared/wire.ts";
import type { SnapshotBlockedBy } from "../src/shared/arena-view.ts";

const unit = { x: 0, y: 0, z: 0, w: 1 };
const scale = { x: 1, y: 1, z: 1 };

function spawn(world: AuthoritativeWorld, id: number, x: number, z: number, radius = 0.4): void {
  world.pawnHeight = 1.8;
  if (!world.exists(id)) world.enqueue({ kind: "create", entity: id, tick: 0n });
  world.enqueue({ kind: "setBounds", entity: id, radius });
  world.enqueue({ kind: "setTransform", entity: id, position: { x, y: 0, z }, rotation: unit, scale });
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

test("live_blockedby_qa_seat_resolves_through_the_replicator", () => {
  // The 435 live lookup used the gateway only; the QA seat's gateway record has
  // no ownedEntity while the replicator carries the 9/10 seat.
  const server = {
    gateway: { get: (clientId: number) => (clientId === 7 ? { connected: true, ownedEntity: undefined } : undefined) },
    replicator: { get: (clientId: number) => (clientId === 7 ? { ownedEntity: 9 } : undefined) },
  } as unknown as Parameters<typeof ownedForClient>[0];
  assert.equal(ownedForClient(server, 7), 9);

  const { world, view } = loadArena();
  spawn(world, 9, -34.71, 28.01);
  world.commit(1n);
  const env = envelope();
  liveBlockedBy(env, ownedForClient(server, 7), (id) => blockedByFor(world, view, id));
  assert.ok(env.blockedBy, "the QA seat's per-tick field is absent at the elevator");
  assert.equal(env.blockedBy.kind, "elevator");
  assert.equal(env.blockedBy.source, "lift:brutalist-building-1-cbake.e1");
  // The 436 asSnapshot pass-through keeps the live field for the bot.
  const snap = asSnapshot(env as unknown as Record<string, unknown>);
  assert.deepEqual(snap.blockedBy, env.blockedBy);
  // The 435 owned-pawn path still resolves, and the free client has no field.
  assert.equal(ownedForClient(server, 8), undefined);
  const free = envelope();
  liveBlockedBy(free, 8, (id) => blockedByFor(world, view, id));
  assert.equal(free.blockedBy, undefined);
});

test("live_blockedby_qa_covers_peer_bounds_door_pickup_and_no_blocker", () => {
  const { view } = loadArena();
  const pawns = new AuthoritativeWorld();
  pawns.actorSeparation = true;
  spawn(pawns, 9, 0, 0);
  spawn(pawns, 10, 0.5, 0);
  pawns.commit(1n);
  const peerEnv = envelope();
  liveBlockedBy(peerEnv, 9, (id) => blockedByFor(pawns, view, id));
  assert.equal(peerEnv.blockedBy?.kind, "pawn");
  assert.equal(peerEnv.blockedBy?.id, 10);

  const bounded = new AuthoritativeWorld();
  bounded.setWorldBounds({ minX: 0, maxX: 10, minY: 0, maxY: 10, minZ: 0, maxZ: 10 });
  spawn(bounded, 9, -1, 5);
  bounded.commit(1n);
  const boundsEnv = envelope();
  liveBlockedBy(boundsEnv, 9, (id) => blockedByFor(bounded, view, id));
  assert.equal(boundsEnv.blockedBy?.kind, "bounds");

  const doors = new AuthoritativeWorld();
  doors.addObstacle({ id: 9999, minX: 10.4, maxX: 11.6, minZ: -1, maxZ: 1 });
  spawn(doors, 9, 10.5, 0);
  doors.commit(1n);
  const doorEnv = envelope();
  liveBlockedBy(doorEnv, 9, (id) => blockedByFor(doors, view, id));
  assert.equal(doorEnv.blockedBy?.kind, "door");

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
  spawn(pickups, 9, pickupBox.minX - 0.1, (pickupBox.minZ + pickupBox.maxZ) / 2);
  pickups.commit(1n);
  const pickupEnv = envelope();
  liveBlockedBy(pickupEnv, 9, (id) => blockedByFor(pickups, view, id));
  assert.equal(pickupEnv.blockedBy?.kind, "pickup");

  const empty = new AuthoritativeWorld();
  spawn(empty, 9, 0, 0);
  empty.commit(1n);
  const emptyEnv = envelope();
  liveBlockedBy(emptyEnv, 9, (id) => blockedByFor(empty, view, id));
  assert.equal(emptyEnv.blockedBy, undefined);
});
