import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { DEFAULT_DOCTRINE, loadBrain, type BrainDoctrine } from "../packages/bot-client/src/brain-json.ts";
import { parseCommand } from "../packages/bot-client/src/commands.ts";
import { createMotionPredictor } from "../packages/bot-client/src/predict.ts";
import type { FloorBox } from "../src/shared/movements.ts";

const DEFAULTS = {
  plan: {
    replanMs: 5_000,
    planBudgetMs: 600,
    threatPlanBudgetMs: 1_500,
    coldPlanBudgetMs: 4_000,
    exhaustedWaitMs: 1_500,
    altStandPenaltyM: 1.0,
  },
  pursuit: { replanMs: 200, driftM: 1, windowMs: 400, leadM: 6 },
  attack: {
    fireMinM: 12,
    fireMaxM: 18,
    coverReachM: 0.6,
    retreatHp: 25,
    retreatThreats: 2,
    retreatThreatM: 8,
    retreatEscapeM: 18,
    retreatMaxMs: 6_000,
    standoffProbeM: 1,
    straightProbeM: 1.2,
    slideOffsetsRad: [0.6, -0.6, 1.2, -1.2, 1.8, -1.8],
    faceRad: 0.05,
    faceSettleMs: 150,
  },
  movement: {
    standToleranceM: 0.35,
    standGoalY: 0.6,
    doorReachM: 1.5,
    rideNearM: 0.6,
    arrivalM: 0.6,
    teamSpreadM: 1.2,
    teamQueueM: 2,
    walkClearanceM: 0.06,
    dewedgeM: 2.0,
    brakeMarginM: 0.5,
    queueHoldMs: 12_000,
    queueArrivalM: 1,
    teamSpreadA: 0,
    pickupWaitMs: 2_000,
    graphWaitMs: 1_500,
    useWaitMs: 1_000,
    rideSummonMs: 30_000,
    rideWaitMs: 60_000,
  },
  tactics: {
    minM: 3,
    maxM: 15,
    suppressSeconds: 4,
    overwatchLosM: 20,
    sectorCount: 4,
    formationSpacingM: 2,
    flankWeight: 1,
    spreadWeight: 0.5,
    moveWeight: 0.05,
    nextFireMs: 250,
    hurtWindowMs: 1_500,
    standoffLogMs: 500,
    coverM: 1.2,
  },
  team: { doorClaimTtlMs: 30_000, doneClaimTtlMs: 60_000 },
  nav: { neighborDistM: 3, timeHorizonS: 2, portalZoneM: 2.5, portalSpeedScale: 0.7, stuckTicks: 40, creepFloor: 0.08 },
  executors: {
    arm: { attempts: 8, missionMs: 60_000 },
    reload: { attempts: 6, missionMs: 90_000 },
    hunt: { minutes: 2, perTargetMs: 60_000 },
    defend: { minutes: 2, radiusM: 30, holdDriftM: 2, reStandMaxMs: 30_000 },
    patrol: { minutes: 3 },
    stand: { missionMs: 90_000 },
    walk: { legMs: 60_000 },
    projectile: { throwsMax: 8, offsetsDeg: [0, 25, -25, 50, -50, 90, -90, 135, -135, 180] },
  },
  predict: { snapM: 1, blend: 0.2 },
} as const;

test("doctrine_defaults_equal_the_constants", () => {
  // P0's hard rule: every default is the constant it replaced. This pins the
  // full object so a moved value fails here (the P0 parity driver is the trace).
  assert.deepEqual(DEFAULT_DOCTRINE, DEFAULTS);
});

