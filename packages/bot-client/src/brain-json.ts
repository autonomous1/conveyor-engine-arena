/**
 * The brain file: the doctrine tier (P0) plus the loader that resolves it.
 */
// ARCHITECTURE: The doctrine tier of a brain file: executor timers, ranges,
//   tolerances, handler defaults and the predictor's snap/blend, validated at load
//   and defaulted to the pre-JSON constants.
// Wiring: cli.ts loads one file and passes the typed object into runMission;
//   brain.ts/commands.ts/predict.ts read it and never resolve a path themselves.
// Order: load before the session's first brain call; never at import time.
// Invariants: DEFAULT_DOCTRINE equals the pre-P0 constants
//   (test: doctrine_defaults_equal_the_constants); an unknown key or a bad type
//   is a load error naming its JSON path; no process-global mutable doctrine.
import { readFileSync } from "node:fs";

/**
 * The doctrine tier: how long, how far and how patiently the executors act.
 * @see agents/research/2026-11-28-brain-json-transition.md §4 (the schema)
 */
export type BrainDoctrine = {
  plan: { replanMs: number; planBudgetMs: number; threatPlanBudgetMs: number; coldPlanBudgetMs: number };
  pursuit: { replanMs: number; driftM: number; windowMs: number; leadM: number };
  attack: {
    fireMinM: number;
    fireMaxM: number;
    coverReachM: number;
    retreatHp: number;
    retreatThreats: number;
    retreatThreatM: number;
    retreatEscapeM: number;
    retreatMaxMs: number;
  };
  movement: {
    standToleranceM: number;
    standGoalY: number;
    doorReachM: number;
    rideNearM: number;
    arrivalM: number;
    teamSpreadM: number;
    teamQueueM: number;
  };
  executors: {
    arm: { attempts: number; missionMs: number };
    reload: { attempts: number; missionMs: number };
    hunt: { minutes: number; perTargetMs: number };
    defend: { minutes: number; radiusM: number; holdDriftM: number; reStandMaxMs: number };
    patrol: { minutes: number };
    stand: { missionMs: number };
    walk: { legMs: number };
    projectile: { throwsMax: number; offsetsDeg: number[] };
  };
  predict: { snapM: number; blend: number };
};

/**
 * Today's constants as the P0 defaults (task 235). Each value is the constant
 * the fork carried before the JSON: `brain.ts` REPLAN_MS/PLAN_BUDGET_MS/
 * THREAT_PLAN_BUDGET_MS/COLD_PLAN_BUDGET_MS and the pursuit/attack/movement
 * groups, `commands.ts`'s handler defaults, and `predict.ts` SNAP_M/BLEND.
 *
 * @why planBudgetMs 600 is deliberately wider than the 79–259 ms warm plans
 *      (177); coldPlanBudgetMs 4000 is a cap, not a delay (134/136/154).
 * @invariant Every key here equals the constant it replaced
 *            (test: doctrine_defaults_equal_the_constants).
 */
export const DEFAULT_DOCTRINE: BrainDoctrine = {
  plan: { replanMs: 5_000, planBudgetMs: 600, threatPlanBudgetMs: 1_500, coldPlanBudgetMs: 4_000 },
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
  },
  movement: {
    standToleranceM: 0.35,
    standGoalY: 0.6,
    doorReachM: 1.5,
    rideNearM: 0.6,
    arrivalM: 0.6,
    teamSpreadM: 1.2,
    teamQueueM: 2,
  },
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
};

/** A loaded brain file: the identity header plus the doctrine tier (policy is P1). */
type BrainFile = {
  v: 1;
  id: string;
  role?: string;
  risk?: string;
  doctrine: BrainDoctrine;
};

function section(raw: unknown, path: string): Record<string, unknown> {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`brain ${path}: expected an object, got ${JSON.stringify(raw)}`);
  }
  return raw as Record<string, unknown>;
}

/**
 * Reject every key the P0 schema does not name.
 * @why The schema is closed: a P1 key (`policy`) or a typo must fail the run it
 *      was meant to tune instead of silently running the defaults.
 */
function only(raw: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(raw)) {
    if (allowed.includes(key)) continue;
    throw new Error(`brain ${path}.${key}: unknown key`);
  }
}

/** One finite number from `raw`, or `fallback` when the key is absent. */
function num(raw: Record<string, unknown>, key: string, path: string, fallback: number): number {
  const value = raw[key];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`brain ${path}.${key}: expected a finite number, got ${JSON.stringify(value)}`);
  }
  return value;
}

function nums(raw: Record<string, unknown>, key: string, path: string, fallback: number[]): number[] {
  const value = raw[key];
  if (value === undefined) return [...fallback];
  if (!Array.isArray(value) || value.length === 0 || value.some((n) => typeof n !== "number" || !Number.isFinite(n))) {
    throw new Error(`brain ${path}.${key}: expected a non-empty finite-number array, got ${JSON.stringify(value)}`);
  }
  return [...(value as number[])];
}

