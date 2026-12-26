// Task 343 — the R1c-2a Navigator target union and typed NavState. The 337/341
// gym goldens are the behavior proof; this test pins the target dispatch and the
// typed state wiring.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_DOCTRINE } from "../packages/bot-client/src/brain-json.ts";
import { createNavCache } from "../src/shared/nav/legs.ts";
import {
  createNavigator,
  type NavState,
  type NavTarget,
  type Navigator,
} from "../packages/bot-client/src/nav/service.ts";
import type { BotSession } from "../packages/bot-client/src/connection.ts";

function fakeSession(): BotSession {
  const door = { id: "door-1", locked: false, open: false };
  return {
    world: {
      aabbs: [],
      pawnRadius: 0.45,
      pawnHeight: 1.8,
      doors: () => [],
      cabs: () => [],
      doorBody: (id: string) => (id === "door-1" ? { position: [0, 0, 0] } : undefined),
      door: (id: string) => (id === "door-1" ? door : undefined),
      spatialDag: () => undefined,
      sceneGraph: () => undefined,
      self: () => undefined,
      others: () => [],
      pickupPlacements: () => [],
      pickups: () => [],
      keys: () => [],
      claims: () => new Map(),
    },
    claims: { acquire() {}, release() {} },
    input: {
      use: () => false,
      sendInput() {},
      callElevator() {},
    },
  } as unknown as BotSession;
}

function stateOf(logs: string[] = []): NavState {
  return {
    session: fakeSession(),
    doctrine: DEFAULT_DOCTRINE,
    clock: () => 0,
    log: (line) => {
      logs.push(line);
    },
    send: () => {},
    here: () => undefined,
    gate: () => "open",
    cache: createNavCache(),
    stand: undefined,
    resolvedStand: undefined,
    standYawSet: true,
    plan: undefined,
    doorClaim: undefined,
    operatorId: 1,
    sticky: undefined,
    collected: new Set<string>(),
    resolveStand: () => {},
    worldState: () => ({}),
  };
}

const POSE = { x: 0, y: 0, z: 0, vx: 0, vz: 0, yaw: 0 };

test("bot_nav_target_dispatches_unlock_through_the_navigator", () => {
  const nav: Navigator = createNavigator(stateOf());
  const run = nav.navigate({ kind: "unlock", door: "door-1" }, POSE);
  assert.ok(run, "the unlock target returns a Running step");
  assert.equal(run.kind, "unlock");
  assert.equal(run.arg, "door-1");
  assert.equal(run.id, "unlock:door-1");
});

test("bot_nav_target_accepts_every_union_kind_and_the_typed_state", () => {
  const logs: string[] = [];
  const nav = createNavigator(stateOf(logs));
  const targets: NavTarget[] = [
    { kind: "goTo", place: "hall" },
    { kind: "goToDoor", door: "door-1" },
    { kind: "crossPortal", door: "door-1", place: "outside" },
    { kind: "standAt", key: "k" },
    { kind: "standAlt", key: "k", x: 1, y: 0, z: 2, yaw: 0 },
    { kind: "ride", direction: "up", portal: "shaft" },
    { kind: "rideTo", shaft: "shaft", stop: "shaft@2" },
    { kind: "unlock", door: "door-1" },
    { kind: "pickup", pickupId: "item-1", movement: "pickup" },
    { kind: "walkPoint", x: 1, z: 2, movement: "takeCover" },
  ];
  for (const target of targets) {
    const run = nav.navigate(target, POSE);
    if (target.kind === "unlock") assert.ok(run, "the unlock target still returns a Running step");
    else assert.equal(run, undefined, `${target.kind} must fail closed with no graph/door`);
  }
  assert.ok(logs.some((line) => line.startsWith("NAV fail")), "the crossPortal target reported its typed failure");
});
