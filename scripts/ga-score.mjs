#!/usr/bin/env node
/**
 * G1 scoring: the pure math behind the GA campaign — the fitness vector, the
 * robust score, the paired deltas, the seeded bootstrap CI, successive halving
 * and the ranking table. No host, no clock, no files.
 *
 * The harness (`scripts/brain-ga.mjs`) owns the matches; this module owns the
 * arithmetic so a campaign can be ranked (and tested) from rows alone.
 */
// ARCHITECTURE: The campaign's scoring layer: turn match-v2 rows into a ranking
//   with a paired difference and a bootstrap interval, and a halving schedule.
// Wiring: scripts/brain-ga.mjs calls `rankCampaign`/`rankingTable` after a
//   sweep; test/ga-score.test.ts drives the same functions with fake rows.
// Order: rows first (one per candidate × seed), then the baseline pairing, then
//   the robust score; the bootstrap seed is fixed so a re-run is identical.
// Invariants: an invalid row never enters a score (test: invalid_rows_are_excluded);
//   a paired delta uses the same seed on both sides (test: paired_delta_uses_the_same_seed);
//   the bootstrap is deterministic for a given seed (test: the_bootstrap_is_deterministic).

/** The campaign's fitness weights; logged with every campaign and never tuned mid-run. */
export const CAMPAIGN_WEIGHTS = Object.freeze({
  win: 10,
  kd: 1,
  kpm: 0.5,
  hp: 2,
  stuck: 0.2,
  noPlan: 0.5,
  doorFails: 1,
});

/** The default robust-score penalty on the between-seed sd (research §3.3). */
export const ROBUST_LAMBDA = 0.5;

/** Successive halving: seeds per round and survivors kept (research §3.4). */
export const HALVING_SCHEDULE = Object.freeze([
  { seeds: 2, keep: 16 },
  { seeds: 8, keep: 8 },
  { seeds: 16, keep: 3 },
  { seeds: 32, keep: 1 },
]);

const finite = (value) => typeof value === "number" && Number.isFinite(value);