/**
 * Merge one `doctrine` object over DEFAULT_DOCTRINE, validating every known key.
 * @post A missing group/key keeps the default; an unknown key, a wrong type or a
 *       non-finite number throws with the JSON path (`doctrine.attack.retreatHp`).
 */
function mergeDoctrine(raw: unknown): BrainDoctrine {
  const doc = section(raw, "doctrine");
  only(doc, ["plan", "pursuit", "attack", "movement", "executors", "predict"], "doctrine");
  const plan = section(doc.plan, "doctrine.plan");
  only(plan, ["replanMs", "planBudgetMs", "threatPlanBudgetMs", "coldPlanBudgetMs"], "doctrine.plan");
  const pursuit = section(doc.pursuit, "doctrine.pursuit");
  only(pursuit, ["replanMs", "driftM", "windowMs", "leadM"], "doctrine.pursuit");
  const attack = section(doc.attack, "doctrine.attack");
  only(attack, ["fireMinM", "fireMaxM", "coverReachM", "retreatHp", "retreatThreats", "retreatThreatM", "retreatEscapeM", "retreatMaxMs"], "doctrine.attack");
  const movement = section(doc.movement, "doctrine.movement");
  only(movement, ["standToleranceM", "standGoalY", "doorReachM", "rideNearM", "arrivalM", "teamSpreadM", "teamQueueM"], "doctrine.movement");
  const exec = section(doc.executors, "doctrine.executors");
  only(exec, ["arm", "reload", "hunt", "defend", "patrol", "stand", "walk", "projectile"], "doctrine.executors");
  const arm = section(exec.arm, "doctrine.executors.arm");
  only(arm, ["attempts", "missionMs"], "doctrine.executors.arm");
  const reload = section(exec.reload, "doctrine.executors.reload");
  only(reload, ["attempts", "missionMs"], "doctrine.executors.reload");
  const hunt = section(exec.hunt, "doctrine.executors.hunt");
  only(hunt, ["minutes", "perTargetMs"], "doctrine.executors.hunt");
  const defend = section(exec.defend, "doctrine.executors.defend");
  only(defend, ["minutes", "radiusM", "holdDriftM", "reStandMaxMs"], "doctrine.executors.defend");
  const patrol = section(exec.patrol, "doctrine.executors.patrol");
  only(patrol, ["minutes"], "doctrine.executors.patrol");
  const stand = section(exec.stand, "doctrine.executors.stand");
  only(stand, ["missionMs"], "doctrine.executors.stand");
  const walk = section(exec.walk, "doctrine.executors.walk");
  only(walk, ["legMs"], "doctrine.executors.walk");
  const projectile = section(exec.projectile, "doctrine.executors.projectile");
  only(projectile, ["throwsMax", "offsetsDeg"], "doctrine.executors.projectile");
  const predict = section(doc.predict, "doctrine.predict");
  only(predict, ["snapM", "blend"], "doctrine.predict");
  const D = DEFAULT_DOCTRINE;
  return {
    plan: {
      replanMs: num(plan, "replanMs", "doctrine.plan", D.plan.replanMs),
      planBudgetMs: num(plan, "planBudgetMs", "doctrine.plan", D.plan.planBudgetMs),
      threatPlanBudgetMs: num(plan, "threatPlanBudgetMs", "doctrine.plan", D.plan.threatPlanBudgetMs),
      coldPlanBudgetMs: num(plan, "coldPlanBudgetMs", "doctrine.plan", D.plan.coldPlanBudgetMs),
    },
    pursuit: {
      replanMs: num(pursuit, "replanMs", "doctrine.pursuit", D.pursuit.replanMs),
      driftM: num(pursuit, "driftM", "doctrine.pursuit", D.pursuit.driftM),
      windowMs: num(pursuit, "windowMs", "doctrine.pursuit", D.pursuit.windowMs),
      leadM: num(pursuit, "leadM", "doctrine.pursuit", D.pursuit.leadM),
    },
    attack: {
      fireMinM: num(attack, "fireMinM", "doctrine.attack", D.attack.fireMinM),
      fireMaxM: num(attack, "fireMaxM", "doctrine.attack", D.attack.fireMaxM),
      coverReachM: num(attack, "coverReachM", "doctrine.attack", D.attack.coverReachM),
      retreatHp: num(attack, "retreatHp", "doctrine.attack", D.attack.retreatHp),
      retreatThreats: num(attack, "retreatThreats", "doctrine.attack", D.attack.retreatThreats),
      retreatThreatM: num(attack, "retreatThreatM", "doctrine.attack", D.attack.retreatThreatM),
      retreatEscapeM: num(attack, "retreatEscapeM", "doctrine.attack", D.attack.retreatEscapeM),
      retreatMaxMs: num(attack, "retreatMaxMs", "doctrine.attack", D.attack.retreatMaxMs),
    },
    movement: {
      standToleranceM: num(movement, "standToleranceM", "doctrine.movement", D.movement.standToleranceM),
      standGoalY: num(movement, "standGoalY", "doctrine.movement", D.movement.standGoalY),
      doorReachM: num(movement, "doorReachM", "doctrine.movement", D.movement.doorReachM),
      rideNearM: num(movement, "rideNearM", "doctrine.movement", D.movement.rideNearM),
      arrivalM: num(movement, "arrivalM", "doctrine.movement", D.movement.arrivalM),
      teamSpreadM: num(movement, "teamSpreadM", "doctrine.movement", D.movement.teamSpreadM),
      teamQueueM: num(movement, "teamQueueM", "doctrine.movement", D.movement.teamQueueM),
    },
    executors: {
      arm: {
        attempts: num(arm, "attempts", "doctrine.executors.arm", D.executors.arm.attempts),
        missionMs: num(arm, "missionMs", "doctrine.executors.arm", D.executors.arm.missionMs),
      },
      reload: {
        attempts: num(reload, "attempts", "doctrine.executors.reload", D.executors.reload.attempts),
        missionMs: num(reload, "missionMs", "doctrine.executors.reload", D.executors.reload.missionMs),
      },
      hunt: {
        minutes: num(hunt, "minutes", "doctrine.executors.hunt", D.executors.hunt.minutes),
        perTargetMs: num(hunt, "perTargetMs", "doctrine.executors.hunt", D.executors.hunt.perTargetMs),
      },
      defend: {
        minutes: num(defend, "minutes", "doctrine.executors.defend", D.executors.defend.minutes),
        radiusM: num(defend, "radiusM", "doctrine.executors.defend", D.executors.defend.radiusM),
        holdDriftM: num(defend, "holdDriftM", "doctrine.executors.defend", D.executors.defend.holdDriftM),
        reStandMaxMs: num(defend, "reStandMaxMs", "doctrine.executors.defend", D.executors.defend.reStandMaxMs),
      },
      patrol: { minutes: num(patrol, "minutes", "doctrine.executors.patrol", D.executors.patrol.minutes) },
      stand: { missionMs: num(stand, "missionMs", "doctrine.executors.stand", D.executors.stand.missionMs) },
      walk: { legMs: num(walk, "legMs", "doctrine.executors.walk", D.executors.walk.legMs) },
      projectile: {
        throwsMax: num(projectile, "throwsMax", "doctrine.executors.projectile", D.executors.projectile.throwsMax),
        offsetsDeg: nums(projectile, "offsetsDeg", "doctrine.executors.projectile", D.executors.projectile.offsetsDeg),
      },
    },
    predict: {
      snapM: num(predict, "snapM", "doctrine.predict", D.predict.snapM),
      blend: num(predict, "blend", "doctrine.predict", D.predict.blend),
    },
  };
}

