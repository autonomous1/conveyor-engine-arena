import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { createArenaDoors } from "../src/server/doors.ts";
import { createArenaFire } from "../src/server/fire.ts";
import { startHostLoop } from "../src/server/game.ts";
import { createArenaHost, npcPatrolPlaces } from "../src/server/arena-host.ts";
import { npcLaunchSpecs, npcLauncherRequested, startArenaServer } from "../src/server/main.ts";

// The 496 removed the old host brain/sense/wander; the 501 removes the dead
// debug/labels and the old bot-only fire/door hooks. The 494 seat/the 495
// launcher and the host's fire/door frame surface stay.

const source = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("the_dead_host_bot_hooks_and_labels_are_retired", () => {
  assert.equal(existsSync(new URL("../src/server/bot-label.ts", import.meta.url)), false, "the host bot-label module is gone");

  const arenaHost = source("src/server/arena-host.ts");
  assert.ok(!/\bbotDebug\b/.test(arenaHost), "arena-host still has botDebug");
  assert.ok(!/\bfire\.forgetBot\b/.test(arenaHost), "arena-host still forgets the old bot fire gate");
  assert.ok(!/\bbot-label\b/.test(arenaHost), "arena-host still references the bot-label module");

  const main = source("src/server/main.ts");
  assert.ok(!/\bARENA_BOT_DEBUG\b/.test(main), "main still reads ARENA_BOT_DEBUG");
  assert.ok(!/\bbotDebug\b/.test(main), "main still passes botDebug");

  const doors = source("src/server/doors.ts");
  assert.ok(!/\buseDoorAs\b/.test(doors), "doors still exposes the old bot-only useDoorAs");

  const fire = source("src/server/fire.ts");
  assert.ok(!/\bfireAsBot\b/.test(fire), "fire still exposes the old fireAsBot");
  assert.ok(!/\bforgetBot\b/.test(fire), "fire still exposes the old forgetBot");

  const game = source("src/server/game.ts");
  assert.ok(!/\buseDoorAs\b/.test(game), "game still references the old useDoorAs");
  assert.ok(!/\bfireAsBot\b/.test(game), "game still references the old fireAsBot");
});

test("the_host_npc_seat_launcher_and_fire_door_surface_remain", () => {
  for (const fn of [createArenaHost, startArenaServer, npcPatrolPlaces, npcLaunchSpecs, npcLauncherRequested, startHostLoop, createArenaFire, createArenaDoors]) {
    assert.equal(typeof fn, "function");
  }
});