export function mean(values) {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** Sample sd; 0 for fewer than two values (a single seed has no spread). */
export function sd(values) {
  if (values.length < 2) return 0;
  const m = mean(values);
  return Math.sqrt(values.reduce((sum, value) => sum + (value - m) ** 2, 0) / (values.length - 1));
}

/**
 * The G1 fitness vector (research §3.3):
 * `w1·win + w2·(kills − deaths) + w3·kills/min + w4·hpEnd/100 − penalties`.
 * @post An invalid row or a non-finite field yields `null`, not a number.
 */
export function rowFitness(row, weights = CAMPAIGN_WEIGHTS) {
  if (row.invalid !== null && row.invalid !== undefined) return null;
  for (const key of ["kills", "deaths", "killsPerMin", "hpEnd", "stuck", "noPlan", "doorFails"]) {
    if (!finite(row[key])) return null;
  }
  return weights.win * (row.win === true ? 1 : 0)
    + weights.kd * (row.kills - row.deaths)
    + weights.kpm * row.killsPerMin
    + weights.hp * (row.hpEnd / 100)
    - weights.stuck * row.stuck
    - weights.noPlan * row.noPlan
    - weights.doorFails * row.doorFails;
}

/** `mean − λ·sd` over the per-seed fitnesses; `null` for an empty sample. */
export function robustScore(values, lambda = ROBUST_LAMBDA) {
  if (values.length === 0) return null;
  return mean(values) - lambda * sd(values);
}

/** The candidate key a row carries: `baseline` or `gene=value` (the row's genome). */
export function candidateKey(row) {
  const entries = Object.entries(row.genome ?? {});
  if (entries.length === 0) return "baseline";
  return entries.map(([gene, value]) => `${gene}=${value}`).join(",");
}

/**
 * The per-seed paired deltas: candidate fitness − incumbent fitness on the same
 * seed. A seed where either side is invalid contributes no delta.
 * @invariant A paired delta uses the same seed on both sides
 *            (test: paired_delta_uses_the_same_seed).
 */
export function pairedDeltas(candidateRows, incumbentRows, weights = CAMPAIGN_WEIGHTS) {
  const incumbent = new Map();
  for (const row of incumbentRows) {
    const value = rowFitness(row, weights);
    if (value !== null) incumbent.set(row.seed, value);
  }
  const out = [];
  for (const row of candidateRows) {
    const value = rowFitness(row, weights);
    if (value === null || !incumbent.has(row.seed)) continue;
    out.push({ seed: row.seed, delta: value - incumbent.get(row.seed) });
  }
  return out;
}

/** A deterministic 32-bit PRNG (splitMix32); the bootstrap never uses Math.random. */
function splitMix32(seed) {
  let state = seed | 0;
  return () => {
    state = (state + 0x9e3779b9) | 0;
    let t = state ^ (state >>> 16);
    t = Math.imul(t, 0x21f0aaad);
    t = t ^ (t >>> 15);
    t = Math.imul(t, 0x735a2d97);
    return ((t = t ^ (t >>> 15)) >>> 0) / 4294967296;
  };
}

function quantile(sorted, p) {
  if (sorted.length === 0) return null;
  const at = (sorted.length - 1) * p;
  const lo = Math.floor(at);
  const hi = Math.ceil(at);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (at - lo);
}

/**
 * Percentile bootstrap CI of the mean of `values` (the paired deltas).
 * @post `n` is the sample size; an empty sample yields `null` bounds; a
 *       zero-variance sample yields `[mean, mean]`.
 * @invariant The bootstrap is deterministic for a given seed
 *            (test: the_bootstrap_is_deterministic).
 */
export function bootstrapCi(values, { level = 0.95, resamples = 2_000, seed = 20_260_917 } = {}) {
  if (values.length === 0) return { mean: null, lo: null, hi: null, n: 0 };
  const m = mean(values);
  if (values.length === 1) return { mean: m, lo: values[0], hi: values[0], n: 1 };
  const rng = splitMix32(seed);
  const means = [];
  for (let i = 0; i < resamples; i += 1) {
    let total = 0;
    for (let j = 0; j < values.length; j += 1) total += values[Math.floor(rng() * values.length)];
    means.push(total / values.length);
  }
  means.sort((a, b) => a - b);
  return { mean: m, lo: quantile(means, (1 - level) / 2), hi: quantile(means, 1 - (1 - level) / 2), n: values.length };
}

/**
 * The promotion rule: a candidate is promoted only when its paired-delta CI is
 * strictly above the equivalence band's lower edge (default 0).
 * @post `null` CI never promotes; a CI within `[-band, band]` is `equivalent`.
 */
export function promote(ci, band = 0) {
  if (ci === null || ci.lo === null) return { promote: false, equivalent: false, why: "no-ci" };
  if (ci.lo > band) return { promote: true, equivalent: false, why: "ci-excludes-zero" };
  if (ci.hi !== null && ci.hi < -band) return { promote: false, equivalent: false, why: "ci-below" };
  return { promote: false, equivalent: true, why: "within-equivalence" };
}

/** Rank every candidate in `rows` against the baseline, with the paired CI. */
export function rankCampaign(rows, { weights = CAMPAIGN_WEIGHTS, lambda = ROBUST_LAMBDA, bootstrap = {} } = {}) {
  const byCandidate = new Map();
  for (const row of rows) {
    const key = candidateKey(row);
    const list = byCandidate.get(key) ?? [];
    list.push(row);
    byCandidate.set(key, list);
  }
  const baselineRows = byCandidate.get("baseline") ?? [];
  const ranked = [];
  for (const [candidate, list] of byCandidate) {
    const valid = list.filter((row) => rowFitness(row, weights) !== null);
    const fitnesses = valid.map((row) => rowFitness(row, weights));
    const deltas = candidate === "baseline" ? [] : pairedDeltas(list, baselineRows, weights).map((row) => row.delta);
    const ci = candidate === "baseline"
      ? { mean: 0, lo: 0, hi: 0, n: 0 }
      : bootstrapCi(deltas, bootstrap);
    const rule = candidate === "baseline" ? { promote: false, equivalent: false, why: "baseline" } : promote(ci);
    ranked.push({
      candidate,
      matches: list.length,
      valid: valid.length,
      seeds: valid.map((row) => row.seed).sort((a, b) => a - b),
      mean: mean(fitnesses),
      sd: sd(fitnesses),
      robust: robustScore(fitnesses, lambda),
      delta: ci.mean,
      ci,
      ...rule,
    });
  }
  // Robust score first; ties fall back to the candidate key (deterministic).
  ranked.sort((a, b) => (b.robust ?? -Infinity) - (a.robust ?? -Infinity) || a.candidate.localeCompare(b.candidate));
  return ranked;
}

function pad(text, width) {
  const value = String(text);
  return value.length >= width ? value : value + " ".repeat(width - value.length);
}

function fixed(value, digits = 2) {
  return value === null || value === undefined ? "-" : value.toFixed(digits);
}

/** The text ranking table (one row per candidate, the CI as `[lo, hi]`). */
export function rankingTable(ranked) {
  const lines = [
    "rank candidate                                      seeds valid mean      sd     robust   delta  ci95                promote",
  ];
  ranked.forEach((row, index) => {
    const ci = row.ci.lo === null ? "-" : `[${fixed(row.ci.lo)}, ${fixed(row.ci.hi)}]`;
    lines.push(`${pad(index + 1, 4)} ${pad(row.candidate, 46)} ${pad(row.seeds.length, 5)} ${pad(row.valid, 5)} ${pad(fixed(row.mean), 8)} ${pad(fixed(row.sd), 6)} ${pad(fixed(row.robust), 8)} ${pad(fixed(row.delta), 6)} ${pad(ci, 19)} ${row.promote ? "yes" : row.equivalent ? "equiv" : "no"}`);
  });
  return lines.join("\n");
}

/**
 * The successive-halving rounds: the schedule's first round keeps every
 * candidate on its first seeds; later rounds add seeds to the survivors.
 * @post The survivors are the top `keep` by robust score; a tie keeps the
 *       lexicographically first candidate deterministically.
 */
export function successiveHalving(ranked, schedule = HALVING_SCHEDULE) {
  const rounds = [];
  let pool = [...ranked].filter((row) => row.valid > 0);
  for (const step of schedule) {
    if (pool.length === 0) break;
    const keep = Math.min(step.keep, pool.length);
    const survivors = pool.slice(0, keep).map((row) => row.candidate);
    rounds.push({ seeds: step.seeds, pool: pool.length, keep: survivors });
    pool = pool.slice(0, keep);
  }
  return rounds;
}