/**
 * Load and validate one brain file.
 * @post A JSON syntax error, a wrong `v`, an unknown key, a wrong-typed doctrine
 *       value or a `policy` key throws with the file and JSON paths.
 * @why The CLI resolves `--brain` once, before the session's first brain call; a
 *      malformed file must fail the run it was meant to tune.
 */
export function loadBrain(path: string, log?: (line: string) => void): BrainFile {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new Error(`brain ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`brain ${path}: invalid JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  const obj = section(parsed, "brain");
  for (const key of Object.keys(obj)) {
    if (["v", "id", "role", "risk", "doctrine"].includes(key)) continue;
    if (key === "policy") throw new Error(`brain ${path}: unknown key "policy" (lands in P1)`);
    throw new Error(`brain ${path}: unknown key "${key}"`);
  }
  if (obj.v !== 1) throw new Error(`brain ${path}: v must be 1, got ${JSON.stringify(obj.v)}`);
  const id = typeof obj.id === "string" && obj.id.length > 0 ? obj.id : "brain";
  const doctrine = mergeDoctrine(obj.doctrine);
  log?.(`BRAIN file=${path} id=${id}${obj.role === undefined ? "" : ` role=${String(obj.role)}`}${obj.risk === undefined ? "" : ` risk=${String(obj.risk)}`}`);
  log?.(`BRAIN doctrine=${JSON.stringify(doctrine)}`);
  return {
    v: 1,
    id,
    ...(typeof obj.role === "string" ? { role: obj.role } : {}),
    ...(typeof obj.risk === "string" ? { risk: obj.risk } : {}),
    doctrine,
  };
}
