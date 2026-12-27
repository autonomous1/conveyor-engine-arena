// Task 418 — audit the production 405 slot/gate contract against the 417 gym adapter.
// The production proto macro (proto/nav/navigate.ts) waits the rank-1 in phase=gate at
// the door (step.moving=false, zero send, queueHoldMs), does not request early, requests
// after the rank-0 done, and the slot phase re-reads the live index. The PortalQueue's
// index is the priority/FIFO position, not the team rank. The 417 gym's early rank-1
// request (inRequest=1, slotIndex=request(...).index=0) is the gym adapter divergence.
// The proto macro cannot be imported into the main test/ harness (ts-ext-hook maps `.js`
// only under src/); the test exercises the proto PortalQueue and the src slot/live macro,
// and pins the proto gate/slot source order. This is a characterization, not a fail-first.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { loadArena } from "../src/server/world-loader.ts";
import { createNavCache } from "../src/shared/nav/legs.ts";
import { resolveStand } from "../src/shared/nav/stand.ts";
import { placeAt } from "../src/shared/scene-graph.ts";
import { DEFAULT_DOCTRINE } from "../packages/bot-client/src/brain-json.ts";
import { createLowLevelNav, type NavState } from "../packages/bot-client/src/nav/service.ts";
import { navigateCrossPortal } from "../packages/bot-client/src/nav/navigate.ts";
import { doneClaimKey } from "../packages/bot-client/src/nav/move.ts";
import { portalQueue } from "../packages/bot-client/src/portal-queue.ts";
import { PortalQueue } from "../packages/bot-client/proto/portal-queue.ts";
import type { BotSession } from "../packages/bot-client/src/connection.ts";

const DOOR_ID = "brutalist-building-1-cbake.door-1-1-9-22-0";
const loaded = loadArena();
const graph = loaded.sceneGraph!;
const doors = loaded.view.doors;
const portal = graph.portals.find((row) => row.kind === "door" && (row.door ?? row.id) === DOOR_ID);
const stand = portal ? resolveStand({ kind: "door", doorId: DOOR_ID }, graph, doors) : undefined;

function doorContext(selfId = 1, opts: { team?: { ids: number[]; claims?: Map<string, unknown> } } = {}) {
  const logs: string[] = [];
  const targets: Array<{ x: number; z: number }> = [];
  const sends: Array<{ moveX: number; moveZ: number; yaw: number }> = [];
  const claims = opts.team?.claims ?? new Map<string, unknown>();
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
      self: () => ({ id: selfId, x: stand!.x, y: stand!.y, z: stand!.z, yaw: stand!.yaw }),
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
      playerIds: () => new Set(opts.team?.ids ?? [selfId]),
      teamOf: () => (opts.team ? "a" : undefined),
      claims: () => claims,
      claimsSupported: () => false,
    },
  } as unknown as BotSession;
  const state: NavState = {
    session,
    doctrine: DEFAULT_DOCTRINE,
    clock: () => 0,
    log: (line: string) => logs.push(line),
    send: (input) => sends.push({ moveX: input.moveX, moveZ: input.moveZ, yaw: input.yaw }),
    here: () => stand!.place,
    gate: () => "open",
    cache: createNavCache(),
    stand,
  };
  const low = createLowLevelNav(state);
  const walkToPoint: typeof low.walkToPoint = (pose, target, omit) => {
    targets.push({ x: target.x, z: target.z });
    return low.walkToPoint(pose, target, omit);
  };
  const ctx = { ...low, walkToPoint };
  const pose = { x: stand!.x, y: stand!.y, z: stand!.z, vx: 0, vz: 0, yaw: stand!.yaw };
  return { session, logs, targets, sends, ctx, pose };
}

function alignGeometry(logs: readonly string[]): { ax: number; az: number; s0x: number; s0z: number; s1x: number; s1z: number } {
  const match = /ALIGNTARGET .*target=(-?[0-9.]+),(-?[0-9.]+) .*slot0=(-?[0-9.]+),(-?[0-9.]+) slot1=(-?[0-9.]+),(-?[0-9.]+)/.exec(logs.join("\n"));
  assert.ok(match, "the production ALIGNTARGET line is missing");
  const [ax, az, s0x, s0z, s1x, s1z] = match.slice(1).map(Number) as [number, number, number, number, number, number];
  return { ax, az, s0x, s0z, s1x, s1z };
}

