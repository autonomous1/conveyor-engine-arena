// Task 341 — the R1c-1 low-level movement service boundary. The 337 gym goldens
// are the behavior proof; this test pins the service's exported surface, the
// `createWalker` helpers, the `pressDoor` wrapper and the retained R1c-2 target
// types (which are not wired in R1c-1).
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_DOCTRINE } from "../packages/bot-client/src/brain-json.ts";
import { createNavCache } from "../src/shared/nav/legs.ts";
import {
  createLowLevelNav,
  createNavigator,
  type LowLevelNav,
  type NavState,
  type NavTarget,
  type Navigator,
} from "../packages/bot-client/src/nav/service.ts";
import {
  createDoorThread,
  createWalker,
  landingStand,
  shutNearStand,
  standFree,
} from "../packages/bot-client/src/nav/move.ts";
import type { BotSession } from "../packages/bot-client/src/connection.ts";
import { loadArena } from "../src/server/world-loader.ts";
import { createBotWorld } from "../packages/bot-client/src/world.ts";
import { capsuleOverlapsAabb } from "../src/shared/pickups.ts";
import { placeAt } from "../src/shared/scene-graph.ts";
import { resolveStand, type Stand } from "../src/shared/nav/stand.ts";
import type { Walk } from "../packages/bot-client/src/nav/types.ts";

function fakeSession(): { session: BotSession; sent: unknown[]; useCalls: { n: number } } {
  const sent: unknown[] = [];
  const useCalls = { n: 0 };
  const door = { id: "door-1", locked: false, open: false };
  const session = {
    world: {
      aabbs: [],
      pawnRadius: 0.45,
      pawnHeight: 1.8,
      doorBody: (id: string) => (id === "door-1" ? { position: [0, 0, 0] } : undefined),
      door: (id: string) => (id === "door-1" ? door : undefined),
      spatialDag: () => undefined,
      sceneGraph: () => undefined,
      self: () => undefined,
      others: () => [],
    },
    input: {
      use: () => {
        useCalls.n += 1;
        return true;
      },
    },
  } as unknown as BotSession;
  return { session, sent, useCalls };
}

function stateOf(session: BotSession, sent: unknown[] = []): NavState {
  return {
    session,
    doctrine: DEFAULT_DOCTRINE,
    clock: () => 0,
    log: () => {},
    send: (input) => {
      sent.push(input);
    },
    here: () => undefined,
    gate: () => "open",
    cache: createNavCache(),
  };
}

test("bot_nav_service_exposes_the_low_level_boundary", () => {
  const { session } = fakeSession();
  const state = stateOf(session);
  const nav: LowLevelNav = createLowLevelNav(state);
  assert.equal(typeof nav.walkPlace, "function");
  assert.equal(typeof nav.walkPoint, "function");
  assert.equal(typeof nav.standFor, "function");
  assert.equal(typeof nav.followFor, "function");
  assert.equal(typeof nav.threadFor, "function");
  assert.equal(typeof nav.useDoor, "function");
  assert.equal(nav.walkToPoint, nav.walkPoint);
  assert.equal(nav.threadFor, createDoorThread);
  assert.equal(nav.standFree, standFree);
  assert.equal(nav.landingStand, landingStand);
  assert.equal(nav.shutNearStand, shutNearStand);
  assert.equal(nav.session, session);
  assert.equal(nav.doctrine, DEFAULT_DOCTRINE);
  assert.equal(nav.here(), undefined);
  assert.equal(nav.gate({} as never), "open");
});

test("bot_nav_service_createWalker_returns_the_four_helpers", () => {
  const { session } = fakeSession();
  const walker = createWalker(stateOf(session));
  assert.equal(typeof walker.walkToPlace, "function");
  assert.equal(typeof walker.walkToPoint, "function");
  assert.equal(typeof walker.chooseStand, "function");
  assert.equal(typeof walker.makeFollow, "function");
});

test("bot_nav_service_useDoor_wraps_pressDoor", () => {
  const { session, sent, useCalls } = fakeSession();
  const nav = createLowLevelNav(stateOf(session, sent));
  const use = { started: 0, sent: false, second: false, secondAt: 0 };
  const status = nav.useDoor("door-1", use, { x: 0, y: 0, z: 0, vx: 0, vz: 0, yaw: 0 }, 0);
  assert.equal(status, "running");
  assert.equal(use.sent, true);
  assert.equal(useCalls.n, 1);
  assert.equal(sent.length, 1);
});

test("bot_nav_service_keeps_the_r1c2_target_boundary", () => {
  const target: NavTarget = { kind: "crossPortal", door: "door-1", place: "outside" };
  const navigator: Navigator = { navigate: () => undefined };
  assert.equal(target.kind, "crossPortal");
  assert.equal(navigator.navigate(target, { x: 0, y: 0, z: 0, vx: 0, vz: 0, yaw: 0 }), undefined);
});

test("bot_nav_service_dispatches_the_stand_alt_target", () => {
  // R3d: the alternative stand target has a service case; it fails closed without
  // a matching resolved stand (the alternative point is bound by the brain).
  const { session } = fakeSession();
  const nav = createNavigator(stateOf(session));
  const target: NavTarget = { kind: "standAlt", key: "k", x: 1, y: 0, z: 2, yaw: 0 };
  assert.equal(nav.navigate(target, { x: 0, y: 0, z: 0, vx: 0, vz: 0, yaw: 0 }), undefined);
});

