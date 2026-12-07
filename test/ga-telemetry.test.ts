import assert from "node:assert/strict";
import test from "node:test";
import { buildMatchRow, deriveBotCounters, percentile } from "../scripts/brain-ga.mjs";

test("deriveBotCounters_reads_the_brain_log", () => {
  const lines = [
    { t: 1_000, line: "plan done 120ms steps=2 expanded=3" },
    { t: 1_100, line: "stuck: avoid id=goTo:x at=0.00,0.00 retry=1" },
    { t: 1_200, line: "no plan: door-locked" },
    { t: 1_300, line: "DOORSTEP seat=1 rank=0 door=d phase=failed why=walk at=- place=- dt=1.00" },
    { t: 1_400, line: "plan done 480ms steps=4 expanded=9" },
    { t: 1_500, line: "attack: fire range=3.0 los=yes yaw=0.10" },
    { t: 1_600, line: "HUNT result id=3 outcome=dead shots=1 kills=1 code=0" },
    { t: 1_700, line: "HUNT end kills=1 shots=1 minutes=1 elapsed=18.4s" },
  ];
  const counters = deriveBotCounters(lines);
  assert.equal(counters.stuck, 1);
  assert.equal(counters.noPlan, 1);
  assert.equal(counters.doorFails, 1);
  assert.deepEqual(counters.planMs, [120, 480]);
  assert.equal(counters.shots, 1);
  assert.equal(counters.firstKillT, 1_600);
  assert.equal(counters.huntElapsedS, 18.4);
});

test("percentile_nearest_rank", () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([400, 100, 300, 200], 50), 200);
  assert.equal(percentile([400, 100, 300, 200], 95), 400);
  assert.equal(percentile([7], 95), 7);
});

test("the_row_carries_the_v2_fields", () => {
  const row = buildMatchRow({
    brain: "soldier-default",
    resolvedHash: "abc123",
    genome: { "policy.params.fireS": 8 },
    seed: 20_260_917,
    durationS: 20,
    mode: "screen",
    opponents: "npc-hunt",
    matchId: "m-1",
    self: 7,
    result: { kills: 2, deaths: 1, shots: 10, reloads: 1, heals: 0, hp: 50, wallMs: 28_000, why: "-" },
    telemetry: {
      fires: 12,
      hits: 6,
      misses: 6,
      wounds: 6,
      deaths: 3,
      damage: [
        { shooter: 7, target: 3, amount: 25 },
        { shooter: 9, target: 7, amount: 25 },
        { shooter: 7, target: 4, amount: 50 },
      ],
      kills: [{ target: 3, shooter: 7 }],
      health: [
        { entity: 7, hp: 100, dead: false },
        { entity: 7, hp: 75, dead: false },
        { entity: 7, hp: 50, dead: false },
      ],
    },
    counters: { stuck: 1, noPlan: 0, doorFails: 0, planMs: [100, 200], shots: 10, firstKillT: 12_000, huntElapsedS: 20 },
    huntStart: 10_000,
  });
  assert.equal(row.v, 2);
  assert.equal(row.brain, "soldier-default");
  assert.equal(row.resolvedHash, "abc123");
  assert.deepEqual(row.genome, { "policy.params.fireS": 8 });
  assert.equal(row.seed, 20_260_917);
  assert.equal(row.durationS, 20);
  assert.equal(row.mode, "screen");
  assert.equal(row.opponents, "npc-hunt");
  assert.equal(row.matchId, "m-1");
  assert.equal(row.kills, 2);
  assert.equal(row.deaths, 1);
  assert.equal(row.shots, 10);
  assert.equal(row.hits, 6);
  assert.equal(row.damageDealt, 75, "only the self's wounds");
  assert.equal(row.damageTaken, 25, "only the wounds on the self");
  assert.equal(row.hpStart, 100);
  assert.equal(row.hpMin, 50);
  assert.equal(row.hpEnd, 50);
  assert.equal(row.reloads, 1);
  assert.equal(row.heals, 0);
  assert.equal(row.firstKillS, 2);
  assert.equal(row.killsPerMin, 6);
  assert.equal(row.ammoUsed, 10);
  assert.equal(row.stuck, 1);
  assert.equal(row.noPlan, 0);
  assert.equal(row.doorFails, 0);
  assert.equal(row.planMsP50, 100);
  assert.equal(row.planMsP95, 200);
  assert.equal(row.win, false, "a death is not a win");
  assert.equal(row.invalid, null);
  assert.ok(Number.isInteger(row.wallMs));
  assert.equal(JSON.stringify(row).includes("\n"), false, "the NDJSON is one line");
});

test("an_invalid_run_is_written_with_its_reason", () => {
  const row = buildMatchRow({
    brain: "soldier-default",
    resolvedHash: "abc123",
    genome: {},
    seed: 20_260_917,
    durationS: 20,
    mode: "match",
    opponents: "npc-hunt",
    matchId: "m-2",
    self: 7,
    result: { kills: 0, deaths: 0, shots: 0, reloads: 0, heals: 0, hp: 100, wallMs: 3_000, why: "no-ammo:no-crate" },
    telemetry: { fires: 0, hits: 0, misses: 0, wounds: 0, deaths: 0, damage: [], kills: [], health: [] },
    counters: { stuck: 0, noPlan: 0, doorFails: 0, planMs: [], shots: 0 },
    huntStart: undefined,
  });
  assert.equal(row.invalid, "no-ammo:no-crate");
  assert.equal(row.win, false);
  assert.equal(row.kills, 0);
  assert.equal(row.planMsP50, null, "an empty plan sample is null, not 0");
  assert.equal(row.firstKillS, null);
});
