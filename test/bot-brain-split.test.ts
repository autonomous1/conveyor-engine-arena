// Task 361 — the R4 brain split: the four modules exist and own their jobs, the
// import graph is layered, the 56-name public surface through `src/brain.ts` is
// preserved and the thin entry stays under the operator's 1,200-line relaxation.
// The module imports are the fail-first on the R3 base (the split modules are
// not in the single-file src yet).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { createStepRuntime } from "../packages/bot-client/src/brain/runtime.ts";
import { createMissionSense } from "../packages/bot-client/src/brain/sense.ts";
import { groundMission } from "../packages/bot-client/src/brain/policy.ts";
import { choosePlan } from "../packages/bot-client/src/brain/planner.ts";
import { createStepBinding } from "../packages/bot-client/src/brain/steps.ts";
import { alternativeStandAction } from "../src/shared/bots/actions.ts";
import { alternativeStandPoint } from "../src/shared/nav/stand.ts";

const BRAIN = "packages/bot-client/src/brain.ts";
const DIR = "packages/bot-client/src/brain";
const read = (file: string): string => readFileSync(file, "utf8");

/** The 56-name public surface of the R3/359 brain (the base `src/brain.ts` export set). */
const PUBLIC_56 = [
  "APPROACH_GRID_CELL", "BrainOptions", "DoorDone", "DoorThreadGeometry", "DoorThreadStep",
  "PROTECTED_REPLANS", "PatrolLegOutcome", "Running", "Step", "THREAD_ENTER_M", "THREAD_EXIT_M",
  "THREAD_LOOKAHEAD", "THREAD_MAX_RETHREAD", "THREAD_MIN_HALF", "THREAD_SPEED_SCALE", "TickStatus",
  "UseState", "VocabularyInput", "WALK_CLEARANCE", "WALK_GRID_CELL", "Walk", "actionsForGoal",
  "approachStalled", "canonPlace", "chooseCombatGoal", "claimGoal", "clampClearEnd",
  "combatActionsFor", "combatFactsFor", "combatGoalsFor", "combatHeuristic", "createDoorThread",
  "createStepRuntime", "crossingArm", "crossingGuard", "doneClaimKey", "doorThreadGeometry",
  "gridFor", "heuristicFor", "isCrossingStep", "landingStand", "nearestFreeCell",
  "patrolLegOutcome", "portalGap", "pursuitStalled", "queueGate", "runAttack", "runBrain",
  "runMission", "shutNearStand", "slideYaw", "standFree", "teamDoorPin", "teamDoorStep",
  "walkCell", "wallAhead",
];

function exportsOf(file: string): string[] {
  const text = read(file);
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const names = new Set<string>();
  for (const st of sf.statements) {
    if (ts.isExportDeclaration(st)) {
      if (st.exportClause && ts.isNamedExports(st.exportClause)) {
        for (const el of st.exportClause.elements) names.add(el.name.text);
      }
      continue;
    }
    if (ts.isExportAssignment(st)) { names.add("default"); continue; }
    if (!ts.canHaveModifiers(st)) continue;
    if (!(ts.getModifiers(st) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) names.add(d.name.text);
    } else if (st.name && ts.isIdentifier(st.name)) {
      names.add(st.name.text);
    }
  }
  return [...names].sort();
}

test("brain_split_modules_exist", () => {
  for (const [name, factory] of [
    ["sense", createMissionSense],
    ["policy", groundMission],
    ["planner", choosePlan],
    ["steps", createStepBinding],
  ] as const) {
    assert.equal(typeof factory, "function", `${name} module factory`);
    const text = read(`${DIR}/${name}.ts`);
    assert.match(text, /^\/\/ ARCHITECTURE:/m, `${name}.ts ARCHITECTURE header`);
    assert.match(text, /^\/\/ Wiring:/m, `${name}.ts Wiring header`);
  }
});

