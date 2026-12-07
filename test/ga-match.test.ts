import assert from "node:assert/strict";
import test from "node:test";
import { splitMix } from "../src/server/game.ts";
import { createArenaHost } from "../src/server/arena-host.ts";
import { loadArena } from "../src/server/world-loader.ts";
import { createPawnKit } from "../src/shared/pickups.ts";
import { buildMatchRow } from "../scripts/brain-ga.mjs";

/** The first N draws of a splitMix stream (the host's wander rng). */
function draws(seed: number, n = 8): number[] {
  const rng = splitMix(seed);
  return Array.from({ length: n }, () => rng());
}

test("the_same_seed_gives_the_same_host_rng", () => {
  assert.deepEqual(draws(1), draws(1));
  assert.deepEqual(draws(20_260_917), draws(20_260_917));
});

test("a_different_seed_gives_a_different_host_rng", () => {
  assert.notDeepEqual(draws(1), draws(2));
  assert.notDeepEqual(draws(20_260_917), draws(20_260_918));
});

test("createArenaHost_carries_the_seed", () => {
  const loaded = loadArena();
  const first = createArenaHost(loaded, { seed: 7 });
  const second = createArenaHost(loadArena(), { seed: 7 });
  const other = createArenaHost(loadArena(), { seed: 8 });
  try {
    assert.equal(first.seed, 7);
    assert.equal(second.seed, 7);
    assert.equal(other.seed, 8);
    // The default host keeps the live constant.
    const live = createArenaHost(loadArena());
    try {
      assert.equal(live.seed, 20_260_917);
    } finally {
      live.stop();
    }
  } finally {
    first.stop();
    second.stop();
    other.stop();
  }
});

test("the_host_ammo_grant_is_deterministic", () => {
  // The GA's prologue path: the host's kit grants the same ammo to a fresh pawn.
  for (const amount of [30, 30, 0]) {
    const kit = createPawnKit();
    assert.equal(kit.ammoOf(4), 0);
    if (amount > 0) assert.equal(kit.addAmmo(4, amount), 30);
    assert.equal(kit.ammoOf(4), amount > 0 ? 30 : 0);
  }
});

test("the_row_carries_the_real_seed", () => {
  const row = buildMatchRow({
    brain: "soldier-default",
    resolvedHash: "abc",
    genome: {},
    seed: 20_260_918,
    durationS: 30,
    mode: "screen",
    opponents: "npc-hunt",
    matchId: "m-1",
    self: 1,
    result: { kills: 1, deaths: 0, shots: 2, reloads: 0, heals: 0, hp: 100, wallMs: 50_000, why: "-" },
    telemetry: { fires: 2, hits: 2, misses: 0, wounds: 2, deaths: 1, damage: [], kills: [], health: [] },
    counters: { stuck: 0, noPlan: 0, doorFails: 0, planMs: [10], shots: 2 },
    huntStart: 1_000,
  });
  assert.equal(row.seed, 20_260_918, "the row names the host seed the match ran on");
});
