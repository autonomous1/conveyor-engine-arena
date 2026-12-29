import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { before, test } from "node:test";
import { startArenaServer } from "../src/server/main.ts";
import { loadArena } from "../src/server/world-loader.ts";
import { startLiveArena, until } from "./support/live-arena.ts";
import { openRosterTap } from "./support/roster-tap.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

/** The host team each seat gets from the 4v4 team files. */
const teamFor = new Map<number, string>();
for (const name of readdirSync(join(repoRoot, "packages/bot-client/teams")).filter((file) => /^team-.*\.json$/.test(file))) {
  const file = JSON.parse(readFileSync(join(repoRoot, "packages/bot-client/teams", name), "utf8")) as {
    id: string;
    members: Array<{ seat: number }>;
  };
  for (const member of file.members) if (!teamFor.has(member.seat)) teamFor.set(member.seat, file.id);
}

before(() => {
  // The host's launcher spawns the built ce-bot; the scoped runner does not build it.
  execFileSync("npm", ["run", "build:bot"], { cwd: repoRoot, stdio: "ignore" });
});

test("a_missing_npc_token_file_halts_the_launcher", { timeout: 30_000 }, async () => {
  const logs: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  const host = await startArenaServer(0, true, {
    npcInstances: true,
    npcTokenFile: "/nonexistent/495-npc-token-file",
  });
  try {
    await until(
      () => (logs.some((line) => line.includes("[npc] launcher halted")) ? true : undefined),
      5_000,
      "the launcher halt log",
    );
    assert.deepEqual(host.npcPids?.() ?? [], [], "the halted launcher spawned no instance");
  } finally {
    console.log = original;
    await host.close();
  }
});

test("the_launcher_spawns_external_npc_seats", { timeout: 90_000 }, async () => {
  const loaded = loadArena();
  const npcs = loaded.agents.filter((agent) => agent.role !== "player");
  const expected = npcs.map((agent) => agent.id).sort((a, b) => a - b);
  const arena = await startLiveArena({ npcInstances: true, npcRestartMs: 200 });
  const tap = await openRosterTap(arena, "npc-launcher", true);
  try {
    const pids = arena.host.npcPids?.() ?? [];
    assert.equal(pids.length, expected.length, "the launcher spawns one external instance per host NPC");
    const frame = await tap.waitFor(
      (item) => expected.every((id) => item.ids.includes(id) && item.teams.some((row) => row.id === id)),
      20_000,
      "the external NPC seats",
    );
    assert.deepEqual([...frame.ids].sort((a, b) => a - b), expected);
    for (const id of expected) {
      assert.equal(frame.teams.find((row) => row.id === id)?.team, teamFor.get(id), `seat ${id} team`);
    }

    // A live instance exits; the supervisor restarts it at the same seat and the
    // host roster recovers (the 494 seat stays the actor).
    const beforeFrames = tap.frames().length;
    const victim = pids[0]!;
    process.kill(victim, "SIGTERM");
    const restarted = await until(
      () => {
        const now = arena.host.npcPids?.() ?? [];
        return now.length === expected.length && now.every((pid) => pid !== victim) ? now : undefined;
      },
      10_000,
      "the launcher restarts the exited instance",
    );
    assert.equal(restarted.length, expected.length);
    const recovered = await until(
      () =>
        tap
          .frames()
          .slice(beforeFrames)
          .find((item) => expected.every((id) => item.ids.includes(id))),
      10_000,
      "the restarted instance retakes its host seat",
    );
    assert.ok(recovered);
  } finally {
    tap.close();
    await arena.close();
  }
  const after = arena.host.npcPids?.() ?? [];
  assert.equal(after.length, 0, "close stops every NPC instance");
});
