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
