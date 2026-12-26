import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { SnapshotEnvelope } from "conveyor-engine-replication";
import type { EngineWsServer } from "conveyor-engine-transport-ws";
import { blockedByFor, createHeldInputs, startWanderLoop } from "../src/server/game.ts";
import { loadArena } from "../src/server/world-loader.ts";
import type { SnapshotBlockedBy } from "../src/shared/arena-view.ts";
import { asSnapshot } from "../src/shared/wire.ts";

const unit = { x: 0, y: 0, z: 0, w: 1 };
const scale = { x: 1, y: 1, z: 1 };

function place(world: ReturnType<typeof loadArena>["world"], entity: number, x: number, z: number): void {
  world.pawnHeight = 1.8;
  if (!world.exists(entity)) world.enqueue({ kind: "create", entity, tick: 0n });
  world.enqueue({ kind: "setBounds", entity, radius: 0.4 });
  world.enqueue({ kind: "setTransform", entity, position: { x, y: 0, z }, rotation: unit, scale });
}

test("live_host_path_names_the_qa_elevator", async () => {
  const loaded = loadArena();
  const { world, view, agents } = loaded;
  place(world, 9, -34.71, 28.01);
  world.commit(1n);
  const env: SnapshotEnvelope & SnapshotBlockedBy = {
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
  const envs = new Map<number, SnapshotEnvelope & SnapshotBlockedBy>([[7, env]]);
  const logs: string[] = [];
  // The live 438 shape: the QA's gateway record has no ownedEntity; the
  // replicator carries the 9/10 seat (ownedForClient resolves it).
  const server = {
    connected: [7],
    gateway: {
      get: (id: number) => (id === 7 ? { connected: true, ownedEntity: undefined } : undefined),
      drainTimeouts: () => new Set<number>(),
    },
    replicator: {
      get: (id: number) => (id === 7 ? { ownedEntity: 9 } : undefined),
      publish: () => envs,
    },
    session: () => undefined,
    setTick: () => {},
    sendSnapshot: () => true,
  } as unknown as EngineWsServer;
  const held = createHeldInputs();
  // Keep the QA seat pressed against the elevator each tick (the live stop),
  // so the per-tick envelope is the stop's blocker rather than a cleared edge.
  const holdAtElevator = (): void => {
    world.enqueue({ kind: "setBounds", entity: 9, radius: 0.4 });
    world.enqueue({ kind: "setTransform", entity: 9, position: { x: -34.71, y: 0, z: 28.01 }, rotation: unit, scale });
    world.commit(2n);
  };
  const stop = startWanderLoop(
    world,
    agents,
    server,
    held,
    (line) => logs.push(line),
    undefined,
    undefined,
    holdAtElevator,
    false,
    [],
    true,
    undefined,
    undefined,
    undefined,
    1,
    (id) => blockedByFor(world, view, id),
  );
  try {
    const deadline = Date.now() + 3000;
    while (!env.blockedBy && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(env.blockedBy, "the live startWanderLoop per-client path did not set env.blockedBy");
    assert.equal(env.blockedBy.kind, "elevator");
    assert.equal(env.blockedBy.source, "lift:brutalist-building-1-cbake.e1");
    assert.deepEqual(asSnapshot(env as unknown as Record<string, unknown>).blockedBy, env.blockedBy);
    assert.ok(
      logs.some((line) => line.includes("blockedBy client=7") && line.includes("owned=9") && line.includes("lift:")),
      "the 440 live diagnostic did not log the QA client/owned/blocker",
    );
  } finally {
    stop();
  }
});

test("live_blockedby_proto_connection_is_the_missing_link", () => {
  const src = readFileSync("packages/bot-client/src/connection.ts", "utf8");
  const proto = readFileSync("packages/bot-client/proto/connection.ts", "utf8");
  assert.ok(src.includes("blockedBy"), "the 436 src connection has no live blockedBy");
  // The 438's `--tree proto` bot uses packages/bot-client/proto/connection.ts,
  // the pre-436 copy without the live blockedBy read. The 441 ports it.
  assert.ok(proto.includes("blockedBy"), "the --tree proto connection has no live blockedBy; the 441 must port the 436 read");
});