test("portal_queue_405_index_is_fifo_not_rank", () => {
  const queue = new PortalQueue();
  // The 417 gym's early rank-1 request: rank 1 (priority -1) asks first, from idle.
  const rank1 = queue.request(DOOR_ID, 2, -1, 100);
  assert.deepEqual(rank1, { index: 0, granted: true });
  // The rank 0 (priority 0) then sorts ahead; the early rank 1 keeps the active token.
  const rank0 = queue.request(DOOR_ID, 1, 0, 101);
  assert.deepEqual(rank0, { index: 0, granted: false });
  assert.equal(queue.status(DOOR_ID).active, 2);
  assert.equal(queue.granted(DOOR_ID, 1), false);
  assert.equal(queue.granted(DOOR_ID, 2), true);
  // Idempotent request: the rank 1's index is now the FIFO position 1.
  const again = queue.request(DOOR_ID, 2, -1, 102);
  assert.deepEqual(again, { index: 1, granted: true });
  // The rank 0 leaves; the rank 1 is the live head (index 0, granted).
  queue.release(DOOR_ID, 1, 103);
  const live = queue.request(DOOR_ID, 2, -1, 104);
  assert.deepEqual(live, { index: 0, granted: true });
  assert.equal(queue.granted(DOOR_ID, 2), true);
});

test("production_405_slotat_geometry_and_live_head", () => {
  assert.ok(portal, "the 417 door portal is missing");
  assert.ok(stand, "the 417 door stand is missing");
  portalQueue.reset();
  try {
    portalQueue.request(DOOR_ID, 101, 0, 1_000);
    portalQueue.request(DOOR_ID, 102, 0, 1_001);
    portalQueue.request(DOOR_ID, 103, 0, 1_002);
    const fixture = doorContext(1);
    const step = navigateCrossPortal(fixture.ctx, `crossPortal:${DOOR_ID}`, DOOR_ID, fixture.pose);
    assert.ok(step, "the crossPortal step was not created");
    const geometry = alignGeometry(fixture.logs);
    // The src macro fixture is the 365/366 slot code, not the 405 proto's align;
    // its slot0 is -20.88,27.66 (the 417 report's production/gym slot0 is
    // -24.38,26.66). The spacing below is the production 1.2 + 2.0*index rule.
    assert.ok(Math.hypot(geometry.s1x - geometry.s0x, geometry.s1z - geometry.s0z) > 1.9, "slotAt(1) is 2.0 m behind slotAt(0)");
    assert.equal(fixture.targets.length, 1, "the initial slot walk is planned once");
    const slot3 = fixture.targets[0]!;
    assert.ok(
      Math.hypot(slot3.x - geometry.ax, slot3.z - geometry.az) >
        Math.hypot(geometry.s0x - geometry.ax, geometry.s0z - geometry.az),
      "the self (ticket 3) plans a slot behind slotAt(0)",
    );

    // The head clears; the self's live index drops from 3 to 2 and the slot re-plans.
    portalQueue.release(DOOR_ID, 101);
    step.tick(fixture.pose, 0, 0);
    assert.equal(fixture.targets.length, 2, "the live index change must re-plan the slot walk");
    const slot2 = fixture.targets[1]!;
    assert.ok(
      Math.hypot(slot2.x - slot3.x, slot2.z - slot3.z) > 1.9,
      "live index 3 -> 2 moves one 2.0 m slot closer",
    );
    console.log(
      "418 PROBE production slot/live\n" +
        fixture.logs
          .filter((line) => /(ALIGNTARGET|phase=request|phase=slot|phase=granted|index=)/.test(line))
          .join("\n"),
    );
  } finally {
    portalQueue.release(DOOR_ID, 102);
    portalQueue.release(DOOR_ID, 103);
    portalQueue.release(DOOR_ID, 1);
    portalQueue.reset();
  }
});

test("production_405_rank0_slot_to_align", () => {
  assert.ok(portal, "the 417 door portal is missing");
  assert.ok(stand, "the 417 door stand is missing");
  portalQueue.reset();
  try {
    const fixture = doorContext(1);
    const step = navigateCrossPortal(fixture.ctx, `crossPortal:${DOOR_ID}`, DOOR_ID, fixture.pose);
    assert.ok(step, "the crossPortal step was not created");
    assert.equal(portalQueue.granted(DOOR_ID, 1), true);
    const geometry = alignGeometry(fixture.logs);
    const initial = fixture.targets.at(-1)!;
    assert.ok(Math.hypot(initial.x - geometry.s0x, initial.z - geometry.s0z) < 0.05);
    // The rank 0 is the queue head: slot -> align, no gate.
    assert.equal(step.tick(fixture.pose, 0, 1000), "running");
    assert.equal(step.tick(fixture.pose, 0, 1100), "running");
    const align = fixture.targets.at(-1)!;
    assert.ok(Math.hypot(align.x - geometry.ax, align.z - geometry.az) < 0.05, "the rank 0 plans the door align");
  } finally {
    portalQueue.reset();
  }
});

