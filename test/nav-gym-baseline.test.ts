// Task 328 R0 / 335 R1 — characterization of the navigation behaviour the
// R1–R4 refactor must preserve. The goldens are the `fingerprint()` of the
// in-process navigation gym (`packages/bot-client/tests/nav-gym.ts`) at seed
// 20260917: the 2-bot door is the R0 positive control (both bots reach the
// outside rally point, 0 collisions, 0.909 bot/s, one committed crossing
// replan) and the 8-bot door is the R1 seam product row (1/8, one crossing,
// `typed=busy:10`, at most one retry per step, no committed replan). The R1
// observables are asserted from `runScenario` because `fingerprint()` strips
// them. The full R0 baseline (including the proto-tree run and the other
// scenarios) is `plan/dsh-tasks/logs/328-baseline.json`.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_SEED,
  fingerprint,
  runScenario,
  type BotRow,
  type ScenarioResult,
} from "../packages/bot-client/tests/nav-gym.ts";

const SEED = DEFAULT_SEED;

type Summary = Record<string, unknown>;

/** The scenario-level golden (the deterministic part of the baseline row). */
const DOOR_2: Summary = {
  scenario: "door",
  bots: 2,
  seed: SEED,
  tree: "src",
  brainId: "soldier-default",
  timeoutS: 15,
  simSeconds: 6.8,
  goalsMet: 2,
  failed: {},
  timeToGoalS: { mean: 6.175, max: 6.8 },
  pathOverDirect: { mean: 1.122, max: 1.186 },
  pathM: 39.259,
  retries: 0,
  retriesPer100m: 0,
  replans: 5,
  stuck: 0,
  wallContacts: 0,
  botBotContacts: 0,
  wallContactsPerMin: 0,
  botBotContactsPerMin: 0,
  stateResets: 1,
  crossingStateResets: 1,
  committedReplans: 1,
  crossings: 2,
  backAndForth: 0,
  placeReversals: 0,
  doorThroughputBotPerS: 0.909,
  firstCrossS: 3.9,
  lastCrossS: 6.1,
};

const DOOR_2_BOTS: Array<[number, number, number, number, number]> = [
  // id, code, pathM, wall contacts, bot-bot contacts
  [18, 0, 22.548, 0, 0],
  [19, 0, 16.711, 0, 0],
];

/** The R1 seam product row: eight bots, one team, the main hall door. */
const DOOR_8: Summary = {
  scenario: "door",
  bots: 8,
  seed: SEED,
  tree: "src",
  brainId: "soldier-default",
  timeoutS: 25,
  simSeconds: 25,
  goalsMet: 1,
  failed: { "2": 4, "3": 3 },
  timeToGoalS: { mean: 6.8, max: 6.8 },
  pathOverDirect: { mean: 2.016, max: 3.576 },
  pathM: 56.891,
  retries: 10,
  retriesPer100m: 17.577,
  replans: 8,
  stuck: 0,
  wallContacts: 1,
  botBotContacts: 6,
  wallContactsPerMin: 2.4,
  botBotContactsPerMin: 14.4,
  stateResets: 1,
  crossingStateResets: 0,
  committedReplans: 0,
  crossings: 1,
  backAndForth: 0,
  placeReversals: 0,
  doorThroughputBotPerS: null,
  firstCrossS: 4.6,
  lastCrossS: 4.6,
};

const DOOR_8_BOTS: Array<[number, number, number, number, number]> = [
  // id, code, pathM, wall contacts, bot-bot contacts
  [18, 0, 23.83, 0, 0],
  [19, 2, 0, 0, 0],
  [20, 3, 6.602, 0, 0],
  [21, 2, 0, 0, 0],
  [22, 3, 8.676, 1, 3],
  [23, 2, 0.408, 0, 3],
  [24, 3, 17.375, 0, 0],
  [25, 2, 0, 0, 0],
];

function botTuples(rows: readonly BotRow[]): Array<[number, number, number, number, number]> {
  return rows.map((row) => [row.id, row.code, row.pathM, row.wallContacts, row.botBotContacts]);
}

async function scenario(bots: number, timeoutS: number): Promise<{
  result: ScenarioResult;
  summary: Summary;
  rows: readonly BotRow[];
}> {
  const result = await runScenario({ name: "door", bots, timeoutS }, { seed: SEED });
  const fp = fingerprint(result);
  const rows = fp.botsDetail as readonly BotRow[];
  const { botsDetail: _botsDetail, ...summary } = fp;
  return { result, summary, rows };
}

test("nav gym 328: the 2-bot door positive control matches the R0 golden", { timeout: 180_000 }, async () => {
  const { summary, rows } = await scenario(2, 15);
  assert.deepEqual(summary, DOOR_2);
  assert.deepEqual(botTuples(rows), DOOR_2_BOTS);
  assert.equal(summary.goalsMet, 2);
  assert.equal(summary.doorThroughputBotPerS, 0.909);
  // The door replan inside the crossing step is exactly the research §2.5 seam.
  assert.equal(summary.committedReplans, 1);
  assert.equal(summary.stateResets, 1);
});

test("nav gym 335: the 8-bot door matches the R1 seam product row", { timeout: 360_000 }, async () => {
  const { result, summary, rows } = await scenario(8, 25);
  assert.deepEqual(summary, DOOR_8);
  assert.deepEqual(botTuples(rows), DOOR_8_BOTS);
  assert.equal(summary.goalsMet, 1);
  assert.equal(summary.crossings, 1);
  assert.equal(result.doorGoal, "rally");
  // R1 observables live only on the raw result: fingerprint() strips them.
  assert.deepEqual(result.typedFailures, { busy: 10 });
  assert.equal(result.navRetries, 6);
  assert.ok(result.maxRetriesPerStep <= 1, `the brain retries a failed step at most once, saw ${result.maxRetriesPerStep}`);
  assert.equal(result.alternateTargets, 0);
});