// Task 364 — the 363 beginStand fallback: a team-spread vertex that cannot be walked
// (the cover pair's shut-door vertex) falls back to the mission stand point; the
// single-bot path is unchanged.
const loaded = loadArena();
const r5Graph = loaded.sceneGraph!;
const r5Doors = loaded.view.doors;
const r5Stand = resolveStand({ kind: "point", x: 0, y: 0, z: 0 }, r5Graph, r5Doors)!;
const R5_POSE = { x: 0, y: 0, z: 0, vx: 0, vz: 0, yaw: 0 };

function r5Session(teamIds: readonly number[]): BotSession {
  const claims = new Map<string, { owner: number }>();
  // The team spread at rank 0 is stand.x + teamSpreadM (1.2 m); block that point and
  // the whole 1 m snap radius, while leaving the stand point at (0, 0) free.
  const block = { minX: 0.8, maxX: 2.0, minY: 0, maxY: 2, minZ: -1.5, maxZ: 1.5 };
  return {
    spectate: false,
    close() {},
    input: { sendInput() {}, use: () => false, fire: () => false, grenade: () => false, resetSeq() {}, callElevator() {} },
    claims: { acquire() {}, release() {}, claims: () => claims },
    messages: { say: () => true },
    world: {
      aabbs: [...loaded.view.aabbs, block],
      pawnRadius: loaded.view.pawnRadius,
      pawnHeight: loaded.view.pawnHeight,
      self: () => ({ id: 1, x: 0, y: 0, z: 0, yaw: 0 }),
      others: () => [],
      cabs: () => [],
      door: (id: string) => r5Doors.find((item) => item.id === id),
      doors: () => r5Doors,
      doorBody: (id: string) => r5Doors.find((item) => item.id === id),
      pickups: () => [],
      pickupPlacements: () => [],
      keys: () => [],
      weapon: () => "",
      ammo: () => 0,
      scope: () => ["scene-graph"],
      spatialDag: () => undefined,
      sceneGraph: () => r5Graph,
      sceneGraphHash: () => "real",
      regions: () => loaded.regions,
      placeOf: (pos: { x: number; y: number; z: number }) => {
        const place = placeAt(r5Graph, pos.x, pos.y, pos.z);
        return { id: place.id, kind: place.kind };
      },
      health: () => ({ hp: 100, dead: false }),
      healthOf: () => ({ hp: 100, dead: false }),
      playerIds: () => new Set(teamIds),
      teamOf: (id: number) => (teamIds.includes(id) ? "a" : undefined),
      claims: () => claims,
      claimsSupported: () => false,
    },
  } as unknown as BotSession;
}

function r5State(session: BotSession, resolve?: (walked: Walk) => void): NavState {
  return {
    session,
    doctrine: DEFAULT_DOCTRINE,
    clock: () => 0,
    log: () => {},
    send: () => {},
    here: () => r5Stand.place,
    gate: () => "open",
    cache: createNavCache(),
    stand: r5Stand,
    resolvedStand: { key: r5Stand.key, x: r5Stand.x, y: r5Stand.y, z: r5Stand.z, yaw: r5Stand.yaw },
    standYawSet: true,
    operatorId: undefined,
    sticky: undefined,
    collected: new Set<string>(),
    resolveStand: resolve ?? (() => {}),
    worldState: () => ({}),
  };
}

test("r5_beginStand_falls_back_to_the_mission_stand", () => {
  let walked: Walk | undefined;
  const nav = createNavigator(r5State(r5Session([1, 2]), (walk) => { walked = walk; }));
  const run = nav.navigate({ kind: "standAt", key: r5Stand.key }, R5_POSE);
  assert.ok(run, "the spread-vertex walk must fall back to the mission stand");
  assert.equal(run.id, `standAt:${r5Stand.key}`);
  assert.ok(walked, "the fallback walk must be resolved");
});

test("r5_beginStand_single_bot_uses_the_stand", () => {
  const nav = createNavigator(r5State(r5Session([1])));
  const run = nav.navigate({ kind: "standAt", key: r5Stand.key }, R5_POSE);
  assert.ok(run, "the single-bot stand walk must still work");
});

test("host_bot_collision_radius_contract_at_the_a_hall_corner", () => {
  const loaded = loadArena();
  const pose = { x: -34.71, y: 0, z: 28.01 };
  // The loaded (unowned) host agents carry the static 0.4 radius; the 421/419
  // owned player is the 0.45 host collision exception.
  assert.deepEqual(
    loaded.agents.slice(0, 4).map((agent) => loaded.world.store.view(agent.id)?.radius),
    [0.4, 0.4, 0.4, 0.4],
  );
  assert.equal(loaded.view.pawnRadius, 0.4);
  const world = createBotWorld({
    aabbs: loaded.view.aabbs,
    doors: loaded.view.doors,
    pawnRadius: loaded.view.pawnRadius,
    spatialDag: loaded.view.spatialDag,
    spatialDagHash: loaded.view.spatialDagHash,
  });
  assert.equal(world.pawnRadius, 0.4);
  world.noteOwned(1);
  world.applySnapshot({
    spawns: [{
      entity: 1,
      view: {
        position: { x: pose.x, y: pose.y, z: pose.z },
        rotation: { y: 0, w: 1 },
        render: { type: "player" },
        radius: 0.45,
      },
    }],
  });
  // The self's snapshot view.radius is the host's effective collision radius.
  assert.equal(world.self()?.radius, 0.45);
  assert.equal(world.pawnRadius, 0.45);
  const overlaps = (radius: number) => loaded.view.aabbs.filter((box) => capsuleOverlapsAabb(pose.x, pose.y, pose.z, radius, 1.8, box)).length;
  assert.equal(overlaps(0.4), 0);
  assert.equal(overlaps(0.45), 2);
});
