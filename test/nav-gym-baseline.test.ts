// Task 328 R0 — characterization of the navigation behaviour the R1–R4
// refactor must preserve. The goldens are the `fingerprint()` of the in-process
// navigation gym (`packages/bot-client/tests/nav-gym.ts`) at seed 20260917:
// the 2-bot door is the positive control (both bots reach the outside rally
// point, 0 collisions, 0.909 bot/s) and the 8-bot door reproduces the current
// rank-chain failure (0/8, 129.6 bot-bot contacts/min, 18.4x path/direct, 7
// stuck). The full baseline (including the proto-tree run and the other
// scenarios) is `plan/dsh-tasks/logs/328-baseline.json`.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_SEED,
  fingerprint,
  runScenario,
  type BotRow,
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

/** The failing R0 scenario: eight bots, one team, the main hall door. */
const DOOR_8: Summary = {
  scenario: "door",
  bots: 8,
  seed: SEED,
  tree: "src",
  brainId: "soldier-default",
  timeoutS: 25,
  simSeconds: 25,
  goalsMet: 0,
  failed: { "2": 2, "3": 6 },
  timeToGoalS: { mean: null, max: null },
  pathOverDirect: { mean: 5.447, max: 18.388 },
  pathM: 162.854,
  retries: 4,
  retriesPer100m: 2.456,
  replans: 11,
  stuck: 7,
  wallContacts: 4,
  botBotContacts: 54,
  wallContactsPerMin: 9.6,
  botBotContactsPerMin: 129.6,
  stateResets: 7,
  crossingStateResets: 7,
  committedReplans: 0,
  crossings: 0,
  backAndForth: 0,
  placeReversals: 0,
  doorThroughputBotPerS: null,
  firstCrossS: null,
  lastCrossS: null,
};

const DOOR_8_BOTS: Array<[number, number, number, number, number]> = [
  // id, code, pathM, wall contacts, bot-bot contacts
  [18, 2, 0, 0, 0],
  [19, 2, 4.141, 2, 14],
  [20, 3, 6.881, 0, 1],
  [21, 3, 27.787, 0, 4],
  [22, 3, 2.633, 0, 1],
  [23, 3, 66.719, 2, 13],
  [24, 3, 41.035, 0, 12],
  [25, 3, 13.658, 0, 9],
];

function botTuples(rows: readonly BotRow[]): Array<[number, number, number, number, number]> {
  return rows.map((row) => [row.id, row.code, row.pathM, row.wallContacts, row.botBotContacts]);
}

async function scenario(bots: number, timeoutS: number): Promise<{ summary: Summary; rows: readonly BotRow[] }> {
  const result = await runScenario({ name: "door", bots, timeoutS }, { seed: SEED });
  const fp = fingerprint(result);
  const rows = fp.botsDetail as readonly BotRow[];
  const { botsDetail: _botsDetail, ...summary } = fp;
  return { summary, rows };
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

test("nav gym 328: the 8-bot door reproduces the collision/back-and-forth baseline", { timeout: 360_000 }, async () => {
  const { summary, rows } = await scenario(8, 25);
  assert.deepEqual(summary, DOOR_8);
  assert.deepEqual(botTuples(rows), DOOR_8_BOTS);
  assert.equal(summary.goalsMet, 0);
  assert.ok(Number(summary.botBotContactsPerMin) > 100, "the 8-bot bot-bot contact rate is the R0 failure");
  const pathRatio = summary.pathOverDirect as { max: number };
  assert.ok(pathRatio.max > 10, "the pacing is the back-and-forth");
});