test("production_405_gate_abandons_to_the_token_queue_after_the_hold", () => {
  assert.ok(portal, "the 417 door portal is missing");
  assert.ok(stand, "the 417 door stand is missing");
  portalQueue.reset();
  try {
    const fixture = doorContext(2, { team: { ids: [1, 2] } });
    const step = navigateCrossPortal(fixture.ctx, `crossPortal:${DOOR_ID}`, DOOR_ID, fixture.pose);
    assert.ok(step, "the rank-1 crossPortal step was not created");
    assert.equal(step.tick(fixture.pose, 0, 1000), "running");
    assert.equal(step.tick(fixture.pose, 1, 12001), "running", "the gate must abandon into the queue, not fail");
    const text = fixture.logs.join("\n");
    assert.match(text, /phase=gate .*gate=abandoned wait=12\.00s/);
    assert.ok(!text.includes("token-timeout"), text);
    assert.match(text, /phase=request .*gate=done/);
  } finally {
    portalQueue.reset();
  }
});

test("production_405_gate_keeps_gate_done_when_the_previous_rank_claimed", () => {
  assert.ok(portal, "the 417 door portal is missing");
  assert.ok(stand, "the 417 door stand is missing");
  portalQueue.reset();
  try {
    const claims = new Map<string, unknown>([[doneClaimKey("a", DOOR_ID, 0), 1]]);
    const fixture = doorContext(2, { team: { ids: [1, 2], claims } });
    const step = navigateCrossPortal(fixture.ctx, `crossPortal:${DOOR_ID}`, DOOR_ID, fixture.pose);
    assert.ok(step, "the rank-1 crossPortal step was not created");
    const text = fixture.logs.join("\n");
    assert.match(text, /gate=done/);
    assert.ok(!text.includes("gate=abandoned"), text);
  } finally {
    portalQueue.reset();
  }
});

test("production_405_gate_and_live_slot_source_order", () => {
  const source = readFileSync(new URL("../packages/bot-client/src/nav/navigate.ts", import.meta.url), "utf8");
  assert.match(source, /const gateReady = \(\): boolean =>[\s\S]*prevDoneKey[\s\S]*claims\(\)\.get\(prevDoneKey\)/);
  assert.match(source, /let phase:[^\n]*= gate \? "slot" : "gate"/);
  const gateStart = source.indexOf('if (phase === "gate")');
  const slotStart = source.indexOf('if (phase === "slot")');
  const alignStart = source.indexOf('if (phase === "align")');
  assert.ok(gateStart > 0 && slotStart > gateStart && alignStart > slotStart, "the gate/slot/align phase order");
  const gateBlock = source.slice(gateStart, slotStart);
  assert.match(gateBlock, /step\.moving = false/);
  assert.match(gateBlock, /const ready = gateReady\(\)/);
  assert.match(gateBlock, /if \(!ready\)/);
  assert.match(gateBlock, /gate=abandoned/);
  assert.doesNotMatch(gateBlock, /fail\("token-timeout", "gate"\)/);
  assert.ok(gateBlock.indexOf("if (!ready)") < gateBlock.indexOf("portalQueue.request"), "no token request before the gate is ready");
  assert.match(gateBlock, /ticket = portalQueue\.request\(doorId, selfId, priority\)/);
  const slotBlock = source.slice(slotStart, alignStart);
  assert.match(slotBlock, /const live = portalQueue\.request\(doorId, selfId, priority\)/);
  assert.match(slotBlock, /if \(live\.index !== ticket\.index\)/);
  assert.match(slotBlock, /planSlot\(current\)/);
  assert.match(source, /const back = 1\.2 \+ 2\.0 \* index/);
  assert.match(source, /return \{ x: align\.x - ux \* side \* back \+ rx \* 0\.5/);
  console.log(
    "418 PROBE production gate/slot source\n" +
      gateBlock
        .split("\n")
        .filter((line) => /(phase === "gate"|step\.moving|gateReady|!ready|moveX: 0|portalQueue\.request|phase = "slot")/.test(line))
        .join("\n") +
      "\n" +
      slotBlock
        .split("\n")
        .filter((line) => /(phase === "slot"|const live|live\.index|planSlot\(current\))/.test(line))
        .join("\n"),
  );
});