test("brain_split_import_graph", () => {
  const files = {
    sense: read(`${DIR}/sense.ts`),
    policy: read(`${DIR}/policy.ts`),
    planner: read(`${DIR}/planner.ts`),
    steps: read(`${DIR}/steps.ts`),
    runtime: read(`${DIR}/runtime.ts`),
    brain: read(BRAIN),
  };
  // policy -> sense; planner -> policy; brain -> all four + runtime.
  assert.match(files.policy, /from ["']\.\/sense\.js["']/);
  assert.match(files.planner, /from ["']\.\/policy\.js["']/);
  for (const name of ["sense", "policy", "planner", "steps"] as const) {
    assert.match(files.brain, new RegExp(`from ["']\\./brain/${name}\\.js["']`), `brain imports ${name}`);
  }
  assert.match(files.brain, /from ["']\.\/brain\/runtime\.js["']/);
  // The lower layers never import upward.
  assert.doesNotMatch(files.sense, /from ["']\.\/(policy|planner|steps)\.js["']/);
  assert.doesNotMatch(files.policy, /from ["']\.\/(planner|steps)\.js["']/);
  assert.doesNotMatch(files.planner, /from ["']\.\/(sense|steps)\.js["']/);
  assert.doesNotMatch(files.steps, /from ["']\.\/(sense|policy|planner)\.js["']/);
  // The only back edge to the entry is the erased type-only BrainOptions.
  for (const [name, text] of [["planner", files.planner], ["steps", files.steps]] as const) {
    assert.match(text, /import type \{ BrainOptions \} from ["']\.\.\/brain\.js["']/, name);
    assert.doesNotMatch(text, /^import (?!type\b)[^\n]*from ["']\.\.\/brain\.js["']/m, name);
  }
  for (const [name, text] of [["sense", files.sense], ["policy", files.policy], ["runtime", files.runtime]] as const) {
    assert.doesNotMatch(text, /from ["']\.\.\/brain\.js["']/, name);
  }
  // The runtime has no brain-module imports (no cycle).
  assert.doesNotMatch(files.runtime, /from ["']\.\/(sense|policy|planner|steps)\.js["']/);
});

test("brain_split_keeps_the_loop_and_the_team_pin_in_the_brain", () => {
  const brain = read(BRAIN);
  assert.match(brain, /let plan: Plan \| undefined/);
  assert.match(brain, /let planAt = 0/);
  assert.match(brain, /let teamDoorId/);
  assert.match(brain, /function crossingGuard/);
  assert.match(brain, /function teamDoorPin/);
  assert.doesNotMatch(read(`${DIR}/planner.ts`), /\bplanAt\b/);
  assert.doesNotMatch(read(`${DIR}/planner.ts`), /let plan: Plan/);
  assert.doesNotMatch(read(`${DIR}/steps.ts`), /function teamDoorPin/);
});

test("brain_split_preserves_the_public_exports", () => {
  assert.equal(PUBLIC_56.length, 56);
  assert.deepEqual(exportsOf(BRAIN), [...PUBLIC_56].sort());
});

test("brain_split_brain_entry_is_thin", () => {
  const lines = read(BRAIN).trimEnd().split("\n").length;
  assert.ok(lines < 1_200, `brain.ts is ${lines} lines (the operator relaxation is ~1,200)`);
});

test("brain_split_keeps_the_r3_runtime_and_shared_half", () => {
  assert.equal(typeof createStepRuntime, "function");
  assert.equal(typeof alternativeStandAction, "function");
  assert.equal(typeof alternativeStandPoint, "function");
  const brainJson = read("packages/bot-client/src/brain-json.ts");
  assert.match(brainJson, /exhaustedWaitMs/);
  assert.match(brainJson, /altStandPenaltyM/);
  assert.match(read("src/shared/bots/actions.ts"), /alternativeStandAction\(stand, altStandPenaltyM\)/);
});

// Task 368 — the 367 `standAlt2` revert: the third stand candidate is gone from
// the entry and the step binding (the shared standAlt stays).
test("r5_stand_alt2_is_reverted", () => {
  const brain = read(BRAIN);
  const steps = read(`${DIR}/steps.ts`);
  for (const [name, text] of [["brain.ts", brain], ["steps.ts", steps]] as const) {
    assert.doesNotMatch(
      text,
      /standAlt2|alternativeStand2Action|ALTSTAND2|altStand2|ALT_STAND_MIN_M|ALT_STAND_MPS|ALT_STAND2_EXTRA_M/,
      name,
    );
  }
});

test("r5_stuck_lines_carry_the_duration", () => {
  const brain = read(BRAIN);
  assert.match(brain, /import \{ STUCK_TICKS \} from "\.\/nav\/follow\.js"/);
  assert.match(brain, /let stuckAt = 0;/);
  assert.match(brain, /if \(stuckCount === 1\) stuckAt = clock\(\);/);
  assert.match(brain, /const stuckDur = \(STUCK_TICKS \/ INPUT_HZ \+ \(clock\(\) - stuckAt\) \/ 1000 \+ 1\.5\)\.toFixed\(2\);/);
  assert.match(brain, /stuck: avoid .*dt=\$\{stuckDur\}s/);
  assert.match(brain, /stuck: exhausted .*dt=\$\{stuckDur\}s/);
});

// Task 369 — the planner correctness POC: the crossing-guard re-plan's fresh deadline,
// the hoisted cold-retry deadline and the three-set filtering (the 368 base lacks all three).
test("r5_planner_correctness", () => {
  const planner = read("packages/bot-client/proto/brain/planner.ts");
  assert.match(planner, /replanWithout:[\s\S]*?const guardDeadline = Math\.min\(req\.deadline, clock\(\) \+ budgetMs\);/);
  assert.match(planner, /chooseCombatGoal\(state, ladder, withoutDoor, ctx, \(g\) => planOpts\(g, guardDeadline\)/);
  assert.match(planner, /const coldDeadline = Math\.min\(req\.deadline, clock\(\) \+ req\.doctrine\.plan\.coldPlanBudgetMs\);/);
  assert.match(planner, /planOpts\(g, coldDeadline\)/);
  assert.match(planner, /const combatWithoutFirst = combat\.filter\(\(act\) => act\.id !== first\);/);
  assert.match(planner, /const missionWithoutFirst = availableMission\.filter\(\(act\) => act\.id !== first\);/);
  assert.match(planner, /actionsForGoal\(g, withoutDoor, combatWithoutFirst, missionWithoutFirst, goal\.id\)/);
});
