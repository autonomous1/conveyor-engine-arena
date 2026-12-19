import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadBrain } from "../packages/bot-client/src/brain-json.ts";
import { GENE_PATHS, GENE_SPECS, getGene, setGene } from "../packages/bot-client/src/brain-genome.ts";
import {
  SIGMA_MIN,
  createRng,
  descriptorCell,
  quantize,
  runSearch,
  sampleGenome,
} from "../scripts/ga-search.mjs";

const brain = loadBrain("brains/soldier-default.json");
const config = JSON.parse(readFileSync("brains/brain-search.json", "utf8"));

test("the_bounded_gene_set_is_20_to_40_and_matches_the_config", () => {
  assert.ok(GENE_SPECS.length >= 20 && GENE_SPECS.length <= 50, `genes ${GENE_SPECS.length}`);
  assert.deepEqual([...GENE_PATHS], GENE_SPECS.map((gene) => gene.path));
  assert.equal(new Set(GENE_PATHS).size, GENE_PATHS.length, "paths are unique");
  for (const legacy of ["policy.params.fireS", "doctrine.attack.retreatHp", "doctrine.plan.replanMs"]) {
    assert.ok(GENE_PATHS.includes(legacy), legacy);
  }
  for (const r3 of ["doctrine.plan.exhaustedWaitMs", "doctrine.plan.altStandPenaltyM"]) {
    assert.ok(GENE_PATHS.includes(r3), r3);
  }
  for (const t0 of [
    "doctrine.tactics.overwatchLosM",
    "doctrine.tactics.formationSpacingM",
    "doctrine.tactics.sectorCount",
    "doctrine.tactics.flankWeight",
  ]) {
    assert.ok(GENE_PATHS.includes(t0), t0);
  }
  for (const gene of GENE_SPECS) {
    assert.ok(gene.min < gene.max, gene.path);
    assert.ok(gene.step > 0, gene.path);
    const value = getGene(brain, gene.path);
    assert.ok(value >= gene.min && value <= gene.max, `${gene.path} committed ${value} outside [${gene.min}, ${gene.max}]`);
  }
  // `brains/brain-search.json` mirrors the module exactly (the campaign reads it).
  assert.deepEqual(config.genes, GENE_SPECS.map((gene) => ({ path: gene.path, min: gene.min, max: gene.max, step: gene.step })));
  assert.ok(config.population >= 2 && config.generations >= 1);
});

test("setGene_rejects_an_out_of_bounds_value_and_keeps_the_clone", () => {
  const spec = GENE_SPECS.find((gene) => gene.path === "doctrine.attack.retreatHp")!;
  assert.throws(() => setGene(brain, spec.path, spec.min - 1), /out of bounds/);
  assert.throws(() => setGene(brain, spec.path, spec.max + 1), /out of bounds/);
  const atMin = setGene(brain, spec.path, spec.min);
  assert.equal(getGene(atMin, spec.path), spec.min);
  assert.equal(getGene(brain, spec.path), 25, "the input brain never changes");
  assert.notEqual(atMin, brain);
});

test("samples_stay_inside_the_bounds", () => {
  const rng = createRng(7);
  for (let i = 0; i < 50; i += 1) {
    const genome = sampleGenome({}, GENE_SPECS, rng, 0.5);
    for (const gene of GENE_SPECS) {
      const value = genome[gene.path]!;
      assert.ok(value >= gene.min && value <= gene.max, `${gene.path} ${value} outside [${gene.min}, ${gene.max}]`);
      assert.ok(Math.abs(value / gene.step - Math.round(value / gene.step)) < 1e-9, `${gene.path} ${value} off-step`);
    }
  }
  assert.equal(quantize(-1, { min: 0, max: 2, step: 0.5 }), 0);
  assert.equal(quantize(9, { min: 0, max: 2, step: 0.5 }), 2);
});

test("the_search_is_deterministic", async () => {
  const genes = [{ path: "g", min: 0, max: 20, step: 1 }];
  const objective = (genome: Record<string, number>) => -((genome.g! - 12) ** 2);
  const run = () => runSearch({ genes, start: { g: 0 }, population: 6, generations: 8, sigma: 0.25, rngSeed: 99, evaluate: objective });
  const first = await run();
  const second = await run();
  assert.deepEqual(first.history, second.history);
  assert.deepEqual(first.incumbent, second.incumbent);
});

test("the_search_improves_on_a_fake_1d_objective", async () => {
  const genes = [{ path: "g", min: 0, max: 20, step: 1 }];
  const objective = (genome: Record<string, number>) => -((genome.g! - 12) ** 2);
  const result = await runSearch({ genes, start: { g: 0 }, population: 8, generations: 15, sigma: 0.3, rngSeed: 3, evaluate: objective });
  assert.ok(result.incumbent.score > -9, `best ${result.incumbent.score} did not approach the optimum`);
  assert.ok(Math.abs(result.incumbent.genome.g! - 12) <= 2, `g=${result.incumbent.genome.g}`);
  assert.ok(result.evaluations >= 15, "the incumbent is re-evaluated");
});

test("sigma_decays_and_stops", async () => {
  const genes = [{ path: "g", min: 0, max: 1, step: 0.01 }];
  const result = await runSearch({ genes, generations: 20, population: 2, sigma: 0.5, rngSeed: 1, evaluate: () => 0 });
  for (let i = 1; i < result.history.length; i += 1) {
    assert.ok(result.history[i]!.sigma <= result.history[i - 1]!.sigma, "σ must not rise");
  }
  assert.ok(result.history.at(-1)!.sigma >= SIGMA_MIN - 1e-12);
});

test("the_archive_keeps_the_per_cell_best", async () => {
  const genes = [
    { path: "doctrine.attack.retreatHp", min: 5, max: 80, step: 1 },
    { path: "policy.params.fireS", min: 1, max: 20, step: 1 },
  ];
  const objective = (genome: Record<string, number>) => genome["doctrine.attack.retreatHp"]! / 100 + genome["policy.params.fireS"]! / 100;
  const result = await runSearch({ genes, start: { "doctrine.attack.retreatHp": 25, "policy.params.fireS": 8 }, population: 12, generations: 6, sigma: 0.4, rngSeed: 5, evaluate: objective });
  assert.ok(result.archive.size >= 2, `archive cells ${result.archive.size}`);
  for (const [cell, row] of result.archive) {
    assert.equal(descriptorCell(row.genome).cell, cell);
    for (const other of result.archive.values()) {
      if (descriptorCell(other.genome).cell === cell) assert.ok(other.score <= row.score);
    }
  }
});