test("load_brain_validates_with_json_paths_and_merges_defaults", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "brain-json-"));
  const file = (name: string, body: unknown): string => {
    const target = path.join(dir, name);
    writeFileSync(target, JSON.stringify(body));
    return target;
  };
  try {
    const loaded = loadBrain(file("good.json", { v: 1, id: "test", role: "soldier", doctrine: { plan: { planBudgetMs: 700 } } }));
    assert.equal(loaded.id, "test");
    assert.equal(loaded.doctrine.plan.planBudgetMs, 700);
    assert.equal(loaded.doctrine.plan.replanMs, 5_000, "a missing key keeps the default");

    const tactics = loadBrain(file("tactics.json", { v: 1, doctrine: { tactics: { flankWeight: 2 } } }));
    assert.equal(tactics.doctrine.tactics.flankWeight, 2);
    assert.equal(tactics.doctrine.tactics.overwatchLosM, 20, "a missing tactics key keeps the default");
    assert.throws(
      () => loadBrain(file("tactics-unknown.json", { v: 1, doctrine: { tactics: { nope: 1 } } })),
      /doctrine\.tactics\.nope/,
      "an unknown tactics key names the JSON path",
    );
    assert.throws(
      () => loadBrain(file("tactics-type.json", { v: 1, doctrine: { tactics: { sectorCount: "4" } } })),
      /doctrine\.tactics\.sectorCount/,
      "a wrong tactics type names the JSON path",
    );

    const nav = loadBrain(file("nav.json", { v: 1, doctrine: { nav: { creepFloor: 0.12 } } }));
    assert.equal(nav.doctrine.nav.creepFloor, 0.12, "the 470 A nav creepFloor parses");
    assert.equal(nav.doctrine.nav.neighborDistM, 3, "a missing nav key keeps the default");

    assert.throws(
      () => loadBrain(file("unknown.json", { v: 1, doctrine: { plan: { nope: 1 } } })),
      /doctrine\.plan\.nope/,
      "an unknown doctrine key names the JSON path",
    );
    assert.throws(
      () => loadBrain(file("type.json", { v: 1, doctrine: { attack: { retreatHp: "25" } } })),
      /doctrine\.attack\.retreatHp/,
      "a wrong type names the JSON path",
    );
    // P1 lands the policy tier: a valid policy loads with the file; the policy
    // validator (mergePolicy) owns its own errors (test/bot-brain-policy.test.ts).
    const withPolicy = loadBrain(file("policy.json", {
      v: 1,
      doctrine: {},
      policy: { params: {}, facts: {}, actions: [{ id: "x", exec: "pickup", bind: "healthCrate", cost: 1 }], goals: [], orders: {} },
    }));
    assert.deepEqual(withPolicy.policy?.actions.map((action) => action.id), ["x"]);
    assert.throws(
      () => loadBrain(file("version.json", { v: 2 })),
      /v must be 1/,
    );
    // Two loads are independent (no module-global doctrine).
    const again = loadBrain(file("second.json", { v: 1, doctrine: { plan: { planBudgetMs: 900 } } }));
    assert.equal(again.doctrine.plan.planBudgetMs, 900);
    assert.equal(DEFAULT_DOCTRINE.plan.planBudgetMs, 600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("load_brain_accepts_extends_and_the_extended_doctrine", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "brain-json-"));
  const file = (name: string, body: unknown): string => {
    const target = path.join(dir, name);
    writeFileSync(target, JSON.stringify(body));
    return target;
  };
  try {
    file("base.json", { v: 1, doctrine: { movement: { walkClearanceM: 0.2 } } });
    const leaf = file("leaf.json", {
      v: 1,
      extends: "base.json",
      doctrine: { attack: { slideOffsetsRad: [0.3] }, team: { doneClaimTtlMs: 90_000 } },
    });
    const loaded = loadBrain(leaf);
    assert.equal(loaded.doctrine.movement.walkClearanceM, 0.2, "the inherited doctrine value is resolved");
    assert.deepEqual(loaded.doctrine.attack.slideOffsetsRad, [0.3], "a plain array is overridden whole");
    assert.equal(loaded.doctrine.team.doneClaimTtlMs, 90_000, "the team group parses");
    assert.equal("extends" in loaded, false, "extends never survives the resolution");

    const plain = loadBrain(file("plain.json", { v: 1, doctrine: {} }));
    assert.equal(plain.doctrine.movement.walkClearanceM, 0.06, "a missing key keeps the default");
    assert.deepEqual(plain.doctrine.team, { doorClaimTtlMs: 30_000, doneClaimTtlMs: 60_000 });

    assert.throws(
      () => loadBrain(file("bogus.json", { v: 1, doctrine: { movement: { bogusKey: 1 } } })),
      /doctrine\.movement\.bogusKey/,
      "an unknown doctrine key still fails by JSON path",
    );
    assert.throws(
      () => loadBrain(file("top.json", { v: 1, extra: 1 })),
      /extra: unknown key/,
      "an unknown top-level key still fails",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a_doctrine_reaches_the_handler_default_and_the_predictor", () => {
  const custom: BrainDoctrine = {
    ...DEFAULT_DOCTRINE,
    executors: {
      ...DEFAULT_DOCTRINE.executors,
      hunt: { ...DEFAULT_DOCTRINE.executors.hunt, minutes: 1 },
      defend: { ...DEFAULT_DOCTRINE.executors.defend, minutes: 3, radiusM: 15 },
    },
    predict: { snapM: 1, blend: 0.5 },
  };
  assert.deepEqual(parseCommand({ name: "defend", args: {} }, custom), { name: "defend", minutes: 3, radius: 15 });
  const hunt = parseCommand({ name: "hunt", args: {} }, custom);
  assert.ok(!("error" in hunt));
  assert.equal(hunt.minutes, 1);
  // The CLI order still wins over the doctrine.
  assert.deepEqual(parseCommand({ name: "defend", args: { minutes: 1, radius: 40 } }, custom), { name: "defend", minutes: 1, radius: 40 });

  const boxes: FloorBox[] = [{ minX: -50, maxX: 50, minZ: -50, maxZ: 50, minY: 0, maxY: 0 }];
  const tower = (blend: number) => {
    const p = createMotionPredictor(true, { snapM: 1, blend });
    p.advance({ x: 0, y: 0, z: 0, yaw: 0 }, undefined, boxes, 0.35);
    return p.advance({ x: 1, y: 0, z: 0, yaw: 0 }, { moveX: 0, moveZ: 0, yaw: 0 }, boxes, 0.35);
  };
  const blended = tower(0.5);
  const base = tower(DEFAULT_DOCTRINE.predict.blend);
  assert.notEqual(blended?.x, base?.x, "predict.blend 0.5 must move the pose");
});

test("the_403_409_movement_keys_parse_and_the_default_brain_loads", () => {
  // The 442's default brain/base failed on doctrine.movement.dewedgeM (the 403)
  // and would then fail brakeMarginM (the 409); both are in the proto schema.
  const base = loadBrain("brains/base.json");
  assert.equal(base.doctrine.movement.dewedgeM, 2.0, "the 403 dewedgeM default 2.0");
  assert.equal(base.doctrine.movement.brakeMarginM, 0.5, "the 409 brakeMarginM default 0.5");
  const soldier = loadBrain("brains/soldier-default.json");
  assert.equal(soldier.doctrine.movement.dewedgeM, 2.0);
  assert.equal(soldier.doctrine.movement.brakeMarginM, 0.5);
  const searchText = readFileSync("brains/brain-search.json", "utf8");
  assert.doesNotThrow(() => JSON.parse(searchText), "brain-search.json parses");
  assert.ok(searchText.includes('"path": "doctrine.movement.dewedgeM"'));
  assert.ok(searchText.includes('"path": "doctrine.movement.brakeMarginM"'));

  const dir = mkdtempSync(path.join(tmpdir(), "brain-json-"));
  const file = (name: string, body: unknown): string => {
    const target = path.join(dir, name);
    writeFileSync(target, JSON.stringify(body));
    return target;
  };
  try {
    const custom = loadBrain(file("movement.json", { v: 1, doctrine: { movement: { dewedgeM: 3, brakeMarginM: 0.8 } } }));
    assert.equal(custom.doctrine.movement.dewedgeM, 3);
    assert.equal(custom.doctrine.movement.brakeMarginM, 0.8);
    assert.equal(custom.doctrine.movement.walkClearanceM, 0.06, "the other movement defaults stay");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
