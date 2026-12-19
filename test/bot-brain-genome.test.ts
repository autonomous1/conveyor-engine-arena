import assert from "node:assert/strict";
import test from "node:test";
import { loadBrain } from "../packages/bot-client/src/brain-json.ts";
import { GENE_PATHS, getGene, setGene } from "../packages/bot-client/src/brain-genome.ts";

const brain = loadBrain("brains/soldier-default.json");
// G2 widened the whitelist to the bounded set; the five P3 paths stay members.
const PATHS = [
  "policy.params.fireS",
  "doctrine.attack.retreatHp",
  "doctrine.executors.defend.radiusM",
  "doctrine.plan.replanMs",
  "doctrine.plan.exhaustedWaitMs",
  "doctrine.plan.altStandPenaltyM",
  "doctrine.attack.fireMinM",
  "doctrine.tactics.overwatchLosM",
  "doctrine.tactics.formationSpacingM",
  "doctrine.tactics.sectorCount",
  "doctrine.tactics.flankWeight",
] as const;

test("genome_paths_are_numeric_and_immutable", () => {
  assert.ok(GENE_PATHS.length >= 20 && GENE_PATHS.length <= 50, `genes ${GENE_PATHS.length}`);
  for (const path of PATHS) assert.ok(GENE_PATHS.includes(path), path);
  for (const path of GENE_PATHS) assert.equal(typeof getGene(brain, path), "number", path);

  // setGene returns a new brain; the loaded brain is shared, so it never mutates.
  const changed = setGene(brain, "doctrine.attack.retreatHp", 35);
  assert.equal(getGene(changed, "doctrine.attack.retreatHp"), 35);
  assert.equal(getGene(brain, "doctrine.attack.retreatHp"), 25, "the input brain changed");
  assert.notEqual(changed, brain);
  // The rest of the brain rides along (a deep clone, not a shallow patch).
  assert.deepEqual(changed.policy, brain.policy);
  assert.equal(changed.id, brain.id);

  // An unknown gene, a non-whitelisted shape path and a non-numeric value are
  // refused, each naming its JSON path.
  assert.throws(() => getGene(brain, "doctrine.attack"), /doctrine\.attack: unknown gene/);
  assert.throws(() => setGene(brain, "policy.params.priorities", 1), /policy\.params\.priorities/);
  assert.throws(() => setGene(brain, "policy.facts.hpHigh", 1), /only numeric leaves/);
  assert.throws(() => setGene(brain, "doctrine.attack.retreatHp", "35" as never), /doctrine\.attack\.retreatHp: value must be a finite number/);
  assert.throws(() => setGene(brain, "doctrine.attack.retreatHp", Number.NaN), /doctrine\.attack\.retreatHp: value must be a finite number/);
});
