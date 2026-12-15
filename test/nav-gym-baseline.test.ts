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
  simSeconds: 7.35,
  goalsMet: 2,
  failed: {},
  timeToGoalS: { mean: 6.475, max: 7.35 },
  pathOverDirect: { mean: 1.11, max: 1.191 },
  pathM: 39.303,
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
  doorThroughputBotPerS: 0.741,
  firstCrossS: 3.4,
  lastCrossS: 6.1,
};

const DOOR_2_BOTS: Array<[number, number, number, number, number]> = [
  // id, code, pathM, wall contacts, bot-bot contacts
  [18, 0, 22.549, 0, 0],
  [19, 0, 16.754, 0, 0],
];

/** The 2-bot place-threshold row: the token releases on the brain's goal completion. */
const DOOR_2_PLACE: Summary = {
  scenario: "door",
  bots: 2,
  seed: SEED,
  tree: "src",
  brainId: "soldier-default",
  timeoutS: 15,
  simSeconds: 5.75,
  goalsMet: 2,
  failed: {},
  timeToGoalS: { mean: 4.575, max: 5.75 },
  pathOverDirect: { mean: 1.138, max: 1.24 },
  pathM: 28.727,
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
  doorThroughputBotPerS: 0.851,
  firstCrossS: 3.4,
  lastCrossS: 5.75,
};

const DOOR_2_PLACE_BOTS: Array<[number, number, number, number, number]> = [
  // id, code, pathM, wall contacts, bot-bot contacts
  [18, 0, 14.456, 0, 0],
  [19, 0, 14.271, 0, 0],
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

test("nav gym 337: the 2-bot door matches the R1 row after the 336 align fix", { timeout: 180_000 }, async () => {
  const { result, summary, rows } = await scenario(2, 15);
  assert.deepEqual(summary, DOOR_2);
  assert.deepEqual(botTuples(rows), DOOR_2_BOTS);
  assert.equal(summary.goalsMet, 2);
  assert.equal(summary.doorThroughputBotPerS, 0.741);
  // R1 owns the crossing through `crossPortal`: no replan inside the crossing.
  assert.equal(summary.committedReplans, 0);
  assert.equal(summary.stateResets, 0);
  assert.equal(summary.crossingStateResets, 0);
  assert.deepEqual(result.typedFailures, {});
  assert.equal(result.navRetries, 0);
  assert.equal(result.maxRetriesPerStep, 0);
  assert.equal(result.alternateTargets, 0);
});

test("nav gym 337: the 2-bot place goal releases the token on goal completion", { timeout: 180_000 }, async () => {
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
