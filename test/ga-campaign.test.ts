import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { armGenome } from "../scripts/brain-ga.mjs";

const config = JSON.parse(readFileSync("brains/brain-search.json", "utf8"));

test("the_campaign_config_has_the_eight_seeds_and_three_arms", () => {
  assert.equal(config.campaignSeeds.length, 8);
  assert.equal(new Set(config.campaignSeeds).size, 8, "the seeds are unique");
  for (const seed of config.campaignSeeds) assert.ok(Number.isInteger(seed) && seed > 0, `seed ${seed}`);
  assert.deepEqual(config.arms, ["incumbent", "champion", "retreat-threats-99"]);
  assert.ok(config.genes.length >= 20 && config.genes.length <= 40);
});

test("the_arm_helper_maps_the_three_arms", () => {
  const start = { "doctrine.attack.retreatHp": 25, "policy.params.fireS": 8 };
  const champion = { "doctrine.attack.retreatHp": 40, "policy.params.fireS": 13 };
  assert.deepEqual(armGenome("incumbent", start, champion), start);
  assert.deepEqual(armGenome("champion", start, champion), champion);
  assert.notEqual(armGenome("incumbent", start, champion), start, "a copy, not the shared start");
  const regime = armGenome("retreat-threats-99", start, champion);
  assert.equal(regime["doctrine.attack.retreatThreats"], 99);
  assert.equal(regime["doctrine.attack.fireMaxM"], 40);
  assert.equal(regime["doctrine.attack.retreatHp"], 25, "the regime keeps the incumbent's other genes");
  assert.throws(() => armGenome("nope", start, champion), /unknown arm/);
});
