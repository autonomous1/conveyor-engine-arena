import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { npcPatrolPlaces } from "../src/server/arena-host.ts";
import { npcLaunchSpecs, npcLauncherRequested } from "../src/server/main.ts";
import { loadArena } from "../src/server/world-loader.ts";

// The 495 launcher plan: the host's place list, the ce-bot argv contract, the
// --no-npcs/env switch, and the build:bot wiring. No child is spawned here.

function flag(args: readonly string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
}

test("npc_patrol_places_are_the_host_place_list", () => {
  const loaded = loadArena();
  const places = npcPatrolPlaces(loaded);
  assert.ok(places.length >= 2, `the host place list is too short: ${places.length}`);
  assert.ok(places.includes("outside"), "the host place list includes outside");
  assert.ok(places.some((place) => place.endsWith(".floor-1.hall")), "the host place list includes a hall");
  assert.deepEqual(places, loaded.regions!.places.map((place) => place.placeId));
});

test("the_no_npcs_flag_and_env_disable_the_launcher", () => {
  assert.equal(npcLauncherRequested([], {}), true);
  assert.equal(npcLauncherRequested(["--no-npcs"], {}), false);
  assert.equal(npcLauncherRequested([], { ARENA_NO_NPCS: "1" }), false);
  assert.equal(npcLauncherRequested([], { ARENA_NO_NPCS: "true" }), false);
  assert.equal(npcLauncherRequested([], { ARENA_NO_NPCS: "0" }), true);
});

test("the_build_script_includes_the_bot_bundle", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    scripts?: Record<string, string>;
  };
  const build = pkg.scripts?.build ?? "";
  assert.ok(build.includes("build:bot"), `the build does not include build:bot: ${build}`);
  assert.equal(pkg.scripts?.["build:bot"], "node scripts/build-bot.mjs");
  assert.ok(String(pkg.scripts?.start).includes("dist/server/main.js"));
  const script = readFileSync(new URL("../scripts/build-bot.mjs", import.meta.url), "utf8");
  assert.ok(script.includes("packages/bot-client/dist/ce-bot.mjs"), "the ce-bot output path");
  assert.ok(script.includes("#!/usr/bin/env node"), "the ce-bot shebang");
  assert.ok(script.includes("chmod"), "the ce-bot executable bit");
});

test("npc_launcher_plan_uses_the_ce_bot_contract", async () => {
  const loaded = loadArena();
  const npcs = loaded.agents.filter((agent) => agent.role !== "player");
  const specs = await npcLaunchSpecs({
    loaded,
    url: "http://127.0.0.1:1",
    tokenFile: "/tmp/495-npc-token",
  });
  assert.equal(specs.length, npcs.length, "one external instance per host NPC");
  assert.deepEqual(specs.map((spec) => spec.seat), npcs.map((agent) => agent.id));
  const first = specs[0]!;
  assert.ok(first.ceBot.endsWith("packages/bot-client/dist/ce-bot.mjs"), first.ceBot);
  assert.equal(first.args[0], "run");
  assert.equal(flag(first.args, "--url"), "http://127.0.0.1:1");
  assert.equal(flag(first.args, "--token-file"), "/tmp/495-npc-token");
  assert.equal(flag(first.args, "--name"), "alpha-1");
  assert.equal(flag(first.args, "--role"), "bot");
  assert.equal(flag(first.args, "--seat"), "1");
  assert.ok(flag(first.args, "--team")?.endsWith("packages/bot-client/teams/team-a.json"), flag(first.args, "--team"));
  assert.equal(flag(first.args, "--model"), "npc-default");
  assert.equal(flag(first.args, "--brain-role"), "npc");
  assert.equal(flag(first.args, "--brain"), "brains/npc-default.json");
  assert.equal(flag(first.args, "--risk"), "medium");
  const goal = flag(first.args, "--goal");
  assert.ok(goal !== undefined && goal.startsWith("patrol:"), goal);
  assert.ok(goal.includes("outside"), "the patrol names the outside place");
  assert.ok(goal.includes(".floor-1.hall"), "the patrol names a hall");
  assert.ok(flag(first.args, "--timeout-s"));
  // The team file carries the host team (the 498 CLI forwards the id).
  assert.equal(first.teamId, "a");
  assert.equal(specs[4]!.teamId, "b");
  assert.equal(specs[4]!.name, "bravo-1");
});
