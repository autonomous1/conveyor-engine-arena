import assert from "node:assert/strict";
import test from "node:test";
import {
  HALVING_SCHEDULE,
  bootstrapCi,
  candidateKey,
  mean,
  pairedDeltas,
  promote,
  rankCampaign,
  rankingTable,
  robustScore,
  rowFitness,
  sd,
  successiveHalving,
} from "../scripts/ga-score.mjs";

type Row = Record<string, unknown>;

function row(over: Row = {}): Row {
  return {
    v: 2,
    brain: "x",
    genome: {},
    seed: 1,
    kills: 2,
    deaths: 0,
    killsPerMin: 3,
    hpEnd: 50,
    win: true,
    stuck: 0,
    noPlan: 0,
    doorFails: 0,
    invalid: null,
    ...over,
  };
}

test("row_fitness_is_the_weighted_vector", () => {
  // 10·win + 1·(2−0) + 0.5·3 + 2·(50/100) = 14.5
  assert.equal(rowFitness(row()), 14.5);
  assert.equal(rowFitness(row({ win: false })), 4.5);
  assert.equal(rowFitness(row({ stuck: 2, noPlan: 1, doorFails: 1 })), 14.5 - 0.4 - 0.5 - 1);
  assert.equal(rowFitness(row({ killsPerMin: Number.NaN })), null, "a non-finite field is not a score");
});

test("invalid_rows_are_excluded", () => {
  assert.equal(rowFitness(row({ invalid: "no-ammo:no-crate" })), null);
  const ranked = rankCampaign([
    row({ seed: 1, genome: {} }),
    row({ seed: 2, genome: {} }),
    row({ seed: 1, genome: { g: 1 }, invalid: "no-self" }),
    row({ seed: 2, genome: { g: 1 }, kills: 3 }),
  ]);
  const candidate = ranked.find((entry) => entry.candidate === "g=1");
  assert.ok(candidate);
  assert.equal(candidate.matches, 2);
  assert.equal(candidate.valid, 1, "the invalid run is counted but not scored");
  assert.deepEqual(candidate.seeds, [2]);
});

test("paired_delta_uses_the_same_seed", () => {
  const incumbent = [row({ seed: 1 }), row({ seed: 2 })];
  const candidate = [row({ seed: 1, kills: 4 }), row({ seed: 2, kills: 1 })];
  const deltas = pairedDeltas(candidate, incumbent).map((entry) => entry.delta);
  assert.deepEqual(deltas, [2, -1], "seed 1 is +2 kills, seed 2 is −1; the hp/win parts cancel");
  // A seed only the candidate ran contributes no delta.
  assert.deepEqual(pairedDeltas([row({ seed: 3 })], incumbent), []);
});

test("robust_score_and_sd", () => {
  assert.equal(mean([2, 4]), 3);
  assert.equal(sd([10, 10]), 0);
  assert.ok(Math.abs(sd([10, 14]) - 2.8284271247461903) < 1e-12);
  assert.equal(robustScore([10, 10]), 10);
  assert.ok(Math.abs(robustScore([10, 14]) - (12 - 0.5 * Math.sqrt(8))) < 1e-12);
  assert.equal(robustScore([]), null);
});

test("the_bootstrap_is_deterministic_and_bounds_the_mean", () => {
  const sample = [2, 3, 4, 5, 6];
  const a = bootstrapCi(sample);
  const b = bootstrapCi(sample);
  assert.deepEqual(a, b, "the same seed resamples identically");
  assert.ok(a.lo! < a.mean! && a.mean! < a.hi!, "the CI brackets the mean");
  assert.ok(a.lo! >= 0 && a.hi! <= 8, "the bounds stay inside the sample range");
  assert.equal(a.n, 5);
  // Zero variance: every resample is the same mean.
  assert.deepEqual(bootstrapCi([0, 0, 0]), { mean: 0, lo: 0, hi: 0, n: 3 });
  assert.deepEqual(bootstrapCi([]), { mean: null, lo: null, hi: null, n: 0 });
});

