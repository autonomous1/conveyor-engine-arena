// Task 366 — the 365 POC: the `crossPortal` slot phase follows the live queue head.
// The ticket is requested once at step creation; as the queue head advances the live
// index drops and the slot walk must be re-planned from the current pose (the 8-bot
// door's stale slot sat 15+ m behind the align while holding its FIFO place).
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadArena } from "../src/server/world-loader.ts";
import { createNavCache } from "../src/shared/nav/legs.ts";
import { resolveStand } from "../src/shared/nav/stand.ts";
import { placeAt } from "../src/shared/scene-graph.ts";
import { DEFAULT_DOCTRINE } from "../packages/bot-client/src/brain-json.ts";
import { createLowLevelNav, type NavState } from "../packages/bot-client/src/nav/service.ts";
import { navigateCrossPortal } from "../packages/bot-client/src/nav/navigate.ts";
import { portalQueue } from "../packages/bot-client/src/portal-queue.ts";
import type { BotSession } from "../packages/bot-client/src/connection.ts";

const loaded = loadArena();
const graph = loaded.sceneGraph!;
const doors = loaded.view.doors;
const portal = graph.portals.find((row) => row.kind === "door" && row.door && doors.some((door) => door.id === row.door));
const doorId = portal ? (portal.door ?? portal.id) : "";
const stand = doorId === "" ? undefined : resolveStand({ kind: "door", doorId }, graph, doors);

test("r5_crossPortal_slot_follows_the_live_queue_head", () => {
  assert.ok(portal, "no door portal in the arena");
  assert.ok(stand, "no resolved door stand");
  const logs: string[] = [];
  const session = {
    spectate: false,
    close() {},
    input: { sendInput() {}, use: () => false, fire: () => false, grenade: () => false, resetSeq() {}, callElevator() {} },
    claims: { acquire() {}, release() {} },
    messages: { say: () => true },
    world: {
      aabbs: loaded.view.aabbs,
      pawnRadius: loaded.view.pawnRadius,
      pawnHeight: loaded.view.pawnHeight,
      self: () => ({ id: 1, x: stand.x, y: stand.y, z: stand.z, yaw: stand.yaw }),
      others: () => [],
      cabs: () => [],
      door: (id: string) => doors.find((door) => door.id === id),
      doors: () => doors,
      doorBody: (id: string) => doors.find((door) => door.id === id),
      pickups: () => [],
      pickupPlacements: () => [],
      keys: () => [],
      weapon: () => "",
      ammo: () => 0,
      scope: () => ["scene-graph"],
      spatialDag: () => undefined,
      sceneGraph: () => graph,
      sceneGraphHash: () => "real",
      regions: () => loaded.regions,
      placeOf: (pos: { x: number; y: number; z: number }) => {
        const place = placeAt(graph, pos.x, pos.y, pos.z);
        return { id: place.id, kind: place.kind };
      },
      health: () => ({ hp: 100, dead: false }),
      healthOf: () => ({ hp: 100, dead: false }),
      playerIds: () => new Set([1]),
      teamOf: () => undefined,
      claims: () => new Map(),
      claimsSupported: () => false,
    },
  } as unknown as BotSession;
  const state: NavState = {
    session,
    doctrine: DEFAULT_DOCTRINE,
    clock: () => 0,
    log: (line: string) => logs.push(line),
    send: () => {},
    here: () => stand.place,
    gate: () => "open",
    cache: createNavCache(),
    stand,
  };
  const low = createLowLevelNav(state);
  const targets: Array<{ x: number; z: number }> = [];
  const walkToPoint: typeof low.walkToPoint = (pose, target, omit) => {
    targets.push({ x: target.x, z: target.z });
    return low.walkToPoint(pose, target, omit);
  };
  const ctx = { ...low, walkToPoint };
  const pose = { x: stand.x, y: stand.y, z: stand.z, vx: 0, vz: 0, yaw: stand.yaw };
  // Three tickets ahead with explicit (older) arrivals; the self is ticket 3, not granted.
  portalQueue.request(doorId, 101, 0, 1_000);
  portalQueue.request(doorId, 102, 0, 1_001);
  portalQueue.request(doorId, 103, 0, 1_002);
  try {
    const step = navigateCrossPortal(ctx, `crossPortal:${doorId}`, doorId, pose);
    assert.ok(step, "the crossPortal step was not created");
    assert.equal(targets.length, 1, "the initial slot walk is planned once");
    // The head crosses/releases; the self's live index drops from 3 to 2.
    portalQueue.release(doorId, 101);
    step.tick(pose, 0, 0);
    assert.equal(targets.length, 2, "the live index change must re-plan the slot walk");
    const align = /ALIGNTARGET .* target=(-?[0-9.]+),(-?[0-9.]+)/.exec(logs.join("\n"));
    assert.ok(align, "the ALIGNTARGET line is missing");
    const ax = Number(align[1]);
    const az = Number(align[2]);
    const dist = (target: { x: number; z: number }): number => Math.hypot(target.x - ax, target.z - az);
    assert.ok(dist(targets[1]!) < dist(targets[0]!), "the re-planned slot is closer to the align");
  } finally {
    portalQueue.release(doorId, 102);
    portalQueue.release(doorId, 103);
    portalQueue.release(doorId, 1);
  }
});
