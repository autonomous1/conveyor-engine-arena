// Task 328 R0 / 335 R1 / 337 R1b — characterization of the navigation
// behaviour the R1–R4 refactor must preserve. The goldens are the `fingerprint()`
// of the in-process navigation gym (`packages/bot-client/tests/nav-gym.ts`) at
// seed 20260917: the 2-bot door is the R1 row after the 336 align fix (2/2,
// 6.475/7.35 s, 0 collisions, 0.741 bot/s, no committed crossing replan) with a
// separate 2-bot place-threshold row (`phase=done reason=goal`); the 8-bot door
// is the R1 seam product row (1/8, one crossing, `typed=busy:10`, at most one
// retry per step, no committed replan). The R1 observables are asserted from
// `runScenario` because `fingerprint()` strips them. The full R0 baseline
// (including the proto-tree run and the other scenarios) is
// `plan/dsh-tasks/logs/328-baseline.json`.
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
  simSeconds: 7.25,
  goalsMet: 2,
  failed: {},
  timeToGoalS: { mean: 6.4, max: 7.25 },
  pathOverDirect: { mean: 1.119, max: 1.211 },
  pathM: 39.559,
  retries: 0,
  retriesPer100m: 0,
  replans: 2,
  stuck: 0,
  wallContacts: 0,
  botBotContacts: 0,
  wallContactsPerMin: 0,
  botBotContactsPerMin: 0,
  stateResets: 0,
  crossingStateResets: 0,
  committedReplans: 0,
  crossings: 2,
  backAndForth: 0,
  placeReversals: 0,
  doorThroughputBotPerS: 0.714,
  firstCrossS: 3.3,
  lastCrossS: 6.1,
};

const DOOR_2_BOTS: Array<[number, number, number, number, number]> = [
  // id, code, pathM, wall contacts, bot-bot contacts
  [18, 0, 22.514, 0, 0],
  [19, 0, 17.045, 0, 0],
];

/** The 2-bot place-threshold row: the token releases on the brain's goal completion. */
const DOOR_2_PLACE: Summary = {
  scenario: "door",
  bots: 2,
  seed: SEED,
  tree: "src",
  brainId: "soldier-default",
  timeoutS: 15,
  simSeconds: 5.3,
  goalsMet: 2,
  failed: {},
  timeToGoalS: { mean: 4.3, max: 5.3 },
  pathOverDirect: { mean: 1.144, max: 1.256 },
  pathM: 28.782,
  retries: 0,
  retriesPer100m: 0,
  replans: 0,
  stuck: 0,
  wallContacts: 0,
  botBotContacts: 0,
  wallContactsPerMin: 0,
  botBotContactsPerMin: 0,
  stateResets: 0,
  crossingStateResets: 0,
  committedReplans: 0,
  crossings: 2,
  backAndForth: 0,
  placeReversals: 0,
  doorThroughputBotPerS: 1,
  firstCrossS: 3.3,
  lastCrossS: 5.3,
};

const DOOR_2_PLACE_BOTS: Array<[number, number, number, number, number]> = [
  // id, code, pathM, wall contacts, bot-bot contacts
  [18, 0, 14.354, 0, 0],
  [19, 0, 14.428, 0, 0],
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
  goalsMet: 6,
  failed: { "3": 2 },
  timeToGoalS: { mean: 13.442, max: 21.4 },
  pathOverDirect: { mean: 1.871, max: 3.231 },
  pathM: 228.285,
  retries: 0,
  retriesPer100m: 0,
  replans: 6,
  stuck: 0,
  wallContacts: 3,
  botBotContacts: 20,
  wallContactsPerMin: 7.2,
  botBotContactsPerMin: 48,
  stateResets: 0,
  crossingStateResets: 0,
  committedReplans: 0,
  crossings: 7,
  backAndForth: 0,
  placeReversals: 0,
  doorThroughputBotPerS: 0.34,
  firstCrossS: 3.9,
  lastCrossS: 24.5,
};

const DOOR_8_BOTS: Array<[number, number, number, number, number]> = [
  // id, code, pathM, wall contacts, bot-bot contacts
  [18, 0, 22.693, 0, 4],
  [19, 0, 21.725, 0, 2],
  [20, 0, 28.151, 0, 1],
  [21, 0, 21.555, 0, 2],
  [22, 0, 49.395, 0, 5],
  [23, 0, 47.396, 3, 5],
  [24, 3, 21.506, 0, 0],
  [25, 3, 15.864, 0, 1],
];

function botTuples(rows: readonly BotRow[]): Array<[number, number, number, number, number]> {
  return rows.map((row) => [row.id, row.code, row.pathM, row.wallContacts, row.botBotContacts]);
}

async function scenario(
  bots: number,
  timeoutS: number,
  doorGoal: "rally" | "place" = "rally",
): Promise<{
  result: ScenarioResult;
  summary: Summary;
  rows: readonly BotRow[];
}> {
  const result = await runScenario({ name: "door", bots, timeoutS }, { seed: SEED, doorGoal });
  const fp = fingerprint(result);
  const rows = fp.botsDetail as readonly BotRow[];
  const { botsDetail: _botsDetail, ...summary } = fp;
  return { result, summary, rows };
}

test("nav gym 351: the 2-bot door matches the R2d functional row", { timeout: 180_000 }, async () => {
  const { result, summary, rows } = await scenario(2, 15);
  assert.deepEqual(summary, DOOR_2);
  assert.deepEqual(botTuples(rows), DOOR_2_BOTS);
  assert.equal(summary.goalsMet, 2);
  assert.equal(summary.doorThroughputBotPerS, 0.714);
  // R1 owns the crossing through `crossPortal`: no replan inside the crossing.
  assert.equal(summary.committedReplans, 0);
  assert.equal(summary.stateResets, 0);
  assert.equal(summary.crossingStateResets, 0);
  assert.deepEqual(result.typedFailures, {});
  assert.equal(result.navRetries, 0);
  assert.equal(result.maxRetriesPerStep, 0);
  assert.equal(result.alternateTargets, 0);
});

test("nav gym 351: the 2-bot place goal releases the token on goal completion", { timeout: 180_000 }, async () => {
  const { result, summary, rows } = await scenario(2, 15, "place");
  assert.deepEqual(summary, DOOR_2_PLACE);
  assert.deepEqual(botTuples(rows), DOOR_2_PLACE_BOTS);
  assert.equal(result.doorGoal, "place");
  assert.equal(summary.goalsMet, 2);
  assert.equal(summary.crossings, 2);
  assert.deepEqual(result.typedFailures, {});
  assert.equal(result.navRetries, 0);
  assert.equal(result.maxRetriesPerStep, 0);
  assert.equal(result.alternateTargets, 0);
  for (const bot of result.botsDetail) {
    assert.match(bot.lastLog, /phase=done reason=goal/);
  }
});

test("nav gym 351: the 8-bot door matches the R2d functional row", { timeout: 360_000 }, async () => {
  const { result, summary, rows } = await scenario(8, 25);
  assert.deepEqual(summary, DOOR_8);
  assert.deepEqual(botTuples(rows), DOOR_8_BOTS);
  assert.equal(summary.goalsMet, 6);
  assert.equal(summary.crossings, 7);
  assert.equal(result.doorGoal, "rally");
  // R1 observables live only on the raw result: fingerprint() strips them.
  assert.deepEqual(result.typedFailures, {});
  assert.equal(result.navRetries, 0);
  assert.ok(result.maxRetriesPerStep <= 1, `the brain retries a failed step at most once, saw ${result.maxRetriesPerStep}`);
  assert.equal(result.alternateTargets, 0);
});
