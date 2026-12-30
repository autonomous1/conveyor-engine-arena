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

test("npc_patrol_places_are_the_teams_reachable_base_places", () => {
  const loaded = loadArena();
  const all = loaded.regions!.places.map((place) => place.placeId);
  const a = npcPatrolPlaces(loaded, "a");
  const b = npcPatrolPlaces(loaded, "b");
  const union = npcPatrolPlaces(loaded);
  assert.ok(a.length >= 2 && b.length >= 2, `the team lists are too short: ${a.length}/${b.length}`);
  assert.ok(a.length < all.length && b.length < all.length, "the 108 all-place list is not the team patrol");
  assert.ok(a.includes("brutalist-building-1-cbake.floor-1.hall"), "team a's base hall");
  assert.ok(b.includes("brutalist-building-1-cbake-5.floor-1.hall"), "team b's base hall");
  assert.ok(a.every((place) => place.startsWith("brutalist-building-1-cbake.")), "team a's base building");
  assert.ok(b.every((place) => place.startsWith("brutalist-building-1-cbake-5.")), "team b's base building");
  assert.equal(a.includes("outside"), false, "the outside is not the team base patrol");
  assert.equal(a.some((place) => place.startsWith("brutalist-building-1-cbake-0.") || place.startsWith("brutalist-building-1-cbake-9.") || place.startsWith("brutalist-building-2")), false, "the locked/other-team places");
  assert.equal(a.filter((place) => b.includes(place)).length, 0, "the team a/b bases do not overlap");
  assert.deepEqual([...new Set([...a, ...b])].sort(), [...union].sort(), "the no-team union is the two team lists");
  assert.ok(union.length < all.length, "the union is not the 108 all-place list");
  assert.deepEqual(npcPatrolPlaces(loaded, "unknown"), [], "an unknown team has no places");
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
  const goals = specs.map((spec) => flag(spec.args, "--goal") ?? "");
  const placesOf = (goal: string): string[] => goal.slice("patrol:".length).split(",");
  const a = npcPatrolPlaces(loaded, "a");
  const b = npcPatrolPlaces(loaded, "b");
  assert.ok(goals.every((goal) => goal.startsWith("patrol:")), JSON.stringify(goals));
  assert.deepEqual(placesOf(goals[0]!), a, "seat 1 patrols the team a list from the start");
  assert.deepEqual(placesOf(goals[1]!), [...a.slice(1), a[0]], "seat 2 is rotated one");
  assert.deepEqual(placesOf(goals[2]!), [...a.slice(2), ...a.slice(0, 2)], "seat 3 is rotated two");
  assert.deepEqual(placesOf(goals[3]!), [...a.slice(3), ...a.slice(0, 3)], "seat 4 is rotated three");
  assert.deepEqual(placesOf(goals[4]!), b, "seat 5 patrols the team b list from the start");
  assert.deepEqual(placesOf(goals[5]!), [...b.slice(1), b[0]], "seat 6 is rotated one");
  assert.equal(new Set(goals).size, specs.length, "the 8 goals are all different");
  assert.equal(placesOf(goals[0]!).includes("outside"), false, "the patrol does not name the outside");
  assert.ok(placesOf(goals[0]!).some((place) => place.endsWith(".floor-1.hall")), "the patrol names the base hall");
  assert.ok(flag(first.args, "--timeout-s"));
  // The team file carries the host team (the 498 CLI forwards the id).
  assert.equal(first.teamId, "a");
  assert.equal(specs[4]!.teamId, "b");
  assert.equal(specs[4]!.name, "bravo-1");
});
