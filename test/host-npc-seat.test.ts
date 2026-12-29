import assert from "node:assert/strict";
import { test } from "node:test";
import { connectBot } from "../packages/bot-client/src/connection.ts";
import { openNodeSocket } from "../packages/bot-client/src/node-socket.ts";
import { loadArena } from "../src/server/world-loader.ts";
import { startLiveArena, until } from "./support/live-arena.ts";
import { openRosterTap } from "./support/roster-tap.ts";

// The 494 host NPC seat: a hello `seat` may name an NPC agent (role !==
// "player"). The seat keeps the agent's id, place, team and loadout; it is
// never moved to a player pad, and the host roster/claims tables key on it.

test("hello_seat_claims_an_npc_at_its_own_place", { timeout: 30_000 }, async () => {
  const loaded = loadArena();
  const npc = loaded.agents.find((agent) => agent.role !== "player");
  assert.ok(npc, "the arena has an NPC agent");
  const home = loaded.world.store.view(npc.id)?.position;
  assert.ok(home, "the NPC has a pose");
  const arena = await startLiveArena();
  const tap = await openRosterTap(arena, "npc-seat-roster", true);
  let bot: Awaited<ReturnType<typeof connectBot>> | undefined;
  try {
    bot = await connectBot({
      url: arena.url,
      token: arena.token,
      name: "npc-seat",
      openSocket: openNodeSocket,
      seat: npc.id,
      team: "b",
      role: "bot",
    });
    const self = await until(() => bot!.world.self(), 5_000, "npc seat");
    assert.equal(self.id, npc.id, "the seat request owns the NPC agent");
    assert.ok(
      Math.hypot(self.x - home.x, self.z - home.z) < 0.05,
      `the NPC moved off its place: (${self.x}, ${self.z}) vs (${home.x}, ${home.z})`,
    );
    assert.ok(
      !bot.world.playerSpawns.some((pad) => Math.hypot(self.x - pad.x, self.z - pad.z) < 0.8),
      "an NPC seat is not placed on a player pad",
    );
    const team = await until(() => bot!.world.teamOf(npc.id), 5_000, "npc team");
    assert.equal(team, "b", "the hello team is the host team");
    assert.ok(bot.world.playerIds().has(npc.id), "the NPC seat is on the host roster");
    const frame = await tap.waitFor(
      (item) => item.ids.includes(npc.id) && item.teams.some((row) => row.id === npc.id && row.team === "b"),
      5_000,
      "the host roster frame names the NPC seat",
    );
    assert.ok(frame.teams.some((row) => row.id === npc.id && row.team === "b"));
  } finally {
    bot?.close();
    tap.close();
    await arena.close();
  }
});

test("the_npc_seat_owns_the_host_claims_table", { timeout: 30_000 }, async () => {
  const loaded = loadArena();
  const npc = loaded.agents.find((agent) => agent.role !== "player");
  assert.ok(npc, "the arena has an NPC agent");
  const arena = await startLiveArena();
  let bot: Awaited<ReturnType<typeof connectBot>> | undefined;
  try {
    bot = await connectBot({
      url: arena.url,
      token: arena.token,
      name: "npc-claims",
      openSocket: openNodeSocket,
      seat: npc.id,
      team: "a",
      role: "bot",
    });
    await until(() => bot!.world.self(), 5_000, "npc seat");
    const key = "goal:494-npc";
    bot.claims.acquire(key, 10_000);
    const row = await until(() => bot!.world.claims().get(key), 5_000, "the host claim row");
    assert.equal(row.owner, npc.id, "the host claim table keys the NPC seat, not a player pad");
    assert.equal(row.owner, bot.world.self()?.id);
  } finally {
    bot?.close();
    await arena.close();
  }
});