test("promotion_follows_the_ci_rule", () => {
  assert.equal(promote({ mean: 2, lo: 0.5, hi: 3.5, n: 4 }).promote, true);
  assert.equal(promote({ mean: 0.2, lo: -1, hi: 1.4, n: 4 }).promote, false);
  assert.equal(promote({ mean: 0.2, lo: -1, hi: 1.4, n: 4 }).equivalent, true);
  assert.equal(promote({ mean: -2, lo: -3.5, hi: -0.5, n: 4 }).promote, false);
  assert.equal(promote({ mean: null, lo: null, hi: null, n: 0 }).promote, false);
});

test("the_ranking_orders_by_robust_score_and_flags_promotion", () => {
  const rows: Row[] = [
    row({ seed: 1, genome: {} }),
    row({ seed: 2, genome: {} }),
    // A strong candidate: +2 kills on both seeds -> a CI above 0.
    row({ seed: 1, genome: { g: 1 }, kills: 4 }),
    row({ seed: 2, genome: { g: 1 }, kills: 4 }),
    // A weak one: fewer kills.
    row({ seed: 1, genome: { g: 2 }, kills: 1 }),
    row({ seed: 2, genome: { g: 2 }, kills: 1 }),
  ];
  const ranked = rankCampaign(rows);
  assert.deepEqual(ranked.map((entry) => entry.candidate), ["g=1", "baseline", "g=2"]);
  const strong = ranked[0]!;
  assert.equal(strong.delta, 2);
  assert.equal(strong.promote, true, "a CI above zero promotes");
  const weak = ranked[2]!;
  assert.equal(weak.promote, false);
  assert.equal(weak.ci.lo! < 0, true);
  const table = rankingTable(ranked);
  assert.match(table.split("\n")[0]!, /rank candidate/);
  assert.equal(table.split("\n").length, 4, "a header + three candidates");
});

test("successive_halving_keeps_the_top_and_is_tie_stable", () => {
  const ranked = Array.from({ length: 32 }, (_, index) => ({
    candidate: `c${String(index).padStart(2, "0")}`,
    valid: 2,
    robust: index === 0 ? 5 : index === 1 ? 5 : 4 - index * 0.01,
  }));
  const rounds = successiveHalving(ranked);
  assert.deepEqual(rounds.map((round) => round.keep.length), [16, 8, 3, 1]);
  assert.equal(rounds[0]!.keep[0], "c00", "a tie keeps the first candidate");
  assert.equal(HALVING_SCHEDULE[0]!.seeds, 2);
});

test("a_32_candidate_campaign_produces_the_table", () => {
  // The deterministic 32-genome × 2-seed screen (the fake campaign the harness
  // ranks); every candidate has a paired CI against the baseline.
  const seeds = [20_260_917, 20_260_918];
  const rows: Row[] = [];
  for (const seed of seeds) rows.push(row({ seed, genome: {}, kills: 1, killsPerMin: 1 }));
  for (let c = 0; c < 32; c += 1) {
    const kills = 1 + (c % 5);
    for (const seed of seeds) {
      rows.push(row({
        seed,
        genome: { "policy.params.fireS": c },
        kills,
        killsPerMin: kills,
        win: kills >= 4,
        stuck: c % 3,
      }));
    }
  }
  const ranked = rankCampaign(rows);
  assert.equal(ranked.length, 33, "32 candidates + the baseline");
  const top = ranked[0]!;
  assert.equal(top.robust, Math.max(...ranked.map((entry) => entry.robust!)), "the table is sorted by the robust score");
  assert.equal(top.valid, 2);
  assert.ok(top.ci.n === 2);
  assert.equal(typeof top.delta, "number");
  const table = rankingTable(ranked);
  assert.equal(table.split("\n").length, 34);
  assert.ok(table.split("\n").every((line) => !line.includes("undefined")));
});
