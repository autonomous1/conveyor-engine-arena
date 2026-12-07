#!/usr/bin/env node
/**
 * G2 search: the (μ+λ) evolution-strategy loop over the bounded gene set — the
 * population, the elitism, the σ decay, the incumbent re-evaluation, the
 * MAP-Elites archive. It delegates every match to the caller's `evaluate`.
 */
// ARCHITECTURE: A pure-ish search loop: sample a genome around a parent, score
//   it through the caller's evaluate, keep the μ best and decay σ.
// Wiring: scripts/brain-ga.mjs --campaign builds the gene list from
//   `brains/brain-search.json`, evaluates with `match`, and scores with
//   ga-score; test/ga-genome.test.ts drives the loop on a fake objective.
// Order: evaluate the incumbent before generation 1; each generation samples
//   from the current parents only; the archive is updated after scoring.
// Invariants: a sample is clamped and step-quantized inside the gene's bounds
//   (test: samples_stay_inside_the_bounds); the loop is deterministic for one
//   rng seed (test: the_search_is_deterministic); σ never rises and stops at a
//   floor (test: sigma_decays_and_stops).

/** σ floor (as a fraction of the gene range). */
export const SIGMA_MIN = 0.02;

/** Deterministic splitMix32 (the search never uses Math.random). */
export function createRng(seed) {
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

/** A standard normal draw (Box-Muller). */
function gauss(rng) {
  const u = Math.max(1e-9, rng());
  const v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** Round to the gene's step and clamp into its bounds. */
export function quantize(value, gene) {
  const stepped = Math.round(value / gene.step) * gene.step;
  const clamped = Math.min(gene.max, Math.max(gene.min, stepped));
  // Kill the float tail a step (0.1, 0.05) introduces.
  return Math.round(clamped / gene.step) * gene.step;
}

/**
 * Sample one genome around `parent`: each gene is `parent + N(0, σ·range)`,
 * clamped and step-quantized.
 * @invariant Samples stay inside the bounds (test: samples_stay_inside_the_bounds).
 */
export function sampleGenome(parent, genes, rng, sigma) {
  const genome = {};
  for (const gene of genes) {
    const base = parent[gene.path] ?? (gene.min + gene.max) / 2;
    const range = gene.max - gene.min;
    genome[gene.path] = quantize(base + gauss(rng) * sigma * range, gene);
  }
  return genome;
}

/**
 * The MAP-Elites descriptor cell: risk (retreatHp) × aggression (fireS), 3×3.
 * @post The cell is a stable `r<i>a<j>` key; a genome without the two genes falls
 *       in the middle cell.
 */
export function descriptorCell(genome) {
  const risk = genome["doctrine.attack.retreatHp"] ?? 25;
  const aggression = genome["policy.params.fireS"] ?? 8;
  const riskBucket = Math.min(2, Math.max(0, Math.floor((risk - 5) / 25)));
  const aggressionBucket = Math.min(2, Math.max(0, Math.floor(aggression / 7)));
  return { cell: `r${riskBucket}a${aggressionBucket}`, risk: riskBucket, aggression: aggressionBucket };
}

/**
 * Run the (μ+λ) ES.
 * @post The incumbent is the best-scoring genome of each generation (the start is
 *       evaluated first and re-evaluated each generation); σ decays by `decay` to
 *       {@link SIGMA_MIN}; the archive keeps the best score per descriptor cell.
 * @invariant The loop is deterministic for one rng seed (test: the_search_is_deterministic).
 */
export async function runSearch({
  genes,
  start = {},
  population = 4,
  generations = 10,
  sigma = 0.25,
  mu = 2,
  decay = 0.85,
  rngSeed = 20_260_917,
  evaluate,
  onGeneration,
}) {
  const rng = createRng(rngSeed);
  const archive = new Map();
  const history = [];
  let evaluations = 0;
  const scoreOf = async (genome) => {
    const score = await evaluate(genome);
    evaluations += 1;
    const cell = descriptorCell(genome).cell;
    const current = archive.get(cell);
    if (current === undefined || score > current.score) archive.set(cell, { genome: { ...genome }, score });
    return score;
  };

  // The incumbent (the budget's current best) is evaluated once before gen 1 and
  // re-evaluated each generation on the same paired seeds (the G1 protocol).
  let incumbent = { genome: { ...start }, score: await scoreOf(start) };
  let parents = [incumbent];
  let currentSigma = sigma;
  for (let generation = 1; generation <= generations; generation += 1) {
    // The re-evaluation is a drift check; with one seed it is byte-identical, so
    // it cannot displace a better parent.
    await scoreOf(incumbent.genome);
    const scored = [];
    for (let i = 0; i < population; i += 1) {
      const parent = parents[Math.floor(rng() * parents.length)];
      const genome = sampleGenome(parent.genome, genes, rng, currentSigma);
      scored.push({ genome, score: await scoreOf(genome) });
    }
    const pool = [...parents, ...scored].sort((a, b) => b.score - a.score || JSON.stringify(a.genome).localeCompare(JSON.stringify(b.genome)));
    parents = pool.slice(0, Math.max(1, mu));
    incumbent = parents[0];
    const mean = scored.reduce((sum, row) => sum + row.score, 0) / scored.length;
    history.push({ generation, best: incumbent.score, mean, sigma: currentSigma, evaluations });
    onGeneration?.(history[history.length - 1]);
    currentSigma = Math.max(SIGMA_MIN, currentSigma * decay);
  }
  return { incumbent, history, archive, evaluations };
}
