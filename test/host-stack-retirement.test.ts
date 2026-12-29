import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { createArenaHost } from "../src/server/arena-host.ts";
import { loadArena } from "../src/server/world-loader.ts";
import { doorPassage, doorStand, shouldYield, wishTo } from "../src/shared/nav/follow.ts";
import { navBoxes } from "../src/shared/nav/grid.ts";
import { createNavCache } from "../src/shared/nav/legs.ts";
import { planWedge } from "../src/shared/nav/path.ts";

// The 496 retires the old host stack, the old wander-stall debug and the 490
// shared route/grid/follower, while the shared helpers the read-only
// bot-client nav imports stay.

const source = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("the_old_host_stack_and_shared_port_are_gone", () => {
  for (const file of ["src/server/bot-brain.ts", "src/server/bot-sense.ts", "src/server/wander-debug.ts", "src/server/wander-debug-node.ts"]) {
    assert.equal(existsSync(new URL(`../${file}`, import.meta.url)), false, file);
  }
  assert.ok(!source("src/server/main.ts").includes("installWanderDebug"), "main still installs the wander debug");
  for (const [file, names] of [
    ["src/server/game.ts", ["steerUnownedWander", "stepUnownedWander", "planWanderTarget", "planEscapeGoal", "WanderNav", "wanderFollower", "doorsOnRoute", "doorFlags"]],
    ["src/shared/nav/path.ts", ["planPath", "planDagPoint", "replanNeeded"]],
    ["src/shared/nav/legs.ts", ["planLegs", "planDagLegs", "polylineHitsBlocks"]],
    ["src/shared/nav/grid.ts", ["buildGrid", "findLocalPath", "Grid", "cellBlocked"]],
    ["src/shared/nav/follow.ts", ["createFollower", "cellBlocked"]],
  ] as const) {
    const text = source(file);
    for (const name of names) {
      const declaration = name === "Grid"
        ? /export type Grid\b/
        : new RegExp(`(?:export\\s+)?function ${name}\\b|export type ${name}\\b`);
      assert.ok(!declaration.test(text), `${file} still declares ${name}`);
    }
  }
  assert.ok(source("src/server/game.ts").includes("export function startHostLoop"), "the plant loop is startHostLoop");
});

test("the_host_has_no_old_sense_or_wander", () => {
  const host = createArenaHost(loadArena(), { holdNpcs: true });
  try {
    assert.equal((host as { botSense?: unknown }).botSense, undefined, "the host exposes no old sense reader");
    const session = host as unknown as Record<string, unknown>;
    assert.equal(session.wanderNav, undefined);
    assert.equal(session.botBrain, undefined);
  } finally {
    host.stop();
  }
});

test("the_bot_client_shared_helpers_remain", () => {
  assert.equal(typeof shouldYield, "function");
  assert.equal(typeof wishTo, "function");
  assert.equal(typeof doorPassage, "function");
  assert.equal(typeof doorStand, "function");
  assert.equal(typeof navBoxes, "function");
  assert.equal(typeof createNavCache, "function");
  assert.equal(typeof planWedge, "function");
});
