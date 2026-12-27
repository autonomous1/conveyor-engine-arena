/**
 * The brain file: the doctrine tier (P0) and the policy tier (P1), plus the loader.
 */
// ARCHITECTURE: The two JSON tiers of a brain file: the doctrine (executor timers,
//   tolerances, handler defaults, predict snap/blend, the R5 314 tactics tunables)
//   and the policy (facts, action templates, the goal ladder, the verb orders), plus the pure evaluator,
//   the grounding that expands a policy into the planner's actions/goals, the
//   `extends` resolver that merges a base + overlays into one brain, the
//   canonical hash, and the role-map selection that maps role + risk to a file.
// Wiring: cli.ts selects one file (--brain / --brain-role+--risk / the default)
//   and passes the typed object into runMission; brain.ts reads the policy through
//   its vocabulary seam and the doctrine through `D.<group>.<key>`; commands.ts
//   uses the verb orders; predict.ts reads the doctrine's predict tier;
//   scripts/brains.ts drives `resolve`/`check` over the same resolver; the
//   combat observation reads the world's laser ring for vars.incoming/underFire.
// Order: load before the session's first brain call; never at import time; the
//   `extends` chain resolves first (base-first), then the merged object is
//   validated once and hashed; the expressions are compiled once per load.
// Invariants: DEFAULT_DOCTRINE equals the constants it replaced (the R2d's doctrine.nav defaults are the
//   follower's NEIGHBOR_DIST_M/TIME_HORIZON_S/PORTAL_ZONE_M/PORTAL_SPEED_SCALE/STUCK_TICKS; the
//   R3c/R3d doctrine.plan defaults are exhaustedWaitMs 1500 and altStandPenaltyM 1.0; the R5 314
//   doctrine.tactics group is the 13 T0 tunables) (test: doctrine_defaults_equal_the_constants);
//   the incoming/underFire vars read the world's laser fact (test: tactics_observeCombat_incoming_and_underFire);
//   the resolved brain carries no
//   `extends` (test: resolve_extends_merges_base_then_overlay); the evaluator
//   never calls a function, loops, mutates, or names a TS symbol; a grounding
//   expands fresh actions and never mutates a template; an unknown key or a bad
//   type is a load error naming its JSON path; no process-global mutable doctrine
//   or policy; one resolved brain travels with each session/run.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Action, Fact, Goal, WorldState } from "../../../src/shared/bots/goap.js";
import type { BotCtx } from "../../../src/shared/bots/actions.js";
import { placeOfPickup } from "../../../src/shared/bots/actions.js";
import { capsuleOverlapsAabb } from "../../../src/shared/pickups.js";
import { doorLeafBox } from "../../../src/shared/doors.js";
import { AT, HAS_AMMO, HAS_WEAPON, availFact } from "../../../src/shared/bots/state.js";
import { hasLineOfSight, hasLineOfSightDag } from "../../../src/shared/hitscan.js";
import { EYE_HEIGHT } from "../../../src/shared/look.js";
import type { BotSession } from "./connection.js";
import type { PickupPlacement } from "../../../src/shared/pickups.js";

/**
 * The doctrine tier: how long, how far and how patiently the executors act.
 * @see agents/research/2026-11-28-brain-json-transition.md §4 (the schema)
 */
export type BrainDoctrine = {
  plan: {
    replanMs: number;
    planBudgetMs: number;
    threatPlanBudgetMs: number;
    coldPlanBudgetMs: number;
    /** R3c/R3d: the bounded wait after an exhausted action/target before the alternative re-plan. */
    exhaustedWaitMs: number;
    /** R3d: the alternative stand action's route penalty over the primary `standAt`. */
    altStandPenaltyM: number;
  };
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
    standoffProbeM: number;
    straightProbeM: number;
    slideOffsetsRad: number[];
    faceRad: number;
    faceSettleMs: number;
  };
  movement: {
    standToleranceM: number;
    standGoalY: number;
    doorReachM: number;
    rideNearM: number;
    arrivalM: number;
    teamSpreadM: number;
    teamQueueM: number;
    walkClearanceM: number;
    /** 403: the bounded same-place start-wedge escape (the 402 planWedge maxM). */
    dewedgeM: number;
    /** 409: the observed-braking margin (m) at the host-feedback approach. */
    brakeMarginM: number;
    queueHoldMs: number;
    queueArrivalM: number;
    teamSpreadA: number;
    pickupWaitMs: number;
    graphWaitMs: number;
    useWaitMs: number;
    rideSummonMs: number;
    rideWaitMs: number;
  };
  /**
   * R5 314 (T0): the fire-and-maneuver tunables (the research §3.7): the bounds,
   * the suppression window, the overwatch LOS range, the sector count, the formation
   * spacing, the flank-score weights and the attack clock/tunables (the code
   * review's #5/#6).
   */
  tactics: {
    minM: number;
    maxM: number;
    suppressSeconds: number;
    overwatchLosM: number;
    sectorCount: number;
    formationSpacingM: number;
    flankWeight: number;
    spreadWeight: number;
    moveWeight: number;
    nextFireMs: number;
    hurtWindowMs: number;
    standoffLogMs: number;
    coverM: number;
  };
  team: { doorClaimTtlMs: number; doneClaimTtlMs: number };
  /** R2 follower/ORCA tunables (the R2d defaults 3.0/2.0/2.5/0.7/40; the review §3 bounds in the genome); 470 A: the short-path creep floor (default 0.08). */
  nav: { neighborDistM: number; timeHorizonS: number; portalZoneM: number; portalSpeedScale: number; stuckTicks: number; creepFloor: number };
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
 * @why The 288 tier adds the walk clearance, the queue hold/arrival, the
 *      standoff/straight/slide probes, the face settle, the claim TTLs and the
 *      pre-P0 waits — each is the constant `brain.ts` carried.
 */
export const DEFAULT_DOCTRINE: BrainDoctrine = {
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
  /** The R2d follower/ORCA defaults (the pre-JSON constants; the review §3 bounds in the genome); 470 A: the short-path creep floor (default 0.08). */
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
};

/** A loaded brain file: the identity header, the doctrine tier and (P1) the policy. */
export type BrainFile = {
  v: 1;
  id: string;
  role?: string;
  risk?: string;
  doctrine: BrainDoctrine;
  policy?: BrainPolicy;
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
  only(doc, ["plan", "pursuit", "attack", "movement", "executors", "predict", "team", "nav", "tactics"], "doctrine");
  const plan = section(doc.plan, "doctrine.plan");
  only(plan, ["replanMs", "planBudgetMs", "threatPlanBudgetMs", "coldPlanBudgetMs", "exhaustedWaitMs", "altStandPenaltyM"], "doctrine.plan");
  const pursuit = section(doc.pursuit, "doctrine.pursuit");
  only(pursuit, ["replanMs", "driftM", "windowMs", "leadM"], "doctrine.pursuit");
  const attack = section(doc.attack, "doctrine.attack");
  only(attack, ["fireMinM", "fireMaxM", "coverReachM", "retreatHp", "retreatThreats", "retreatThreatM", "retreatEscapeM", "retreatMaxMs", "standoffProbeM", "straightProbeM", "slideOffsetsRad", "faceRad", "faceSettleMs"], "doctrine.attack");
  const movement = section(doc.movement, "doctrine.movement");
  only(movement, ["standToleranceM", "standGoalY", "doorReachM", "rideNearM", "arrivalM", "teamSpreadM", "teamQueueM", "walkClearanceM", "dewedgeM", "brakeMarginM", "queueHoldMs", "queueArrivalM", "teamSpreadA", "pickupWaitMs", "graphWaitMs", "useWaitMs", "rideSummonMs", "rideWaitMs"], "doctrine.movement");
  const tactics = section(doc.tactics, "doctrine.tactics");
  only(tactics, ["minM", "maxM", "suppressSeconds", "overwatchLosM", "sectorCount", "formationSpacingM", "flankWeight", "spreadWeight", "moveWeight", "nextFireMs", "hurtWindowMs", "standoffLogMs", "coverM"], "doctrine.tactics");
  const teamDoc = section(doc.team, "doctrine.team");
  const nav = section(doc.nav, "doctrine.nav");
  only(nav, ["neighborDistM", "timeHorizonS", "portalZoneM", "portalSpeedScale", "stuckTicks", "creepFloor"], "doctrine.nav");
  only(teamDoc, ["doorClaimTtlMs", "doneClaimTtlMs"], "doctrine.team");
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
      exhaustedWaitMs: num(plan, "exhaustedWaitMs", "doctrine.plan", D.plan.exhaustedWaitMs),
      altStandPenaltyM: num(plan, "altStandPenaltyM", "doctrine.plan", D.plan.altStandPenaltyM),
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
      standoffProbeM: num(attack, "standoffProbeM", "doctrine.attack", D.attack.standoffProbeM),
      straightProbeM: num(attack, "straightProbeM", "doctrine.attack", D.attack.straightProbeM),
      slideOffsetsRad: nums(attack, "slideOffsetsRad", "doctrine.attack", D.attack.slideOffsetsRad),
      faceRad: num(attack, "faceRad", "doctrine.attack", D.attack.faceRad),
      faceSettleMs: num(attack, "faceSettleMs", "doctrine.attack", D.attack.faceSettleMs),
    },
    movement: {
      standToleranceM: num(movement, "standToleranceM", "doctrine.movement", D.movement.standToleranceM),
      standGoalY: num(movement, "standGoalY", "doctrine.movement", D.movement.standGoalY),
      doorReachM: num(movement, "doorReachM", "doctrine.movement", D.movement.doorReachM),
      rideNearM: num(movement, "rideNearM", "doctrine.movement", D.movement.rideNearM),
      arrivalM: num(movement, "arrivalM", "doctrine.movement", D.movement.arrivalM),
      teamSpreadM: num(movement, "teamSpreadM", "doctrine.movement", D.movement.teamSpreadM),
      teamQueueM: num(movement, "teamQueueM", "doctrine.movement", D.movement.teamQueueM),
      walkClearanceM: num(movement, "walkClearanceM", "doctrine.movement", D.movement.walkClearanceM),
      dewedgeM: num(movement, "dewedgeM", "doctrine.movement", D.movement.dewedgeM),
      brakeMarginM: num(movement, "brakeMarginM", "doctrine.movement", D.movement.brakeMarginM),
      queueHoldMs: num(movement, "queueHoldMs", "doctrine.movement", D.movement.queueHoldMs),
      queueArrivalM: num(movement, "queueArrivalM", "doctrine.movement", D.movement.queueArrivalM),
      teamSpreadA: num(movement, "teamSpreadA", "doctrine.movement", D.movement.teamSpreadA),
      pickupWaitMs: num(movement, "pickupWaitMs", "doctrine.movement", D.movement.pickupWaitMs),
      graphWaitMs: num(movement, "graphWaitMs", "doctrine.movement", D.movement.graphWaitMs),
      useWaitMs: num(movement, "useWaitMs", "doctrine.movement", D.movement.useWaitMs),
      rideSummonMs: num(movement, "rideSummonMs", "doctrine.movement", D.movement.rideSummonMs),
      rideWaitMs: num(movement, "rideWaitMs", "doctrine.movement", D.movement.rideWaitMs),
    },
    team: {
      doorClaimTtlMs: num(teamDoc, "doorClaimTtlMs", "doctrine.team", D.team.doorClaimTtlMs),
      doneClaimTtlMs: num(teamDoc, "doneClaimTtlMs", "doctrine.team", D.team.doneClaimTtlMs),
    },
    tactics: {
      minM: num(tactics, "minM", "doctrine.tactics", D.tactics.minM),
      maxM: num(tactics, "maxM", "doctrine.tactics", D.tactics.maxM),
      suppressSeconds: num(tactics, "suppressSeconds", "doctrine.tactics", D.tactics.suppressSeconds),
      overwatchLosM: num(tactics, "overwatchLosM", "doctrine.tactics", D.tactics.overwatchLosM),
      sectorCount: num(tactics, "sectorCount", "doctrine.tactics", D.tactics.sectorCount),
      formationSpacingM: num(tactics, "formationSpacingM", "doctrine.tactics", D.tactics.formationSpacingM),
      flankWeight: num(tactics, "flankWeight", "doctrine.tactics", D.tactics.flankWeight),
      spreadWeight: num(tactics, "spreadWeight", "doctrine.tactics", D.tactics.spreadWeight),
      moveWeight: num(tactics, "moveWeight", "doctrine.tactics", D.tactics.moveWeight),
      nextFireMs: num(tactics, "nextFireMs", "doctrine.tactics", D.tactics.nextFireMs),
      hurtWindowMs: num(tactics, "hurtWindowMs", "doctrine.tactics", D.tactics.hurtWindowMs),
      standoffLogMs: num(tactics, "standoffLogMs", "doctrine.tactics", D.tactics.standoffLogMs),
      coverM: num(tactics, "coverM", "doctrine.tactics", D.tactics.coverM),
    },
    nav: {
      neighborDistM: num(nav, "neighborDistM", "doctrine.nav", D.nav.neighborDistM),
      timeHorizonS: num(nav, "timeHorizonS", "doctrine.nav", D.nav.timeHorizonS),
      portalZoneM: num(nav, "portalZoneM", "doctrine.nav", D.nav.portalZoneM),
      portalSpeedScale: num(nav, "portalSpeedScale", "doctrine.nav", D.nav.portalSpeedScale),
      stuckTicks: num(nav, "stuckTicks", "doctrine.nav", D.nav.stuckTicks),
      creepFloor: num(nav, "creepFloor", "doctrine.nav", D.nav.creepFloor),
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

/** One brain file's resolution: the typed brain, the `extends` chain and its hash. */
export type BrainResolution = { brain: BrainFile; sources: string[]; hash: string };

/**
 * Canonical JSON: sorted object keys, no whitespace. The parity/GA identity of a
 * resolved brain is this text, not the file set that produced it.
 * @invariant Two resolutions that differ only in key order hash the same
 *            (test: golden_snapshots_resolve_byte_equal).
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function isObj(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The whitelisted expression ops — an object using them is replaced whole, never patched. */
const EXPR_OPS = new Set(["var", "==", "!=", "<", "<=", ">", ">=", "and", "or", "!", "if", "+", "-", "*", "/", "min", "max"]);

function isExpr(value: Record<string, unknown>): boolean {
  const keys = Object.keys(value);
  return keys.length === 1 && EXPR_OPS.has(keys[0]!);
}

/** `policy.actions`/`policy.goals`: replace by id, append new after the base, base order kept. */
function mergeById(base: readonly unknown[], over: readonly unknown[]): unknown[] {
  const out = base.map((row) => row);
  for (const row of over) {
    const id = isObj(row) && typeof row.id === "string" ? row.id : undefined;
    const at = id === undefined ? -1 : out.findIndex((b) => isObj(b) && b.id === id);
    if (at >= 0) out[at] = row;
    else out.push(row);
  }
  return out;
}

/**
 * Merge one raw brain object over another per the research §3 rules.
 * @post Objects deep-merge; scalars/booleans/strings replace; `null` deletes a
 *       map key; plain arrays replace; expression objects replace whole;
 *       `policy.actions`/`goals` merge by id; params/facts/orders merge as maps.
 */
function mergeBrainObjects(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) {
    if (value === null) {
      delete out[key];
      continue;
    }
    const prev = out[key];
    if (Array.isArray(prev) && Array.isArray(value) && (key === "actions" || key === "goals")) {
      out[key] = mergeById(prev, value);
    } else if (isObj(prev) && isObj(value) && !isExpr(prev) && !isExpr(value)) {
      out[key] = mergeBrainObjects(prev, value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** Read one raw brain file (no resolution) and check its own top-level keys. */
function readBrainRaw(path: string): Record<string, unknown> {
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
  // `only` prefixes `brain `: the path is the file itself, not a JSON sub-path.
  only(obj, ["v", "id", "role", "risk", "doctrine", "policy", "extends"], path);
  return obj;
}

/**
 * Resolve one brain file: `extends` (string or list, later wins), the merge
 * rules, the chain and the canonical hash.
 * @pre `extends` names at most 5 ancestors; no cycles.
 * @post The resolved object has no `extends`; a missing ancestor or a cycle
 *       throws naming the chain; `sources` is base-first, the file last.
 * @why Resolution happens at load (one code path, no build-order surprise); the
 *      hash makes a GA score comparable only across identical resolved brains.
 */
function resolveRaw(path: string, chain: readonly string[]): { raw: Record<string, unknown>; sources: string[] } {
  if (chain.length > 5) throw new Error(`brain ${path}: extends depth > 5 (${[...chain, path].join(" -> ")})`);
  if (chain.includes(path)) throw new Error(`brain ${path}: extends cycle (${[...chain, path].join(" -> ")})`);
  const raw = readBrainRaw(path);
  const ext = raw.extends;
  let sources: string[] = [];
  let merged: Record<string, unknown> = {};
  if (ext !== undefined) {
    const list = typeof ext === "string" ? [ext] : Array.isArray(ext) ? ext.map(String) : null;
    if (list === null || list.length === 0) throw new Error(`brain ${path}: extends must be a non-empty string or list`);
    for (const rel of list) {
      const child = join(dirname(path), rel);
      const resolvedBase = resolveRaw(child, [...chain, path]);
      merged = mergeBrainObjects(merged, resolvedBase.raw);
      sources.push(...resolvedBase.sources);
    }
  }
  sources.push(path);
  const { extends: _drop, ...own } = raw;
  merged = mergeBrainObjects(merged, own);
  return { raw: merged, sources };
}

/**
 * Resolve one brain file to its typed brain, source chain and canonical hash.
 * @post A wrong `v`, an unknown key, a wrong-typed doctrine value or a `policy`
 *       key throws with the file, the ancestor chain and the JSON path.
 * @invariant The resolved brain carries no `extends`
 *            (test: resolve_extends_merges_base_then_overlay).
 */
export function resolveBrainFile(path: string): BrainResolution {
  const { raw: merged, sources } = resolveRaw(path, []);
  if (merged.v !== 1) throw new Error(`brain ${path}: v must be 1, got ${JSON.stringify(merged.v)}`);
  const id = typeof merged.id === "string" && merged.id.length > 0 ? merged.id : "brain";
  let doctrine: BrainDoctrine;
  let policy: BrainPolicy | undefined;
  try {
    doctrine = mergeDoctrine(merged.doctrine);
    policy = merged.policy === undefined ? undefined : mergePolicy(merged.policy);
  } catch (err) {
    // Name the chain so an overlay's bad leaf is traceable to its source.
    throw new Error(`brain ${path} (via ${sources.slice(0, -1).join(",") || "-"}): ${err instanceof Error ? err.message.replace(/^brain /, "") : String(err)}`);
  }
  const brain: BrainFile = {
    v: 1,
    id,
    ...(typeof merged.role === "string" ? { role: merged.role } : {}),
    ...(typeof merged.risk === "string" ? { risk: merged.risk } : {}),
    doctrine,
    ...(policy ? { policy } : {}),
  };
  const hash = createHash("sha256").update(canonicalJson(brain)).digest("hex");
  return { brain, sources, hash };
}

/**
 * Load and validate one brain file.
 * @post A JSON syntax error, a wrong `v`, an unknown key, a wrong-typed doctrine
 *       value or a `policy` key throws with the file and JSON paths.
 * @why The CLI resolves `--brain` once, before the session's first brain call; a
 *      malformed file must fail the run it was meant to tune.
 */
export function loadBrain(path: string, log?: (line: string) => void): BrainFile {
  const resolved = resolveBrainFile(path);
  const { brain } = resolved;
  const chain = resolved.sources.map((s) => s.replace(/^brains\//, "")).join(",");
  log?.(`BRAIN brain=${brain.id}${brain.role === undefined ? "" : ` role=${brain.role}`}${brain.risk === undefined ? "" : ` risk=${brain.risk}`} path=${path} sources=${chain} resolved=${resolved.hash.slice(0, 12)}`);
  log?.(`BRAIN doctrine=${JSON.stringify(brain.doctrine)}`);
  if (brain.policy) log?.(`BRAIN policy params=${Object.keys(brain.policy.params).length} facts=${Object.keys(brain.policy.facts).length} actions=${brain.policy.actions.length} goals=${brain.policy.goals.map((g) => g.id).join(",")}`);
  return brain;
}

// ---------------------------------------------------------------------------
// P1 — the policy tier: params, facts, action templates, goals and orders.
// The whitelist is the contract (§5): `var, ==, !=, <, <=, >, >=, and, or, !,
// if, +, -, *, /, min, max`. No function call, no loop, no mutation.
// ---------------------------------------------------------------------------

/** One whitelisted expression: a literal, or `{op: args}` with exactly one op. */
export type PolicyExpr = boolean | number | string | { [op: string]: PolicyExpr | PolicyExpr[] };

/** A template action: code enumerates the binding, the JSON supplies the numbers. */
export type PolicyAction = {
  id: string;
  exec: string;
  bind: string;
  pre?: Record<string, boolean | string>;
  eff?: Record<string, boolean | string>;
  cost: PolicyExpr;
  when?: PolicyExpr;
};

/** One goal row: want is fixed, the priority is an expression of the live state. */
export type PolicyGoal = {
  id: string;
  want: Record<string, boolean | string>;
  priority: PolicyExpr;
  /** `mission`: substitute the caller's goal (the assault fix-point lives in code). */
  insert?: "mission";
  unless?: PolicyExpr;
};

/** An operator verb goal (`assault`/`heal`/`regroup`): id/want with `$vars`. */
export type PolicyOrder = { id: string; want: Record<string, boolean | string>; priority: number };

/** The policy tier of one brain file. */
export type BrainPolicy = {
  params: Record<string, number>;
  facts: Record<string, PolicyExpr>;
  actions: PolicyAction[];
  goals: PolicyGoal[];
  orders: Record<string, PolicyOrder>;
};

/** The executor kinds a policy action may name (the brain's STEP_BINDERS). */
export const POLICY_EXECUTORS = [
  "goTo", "standAt", "ride", "rideTo", "goToDoor", "unlock", "pickup",
  "seekHealth", "reload", "takeCover", "retreat", "returnFire",
] as const;

/** The binding slots the grounding code implements (code enumerates, JSON names). */
export const POLICY_BINDINGS = ["healthCrate", "ammoCrate", "threat", "threatOrdered", "named", "cover", "retreat"] as const;

/** The observation vars a policy expression may read (the observation contract). */
export const POLICY_OBSERVATIONS = [
  "hp", "sinceHitMs", "threats8", "threats12", "threatVisible", "threatD", "threatGone",
  "targetPresent", "targetLos", "targetDead", "namedPresent", "namedIsThreat",
  "missionAssault", "missionPriority", "missionDead", "missionId", "targetIsThreat",
  "weapon", "ammo", "healthCrate", "healthReachable", "inCover", "routeM",
] as const;

const MAX_DEPTH = 8;
const MAX_NODES = 64;
const NUMERIC_OPS = new Set(["+", "-", "*", "/", "min", "max"]);
const BOOLEAN_OPS = new Set(["and", "or", "!"]);
const COMPARE_OPS = new Set(["==", "!=", "<", "<=", ">", ">="]);
const ALL_OPS = new Set(["var", "if", ...NUMERIC_OPS, ...BOOLEAN_OPS, ...COMPARE_OPS]);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function lookup(env: Record<string, unknown>, name: string): unknown {
  let cur: unknown = env;
  for (const part of name.split(".")) {
    if (!isObject(cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

/**
 * Evaluate one validated expression.
 * @pre The expression passed `checkExpr` at load; a runtime failure here is a bug
 *      (the planner would call it), so it throws with the offending op.
 * @why A pure tree-walk over the validated AST (no eval/Function, no loop op):
 *      the policy is checked once per load, then its priorities/costs run inside
 *      the planner's heuristic, where parsing JSON or compiling code would be a
 *      per-tick cost.
 */
export function evaluate(expr: PolicyExpr, env: Record<string, unknown>): unknown {
  if (typeof expr !== "object" || expr === null) return expr;
  const ops = Object.keys(expr);
  if (ops.length !== 1) throw new Error(`policy expression must have one operator, got ${ops.length}`);
  const op = ops[0]!;
  const raw = (expr as Record<string, unknown>)[op];
  const args = Array.isArray(raw) ? (raw as PolicyExpr[]) : [raw as PolicyExpr];
  const val = (e: PolicyExpr): unknown => evaluate(e, env);
  const num = (e: PolicyExpr): number => {
    const v = val(e);
    // Literals are validated finite at load; an observation may be Infinity
    // (`sinceHitMs` with no hit yet, `routeM` for an unreachable point) and the
    // cost arithmetic must carry it exactly as the old code did.
    if (typeof v !== "number") throw new Error(`policy ${op}: expected a number, got ${JSON.stringify(v)}`);
    return v;
  };
  const bool = (e: PolicyExpr): boolean => val(e) === true;
  switch (op) {
    case "var":
      if (typeof raw !== "string") throw new Error("policy var: name expected");
      return lookup(env, raw);
    case "!":
      return !bool(args[0]!);
    case "and":
      return args.every(bool);
    case "or":
      return args.some(bool);
    case "if":
      return bool(args[0]!) ? val(args[1]!) : val(args[2]!);
    case "==":
      return val(args[0]!) === val(args[1]!);
    case "!=":
      return val(args[0]!) !== val(args[1]!);
    case "<":
      return num(args[0]!) < num(args[1]!);
    case "<=":
      return num(args[0]!) <= num(args[1]!);
    case ">":
      return num(args[0]!) > num(args[1]!);
    case ">=":
      return num(args[0]!) >= num(args[1]!);
    case "+":
      return args.reduce<number>((acc, e) => acc + num(e), 0);
    case "-":
      return args.length === 1 ? -num(args[0]!) : args.slice(1).reduce<number>((acc, e) => acc - num(e), num(args[0]!));
    case "*":
      return args.reduce<number>((acc, e) => acc * num(e), 1);
    case "/": {
      let acc = num(args[0]!);
      for (const e of args.slice(1)) acc /= num(e);
      return acc;
    }
    case "min":
      return Math.min(...args.map(num));
    case "max":
      return Math.max(...args.map(num));
    default:
      throw new Error(`policy: unknown operator "${op}"`);
  }
}

type ExprType = "bool" | "number" | "any";

/**
 * Validate one expression at load: whitelist, depth, node count, finite literals,
 * known vars, and operand types the evaluator relies on.
 * @post Throws with `brain <path>` for every rejection; returns the expression type.
 */
function checkExpr(
  raw: unknown,
  path: string,
  scope: { params: ReadonlySet<string>; facts: ReadonlySet<string>; allowSlots: boolean },
  depth = 0,
  counter = { nodes: 0 },
): ExprType {
  counter.nodes += 1;
  if (counter.nodes > MAX_NODES) throw new Error(`brain ${path}: expression exceeds ${MAX_NODES} nodes`);
  if (depth > MAX_DEPTH) throw new Error(`brain ${path}: expression depth exceeds ${MAX_DEPTH}`);
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) throw new Error(`brain ${path}: non-finite literal ${raw}`);
    return "number";
  }
  if (typeof raw === "boolean") return "bool";
  if (typeof raw === "string") {
    if (scope.allowSlots && raw.startsWith("$")) return "any";
    throw new Error(`brain ${path}: bare string ${JSON.stringify(raw)} (only "$slot" refs are allowed)`);
  }
  if (!isObject(raw)) throw new Error(`brain ${path}: expected an expression, got ${JSON.stringify(raw)}`);
  const ops = Object.keys(raw);
  if (ops.length !== 1) throw new Error(`brain ${path}: one operator per expression, got ${ops.length}`);
  const op = ops[0]!;
  if (!ALL_OPS.has(op)) throw new Error(`brain ${path}: unknown operator "${op}"`);
  const argRaw = raw[op];
  const args = Array.isArray(argRaw) ? argRaw : [argRaw];
  const check = (e: unknown, d: number): ExprType => checkExpr(e, path, scope, d, counter);
  if (op === "var") {
    if (typeof argRaw !== "string") throw new Error(`brain ${path}: var needs a name`);
    if (argRaw.startsWith("p.")) {
      if (!scope.params.has(argRaw.slice(2))) throw new Error(`brain ${path}: unknown param "${argRaw}"`);
      return "number";
    }
    if (scope.facts.has(argRaw)) return "bool";
    if ((POLICY_OBSERVATIONS as readonly string[]).includes(argRaw)) {
      if (["hp", "sinceHitMs", "threats8", "threats12", "threatD", "missionPriority", "routeM"].includes(argRaw)) return "number";
      return argRaw === "missionId" ? "any" : "bool";
    }
    throw new Error(`brain ${path}: unknown var "${argRaw}" (namespace: p.<param>, a fact, or POLICY_OBSERVATIONS)`);
  }
  if (op === "if") {
    if (args.length !== 3) throw new Error(`brain ${path}: if needs 3 args`);
    const cond = check(args[0], depth + 1);
    if (cond !== "bool") throw new Error(`brain ${path}: if condition must be a boolean`);
    check(args[1], depth + 1);
    check(args[2], depth + 1);
    return "any";
  }
  if (BOOLEAN_OPS.has(op)) {
    for (const e of args) if (check(e, depth + 1) !== "bool") throw new Error(`brain ${path}: ${op} operands must be booleans`);
    return "bool";
  }
  if (NUMERIC_OPS.has(op)) {
    // "any" comes from `if` (both branches checked); a bool operand is the error.
    for (const e of args) if (check(e, depth + 1) === "bool") throw new Error(`brain ${path}: ${op} operands must be numbers`);
    return "number";
  }
  if (COMPARE_OPS.has(op)) {
    if (args.length !== 2) throw new Error(`brain ${path}: ${op} needs 2 args`);
    const literal = (e: unknown): ExprType => (typeof e === "string" ? "any" : check(e, depth + 1));
    const a = literal(args[0]);
    const b = literal(args[1]);
    if ((a === "number" && b === "bool") || (a === "bool" && b === "number")) throw new Error(`brain ${path}: ${op} compares a number with a boolean`);
    return "bool";
  }
  throw new Error(`brain ${path}: unknown operator "${op}"`);
}

function checkNumber(raw: unknown, path: string, scope: Parameters<typeof checkExpr>[2]): void {
  // `if` is statically "any": both branches are checked, so bool here is the
  // only impossible shape for a value expression.
  if (checkExpr(raw, path, scope) === "bool") throw new Error(`brain ${path}: expected a number expression`);
}

/**
 * Merge and validate one `policy` object against the core fact set and the
 * executors/bindings the grounding code implements.
 * @post Throws with the JSON path on an unknown key/op/var/exec/bind, a depth or
 *       node overflow, a non-finite literal, or a goal fact no action produces.
 */
export function mergePolicy(raw: unknown): BrainPolicy {
  const pol = section(raw, "policy");
  only(pol, ["params", "facts", "actions", "goals", "orders"], "policy");
  const paramsRaw = section(pol.params, "policy.params");
  const params: Record<string, number> = {};
  for (const [key, value] of Object.entries(paramsRaw)) {
    if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`brain policy.params.${key}: expected a finite number`);
    params[key] = value;
  }
  const facts: Record<string, PolicyExpr> = {};
  const factNames = new Set<string>();
  const scopeFacts = (): ReadonlySet<string> => factNames;
  const scope = { params: new Set(Object.keys(params)), facts: new Set(factNames), allowSlots: false };
  const factsRaw = section(pol.facts, "policy.facts");
  for (const [name, expr] of Object.entries(factsRaw)) {
    const sc = { ...scope, facts: scopeFacts() };
    if (checkExpr(expr, `policy.facts.${name}`, sc) !== "bool") throw new Error(`brain policy.facts.${name}: a fact must be a boolean expression`);
    facts[name] = expr as PolicyExpr;
    factNames.add(name);
  }
  // Cost/priority/when expressions may read the facts, so they get the final set.
  const fullScope = { params: scope.params, facts: new Set(factNames), allowSlots: false };
  const coreFacts = new Set<string>([...factNames, HAS_WEAPON, HAS_AMMO, AT]);
  const effFacts = new Set<string>(factNames);
  const actionsRaw = pol.actions;
  if (!Array.isArray(actionsRaw)) throw new Error("brain policy.actions: expected an array");
  const actions: PolicyAction[] = [];
  actionsRaw.forEach((row, i) => {
    const path = `policy.actions[${i}]`;
    const a = section(row, path);
    only(a, ["id", "exec", "bind", "pre", "eff", "cost", "when"], path);
    if (typeof a.id !== "string" || a.id.length === 0) throw new Error(`brain ${path}.id: expected a name`);
    if (typeof a.exec !== "string" || !(POLICY_EXECUTORS as readonly string[]).includes(a.exec)) {
      throw new Error(`brain ${path}.exec: unknown executor ${JSON.stringify(a.exec)}`);
    }
    if (typeof a.bind !== "string" || !(POLICY_BINDINGS as readonly string[]).includes(a.bind)) {
      throw new Error(`brain ${path}.bind: unknown binding ${JSON.stringify(a.bind)}`);
    }
    const slot = { ...fullScope, allowSlots: true };
    const pre = section(a.pre, `${path}.pre`);
    for (const [key, value] of Object.entries(pre)) {
      const expect = key === "avail" ? "any" : "bool";
      const t = checkExpr(value, `${path}.pre.${key}`, slot);
      if (expect === "bool" && t !== "bool" && !(typeof value === "string" && value.startsWith("$"))) {
        throw new Error(`brain ${path}.pre.${key}: expected a boolean or "$slot"`);
      }
      void t;
    }
    const eff = section(a.eff, `${path}.eff`);
    for (const [key, value] of Object.entries(eff)) {
      checkExpr(value, `${path}.eff.${key}`, slot);
      if (key === "used") continue;
      if (key === "avail") continue;
      effFacts.add(key);
    }
    checkNumber(a.cost, `${path}.cost`, fullScope);
    if (a.when !== undefined && checkExpr(a.when, `${path}.when`, fullScope) !== "bool") throw new Error(`brain ${path}.when: expected a boolean expression`);
    actions.push({
      id: a.id,
      exec: a.exec,
      bind: a.bind,
      ...(a.pre === undefined ? {} : { pre: pre as Record<string, boolean | string> }),
      ...(a.eff === undefined ? {} : { eff: eff as Record<string, boolean | string> }),
      cost: a.cost as PolicyExpr,
      ...(a.when === undefined ? {} : { when: a.when as PolicyExpr }),
    });
  });
  const goalsRaw = pol.goals;
  if (!Array.isArray(goalsRaw)) throw new Error("brain policy.goals: expected an array");
  const goals: PolicyGoal[] = [];
  goalsRaw.forEach((row, i) => {
    const path = `policy.goals[${i}]`;
    const g = section(row, path);
    only(g, ["id", "want", "priority", "insert", "unless"], path);
    if (typeof g.id !== "string" || g.id.length === 0) throw new Error(`brain ${path}.id: expected a name`);
    const want = section(g.want, `${path}.want`);
    for (const [key, value] of Object.entries(want)) {
      if (value !== true) throw new Error(`brain ${path}.want.${key}: only true is allowed (a goal wants a fact)`);
      if (!coreFacts.has(key) && !effFacts.has(key)) throw new Error(`brain ${path}.want.${key}: no fact or effect produces it`);
    }
    checkNumber(g.priority, `${path}.priority`, fullScope);
    if (g.insert !== undefined && g.insert !== "mission") throw new Error(`brain ${path}.insert: only "mission"`);
    if (g.unless !== undefined && checkExpr(g.unless, `${path}.unless`, fullScope) !== "bool") throw new Error(`brain ${path}.unless: expected a boolean expression`);
    goals.push({
      id: g.id,
      want: want as Record<string, boolean | string>,
      priority: g.priority as PolicyExpr,
      ...(g.insert === undefined ? {} : { insert: g.insert }),
      ...(g.unless === undefined ? {} : { unless: g.unless as PolicyExpr }),
    });
  });
  const ordersRaw = section(pol.orders, "policy.orders");
  const orders: Record<string, PolicyOrder> = {};
  for (const [name, row] of Object.entries(ordersRaw)) {
    const path = `policy.orders.${name}`;
    const o = section(row, path);
    only(o, ["id", "want", "priority"], path);
    if (typeof o.id !== "string" || o.id.length === 0) throw new Error(`brain ${path}.id: expected a pattern`);
    const want = section(o.want, `${path}.want`);
    for (const [key, value] of Object.entries(want)) {
      if (typeof value !== "boolean" && typeof value !== "string") throw new Error(`brain ${path}.want.${key}: expected a boolean or "$slot"`);
    }
    if (typeof o.priority !== "number" || !Number.isFinite(o.priority)) throw new Error(`brain ${path}.priority: expected a finite number`);
    orders[name] = { id: o.id, want: want as Record<string, boolean | string>, priority: o.priority };
  }
  return { params, facts, actions, goals, orders };
}

// ---- the observation: the live values the policy expressions read ----------

/** One crate binding: id, place, straight-line distance (the route is per state). */
export type CrateObs = { id: string; place: string; straight: number; reachable?: boolean };

/** The bindings the grounding code enumerates for one plan build. */
export type PolicyObservation = {
  vars: Record<string, unknown>;
  healthCrates: CrateObs[];
  ammoCrates: CrateObs[];
  threat?: { id: number; x: number; y: number; z: number };
  named?: { id: number; x: number; y: number; z: number };
  cover?: { x: number; y: number; z: number; place: string };
  away?: { x: number; y: number; z: number; place: string };
};

/** The caller-owned hp clock: `at` is set when a health frame drops hp. */
export type HpClock = { hp: number; at: number };

/** 378: the door state signature for the dynamic-box + cover-point caches. */
export function doorSignature(session: BotSession): string {
  let key = "";
  for (const door of session.world.doors()) key += `${door.id}:${door.open ? 1 : 0}|`;
  return key;
}

const shutDoorBoxCache = new WeakMap<BotSession, { key: string; boxes: Array<{ minX: number; maxX: number; minY: number; maxY: number; minZ: number; maxZ: number }> }>();

/** The closed doors' world AABBs (the dynamic half of the server's DAG trace). */
export function shutDoorBoxes(session: BotSession): Array<{ minX: number; maxX: number; minY: number; maxY: number; minZ: number; maxZ: number }> {
  const key = doorSignature(session);
  const cached = shutDoorBoxCache.get(session);
  if (cached !== undefined && cached.key === key) return cached.boxes;
  const boxes = [];
  for (const door of session.world.doors()) {
    if (door.open) continue;
    const body = session.world.doorBody(door.id);
    if (!body) continue;
    // 422: the host collision leaf (the 421 shared doorLeafBox: yaw/hinge/sill y),
    // not the naive axis-aligned box (minY=0, no yaw/hinge). The doorSignature
    // cache above still invalidates on open/close.
    boxes.push(doorLeafBox(body));
  }
  shutDoorBoxCache.set(session, { key, boxes });
  return boxes;
}

/** Hostile pawns: the interim team rule (players friendly, NPCs enemy; `enemies` declares). */
export function hostiles(
  session: BotSession,
  enemies?: ReadonlySet<number>,
): Array<{ id: number; x: number; y: number; z: number }> {
  const players = session.world.playerIds?.() ?? new Set<number>();
  return session.world.others().filter((pawn) => {
    if (session.world.healthOf?.(pawn.id)?.dead === true) return false;
    if (players.has(pawn.id)) return enemies?.has(pawn.id) === true;
    return true;
  });
}

/** Hostiles inside `meters` with line of sight from the eye (the threat ring). */
export function threatCount(session: BotSession, meters: number, enemies?: ReadonlySet<number>): number {
  const self = session.world.self();
  if (!self) return 0;
  const boxes = session.world.aabbs ?? [];
  const dag = session.world.spatialDag();
  const dynamic = shutDoorBoxes(session);
  const los = (from: { x: number; y: number; z: number }, to: { x: number; y: number; z: number }): boolean => (
    dag ? hasLineOfSightDag(dag, from, to, dynamic) : hasLineOfSight(from, to, boxes)
  );
  const eye = { x: self.x, y: self.y + EYE_HEIGHT, z: self.z };
  let n = 0;
  for (const pawn of hostiles(session, enemies)) {
    if (Math.hypot(pawn.x - self.x, pawn.z - self.z) > meters) continue;
    if (!los(eye, { x: pawn.x, y: pawn.y + EYE_HEIGHT, z: pawn.z })) continue;
    n += 1;
  }
  return n;
}

/** The nearest hostile with line of sight from the eye, inside `meters`. */
export function visibleThreat(
  session: BotSession,
  enemies?: ReadonlySet<number>,
  meters = 30,
): { id: number; x: number; y: number; z: number } | undefined {
  const self = session.world.self();
  const boxes = session.world.aabbs ?? [];
  if (!self) return undefined;
  const dag = session.world.spatialDag();
  const dynamic = shutDoorBoxes(session);
  const los = (from: { x: number; y: number; z: number }, to: { x: number; y: number; z: number }): boolean => (
    dag ? hasLineOfSightDag(dag, from, to, dynamic) : hasLineOfSight(from, to, boxes)
  );
  const eye = { x: self.x, y: self.y + EYE_HEIGHT, z: self.z };
  let best: { id: number; x: number; y: number; z: number } | undefined;
  let bestD = meters;
  for (const pawn of hostiles(session, enemies)) {
    const d = Math.hypot(pawn.x - self.x, pawn.z - self.z);
    if (d > bestD) continue;
    const target = { x: pawn.x, y: pawn.y + EYE_HEIGHT, z: pawn.z };
    if (!los(eye, target)) continue;
    best = pawn;
    bestD = d;
  }
  return best;
}

/** The watch key for the visible threat: id + its 2 m-rounded pose. */
export function threatWatchKey(session: BotSession, enemies?: ReadonlySet<number>): string {
  const threat = visibleThreat(session, enemies);
  return threat ? `${threat.id}:${Math.round(threat.x / 2)}:${Math.round(threat.z / 2)}` : "-";
}

/** The last visible threat per session (the live `threatGone`). */
const lastThreatBySession = new WeakMap<BotSession, number>();

/**
 * 401: the policy's health-crate observation (top six available, route-ranked).
 * `reachable` is the same shared route check the seekHealth action's `at`
 * place uses; the action's binding availability is the healthCrates list.
 */
export function healthCrateState(
  session: BotSession,
  ctx?: BotCtx,
): { crates: CrateObs[]; count: number; reachable: boolean } {
  const crates = crateRowsFor(session, "health", ctx);
  return { crates, count: crates.length, reachable: crates.some((c) => c.reachable === true) };
}

function crateRowsFor(session: BotSession, kind: "health" | "ammo", ctx?: BotCtx): CrateObs[] {
  const self = session.world.self();
  const graph = session.world.sceneGraph();
  const available = new Set(session.world.pickups());
  const at = self ? session.world.placeOf(self)?.id ?? "" : "";
  const rows: CrateObs[] = session.world.pickupPlacements()
    .filter((item) => item.kind === kind && available.has(item.id))
    .map((item) => {
      const x = (item.minX + item.maxX) / 2;
      const z = (item.minZ + item.maxZ) / 2;
      const place = graph ? placeOfPickup(graph, item) : "";
      const straight = self ? Math.hypot(x - self.x, z - self.z) : 0;
      let d = straight;
      let reachable = true;
      if (self && place && ctx) {
        const route = ctx.routeCost(at, place, { at } as WorldState);
        d = Number.isFinite(route) ? route : straight + 10_000;
        reachable = Number.isFinite(route);
      }
      return { id: item.id, place, straight, reachable, d };
    })
    .sort((a, b) => a.d - b.d || (a.id < b.id ? -1 : 1))
    .slice(0, 6)
    .map(({ id, place, straight, reachable }) => ({ id, place, straight, reachable }));
  return rows;
}

/**
 * Observe one session for the policy: the vars, the crate bindings, and the
 * threat/target/cover/away poses.
 * @post Pure (one WeakMap write for `threatGone`); the crate routes are ranked by
 *       `ctx.routeCost` when `ctx` is given, straight-line otherwise.
 * @invariant The incoming laser fact sets vars.incoming; vars.underFire is the
 *            hp-drop window or an incoming bolt (test: tactics_observeCombat_incoming_and_underFire).
 */
export function observeCombat(
  session: BotSession,
  clock: HpClock,
  now: number,
  opts: { missionTarget?: number; enemies?: ReadonlySet<number>; ctx?: BotCtx },
): PolicyObservation {
  const self = session.world.self();
  const health = session.world.health?.();
  const hp = health?.hp ?? clock.hp;
  const boxes = session.world.aabbs ?? [];
  const eye = self ? { x: self.x, y: self.y + EYE_HEIGHT, z: self.z } : undefined;
  const graph = session.world.sceneGraph();
  const dag = session.world.spatialDag();
  const dynamic = shutDoorBoxes(session);
  const los = (from: { x: number; y: number; z: number }, to: { x: number; y: number; z: number }): boolean => (
    dag ? hasLineOfSightDag(dag, from, to, dynamic) : hasLineOfSight(from, to, boxes)
  );
  // 378: ONE all-hostile matrix per observation; the threat ring, the nearest
  // visible threat, inCover and targetLos all read the same pair LOS.
  const hostileRows = self === undefined
    ? []
    : hostiles(session, opts.enemies)
      .map((pawn) => ({
        pawn,
        d: Math.hypot(pawn.x - self.x, pawn.z - self.z),
        los: eye !== undefined && los(eye, { x: pawn.x, y: pawn.y + EYE_HEIGHT, z: pawn.z }),
      }))
      .sort((a, b) => a.d - b.d || a.pawn.id - b.pawn.id);
  const threats8 = hostileRows.filter((row) => row.d <= 8 && row.los).length;
  const threats12 = hostileRows.filter((row) => row.d <= 12 && row.los).length;
  const threat = hostileRows.find((row) => row.d <= 30 && row.los)?.pawn;
  const hostileLos = hostileRows.some((row) => row.los);
  const healthCrates: CrateObs[] = crateRowsFor(session, "health", opts.ctx);
  const ammoCrates: CrateObs[] = crateRowsFor(session, "ammo", opts.ctx);
  const missionPawn = opts.missionTarget !== undefined
    ? session.world.others().find((pawn) => pawn.id === opts.missionTarget)
    : undefined;
  const target = threat ?? missionPawn;
  const targetLos = !!(target && eye && (
    hostileRows.find((row) => row.pawn.id === target.id)?.los
    ?? los(eye, { x: target.x, y: target.y + EYE_HEIGHT, z: target.z })
  ));
  const targetDead = !!(target && session.world.healthOf?.(target.id)?.dead === true);
  const lastThreatId = lastThreatBySession.get(session);
  if (threat) lastThreatBySession.set(session, threat.id);
  const trackedThreatId = threat ? threat.id : lastThreatId;
  const threatGone = trackedThreatId !== undefined && !hostileRows.some((row) => row.pawn.id === trackedThreatId);
  // 384: the cover fact is the current nearest cover (the 379 behaviour); the
  // 380 stance must not replace it with a stale previous-target point.
  const cover = self && graph && threat ? nearestCoverPoint(session, threat, eye!, { x: threat.x, y: threat.y + EYE_HEIGHT, z: threat.z }, los) : undefined;
  // R5 314: the host's laser near-misses (the incoming fact); underFire = hp drop || incoming.
  const incoming = session.world.incoming?.(now);
  const away = self && graph && threat ? awayPoint(session, threat) : undefined;
  const placeOf = (p: { x: number; y: number; z: number }): string => (graph ? session.world.placeOf(p)?.id ?? "" : "");
  const named = opts.missionTarget !== undefined && opts.missionTarget !== threat?.id ? missionPawn : undefined;
  return {
    vars: {
      hp,
      sinceHitMs: now - clock.at,
      threats8,
      threats12,
      threatVisible: !!threat,
      threatD: threat && self ? Math.hypot(threat.x - self.x, threat.z - self.z) : Infinity,
      threatGone,
      targetPresent: !!target,
      targetLos,
      targetDead,
      namedPresent: named !== undefined,
      namedIsThreat: named !== undefined && named.id === threat?.id,
      missionAssault: false,
      missionPriority: 0,
      missionDead: false,
      missionId: "",
      weapon: (session.world.weapon() ?? "").length > 0,
      ammo: session.world.ammo() > 0,
      healthCrate: healthCrates.length > 0,
      healthReachable: healthCrates.some((c) => c.reachable === true),
      // 312: the cover fact was hardcoded false, so the JSON `cover` goal could
      // never be satisfied. The fact is: a nearby hostile's sight line to the
      // self is broken. (The proto required the self within 0.8 m of the nearest
      // sampled cover — a point ≥2 m away by construction — and used the *visible*
      // threat, whose LOS is clear by definition; either made it unfulfillable.)
      // 387: the user's rule — ANY opposing bot (the target included) with LOS
      // triggers the cover; inCover = no hostile LOS.
      inCover: !!(self && hostileRows.length > 0 && !hostileLos),
      incoming: incoming !== undefined,
      underFire: now - clock.at < 1_500 || incoming !== undefined,
    },
    healthCrates,
    ammoCrates,
    ...(threat ? { threat } : {}),
    ...(named ? { named } : {}),
    ...(cover ? { cover: { ...cover, place: placeOf(cover) } } : {}),
    ...(away ? { away: { ...away, place: placeOf(away) } } : {}),
  };
}

/** The nearest point that breaks the threat's sight line, sampled on the floor. */
/** 380: the persistent cover stance — the 379 target-selection cover point
 * carried across the runAttack targets and into the hunt/approach. */
export type CoverStance = { x: number; y: number; z: number; threatId: number; at: number };
const coverStanceBySession = new WeakMap<BotSession, CoverStance>();
/** The persistent 380 cover stance for a session, if one is set. */
export function coverStanceOf(session: BotSession): CoverStance | undefined { return coverStanceBySession.get(session); }
/** Set the persistent 380 cover stance for a session. */
export function setCoverStance(session: BotSession, stance: CoverStance): void { coverStanceBySession.set(session, stance); }

const nearestCoverCache = new WeakMap<BotSession, { key: string; point: { x: number; y: number; z: number } | undefined }>();

/**
 * The self-centric cover point (386): the nearest floor point within 12 m that
 * breaks the threat's sight line and whose capsule clears the walls/doors.
 * @why 386: exported so the runAttack reads the same self-centric cover as
 *      inCover/cover/takeCover, rather than a second point.
 * @post A sampled point inside the current place; undefined when none is found.
 * @invariant The cached point is keyed by the self/threat/eye poses and the
 *            door signature (the 388 holdable-cover check).
 */
export function nearestCoverPoint(
  session: BotSession,
  threat: { x: number; y: number; z: number },
  eye: { x: number; y: number; z: number },
  threatEye: { x: number; y: number; z: number },
  los: (from: { x: number; y: number; z: number }, to: { x: number; y: number; z: number }) => boolean,
): { x: number; y: number; z: number } | undefined {
  const self = session.world.self();
  if (!self) return undefined;
  const key = `${self.x},${self.y},${self.z}|${threat.x},${threat.y},${threat.z}|${eye.x},${eye.y},${eye.z}|${threatEye.x},${threatEye.y},${threatEye.z}|${doorSignature(session)}`;
  const cached = nearestCoverCache.get(session);
  if (cached !== undefined && cached.key === key) return cached.point;
  let best: { x: number; y: number; z: number } | undefined;
  let bestD = 12;
  for (let step = 0; step < 16; step += 1) {
    const angle = (step / 16) * Math.PI * 2;
    for (const dist of [2, 4, 6, 8, 10]) {
      const point = { x: self.x + Math.sin(angle) * dist, y: self.y, z: self.z + Math.cos(angle) * dist };
      const d = Math.hypot(point.x - self.x, point.z - self.z);
      if (d >= bestD) continue;
      if (!session.world.placeOf(point)) continue;
      // 388: holdable cover — reject a point whose capsule overlaps a wall/door box.
      // 452: the world AABBs carry optional minY/maxY; the cover box test needs the full box.
      const boxes = [...session.world.aabbs, ...shutDoorBoxes(session)] as Array<{ minX: number; maxX: number; minY: number; maxY: number; minZ: number; maxZ: number }>;
      if (boxes.some((box) => capsuleOverlapsAabb(point.x, point.y, point.z, session.world.pawnRadius, session.world.pawnHeight, box))) continue;
      if (los({ x: point.x, y: point.y + EYE_HEIGHT, z: point.z }, threatEye)) continue;
      best = point;
      bestD = d;
      break;
    }
  }
  nearestCoverCache.set(session, { key, point: best });
  return best;
}

/** A point twice as far from the threat as the bot is, clamped to this place. */
function awayPoint(session: BotSession, threat: { x: number; y: number; z: number }): { x: number; y: number; z: number } | undefined {
  const self = session.world.self();
  if (!self) return undefined;
  const dx = self.x - threat.x;
  const dz = self.z - threat.z;
  const d = Math.hypot(dx, dz);
  if (d < 0.1) return undefined;
  const point = { x: self.x + (dx / d) * 8, y: self.y, z: self.z + (dz / d) * 8 };
  return session.world.placeOf(point) ? point : { x: self.x + (dx / d) * 4, y: self.y, z: self.z + (dz / d) * 4 };
}

// ---- the grounding ---------------------------------------------------------

/** The env a fact expression sees: params, the observation vars, and prior facts. */
function baseEnv(policy: BrainPolicy, obs: PolicyObservation, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { p: policy.params, ...obs.vars, ...extra };
}

/** Evaluate the policy's facts in order; a fact may read the facts above it. */
export function policyFacts(policy: BrainPolicy, obs: PolicyObservation): Record<string, Fact> {
  const facts: Record<string, Fact> = {};
  const env: Record<string, unknown> = baseEnv(policy, obs);
  for (const [name, expr] of Object.entries(policy.facts)) {
    const value = evaluate(expr, env) === true;
    if (value) facts[name] = true;
    env[name] = value;
  }
  return facts;
}

/** One grounding of a binding: the entity, its executor id, and its route. */
type Grounding = {
  id: string;
  ref: Record<string, unknown>;
  place?: string;
  slot: "crate" | "strict" | "fire";
};

/** The grounded id spelling is the executor's contract; the JSON names the template. */
function groundingId(template: PolicyAction, g: Grounding): string {
  if (template.exec === "seekHealth") return `seekHealth:${g.id}`;
  if (template.exec === "reload") return `reload:${g.id}`;
  if (template.exec === "returnFire") return `returnFire:${g.id}`;
  if (template.exec === "takeCover") return `takeCover:${g.id}`;
  if (template.exec === "retreat") return `retreat:${g.id}`;
  return `${template.exec}:${g.id}`;
}

function groundings(template: PolicyAction, obs: PolicyObservation): Grounding[] {
  switch (template.bind) {
    case "healthCrate":
      return obs.healthCrates.map((c) => ({ id: c.id, ref: { id: c.id, crate: c.id, place: c.place }, place: c.place, slot: "crate" }));
    case "ammoCrate":
      return obs.ammoCrates.map((c) => ({ id: c.id, ref: { id: c.id, crate: c.id, place: c.place }, place: c.place, slot: "crate" }));
    case "threat":
    case "threatOrdered":
      return obs.threat ? [{ id: String(obs.threat.id), ref: { id: obs.threat.id, threat: obs.threat }, slot: "fire" }] : [];
    case "named":
      return obs.named ? [{ id: String(obs.named.id), ref: { id: obs.named.id, threat: obs.named }, slot: "fire" }] : [];
    case "cover": {
      if (!obs.cover) return [];
      const key = `${obs.cover.x.toFixed(1)},${obs.cover.z.toFixed(1)}`;
      return [{ id: key, ref: { id: key, point: obs.cover, place: obs.cover.place }, place: obs.cover.place, slot: "strict" }];
    }
    case "retreat": {
      if (!obs.away) return [];
      const key = `${obs.away.x.toFixed(1)},${obs.away.z.toFixed(1)}`;
      return [{ id: key, ref: { id: key, point: obs.away, place: obs.away.place }, place: obs.away.place, slot: "strict" }];
    }
    default:
      return [];
  }
}

const routeOf = (slot: Grounding["slot"], place: string | undefined, s: WorldState, ctx: BotCtx): number => {
  if (!place) return Infinity;
  const m = ctx.routeCost(String(s.at), place, s);
  if (slot === "crate") return Number.isFinite(m) && m >= 0 ? m : Infinity;
  return m > 0 && Number.isFinite(m) ? m : Infinity;
};

/**
 * Ground the policy's action templates against one observation.
 * @post The order is the template order, then each binding's own order (the
 *       combat vocabulary's exact action-set order); every action is fresh and
 *       the templates are never mutated; costs re-read the state.
 * @invariant Expanding the same policy + observation twice yields the same
 *            action ids and costs (test: policy_grounds_the_same_actions).
 */
export function policyActions(policy: BrainPolicy, obs: PolicyObservation, ctx: BotCtx, opts: { target?: number; onNote?: (line: string) => void } = {}): Action<BotCtx>[] {
  const actions: Action<BotCtx>[] = [];
  const targetIsThreat = opts.target !== undefined && opts.target === obs.threat?.id;
  for (const template of policy.actions) {
    if (template.when && evaluate(template.when, baseEnv(policy, obs, { targetIsThreat })) !== true) continue;
    for (const g of groundings(template, obs)) {
      const env = baseEnv(policy, obs, { ...g.ref });
      const pre: Record<string, Fact> = {};
      for (const [key, value] of Object.entries(template.pre ?? {})) {
        if (key === "avail") {
          const id = String(value).startsWith("$") ? String(g.ref[String(value).slice(1)]) : String(value);
          pre[availFact(id)] = true;
          continue;
        }
        pre[key] = typeof value === "string" && value.startsWith("$") ? (g.ref[value.slice(1)] as string) : value;
      }
      const eff: Record<string, Fact> = {};
      for (const [key, value] of Object.entries(template.eff ?? {})) {
        if (key === "used") {
          const id = String(value).startsWith("$") ? String(g.ref[String(value).slice(1)]) : String(value);
          eff[availFact(id)] = false;
          continue;
        }
        eff[key] = typeof value === "string" && value.startsWith("$") ? (g.ref[value.slice(1)] as string | number) : value;
      }
      const cost = (s: WorldState, c: BotCtx): number => {
        const routeM = routeOf(g.slot, g.place, s, c);
        return Number(evaluate(template.cost, { ...baseEnv(policy, obs), ...s, routeM, targetIsThreat }));
      };
      actions.push({
        id: groundingId(template, g),
        pre,
        eff,
        usable: (s, c) => (g.slot === "fire" ? true : Number.isFinite(routeOf(g.slot, g.place, s, c))),
        cost,
      });
    }
  }
  return actions;
}

/**
 * The policy ladder for one state: every goal row, with the caller's mission
 * substituted at the `insert: "mission"` row (the assault priority is 60).
 */
export function policyGoals(policy: BrainPolicy, state: WorldState, mission: Goal | undefined, obs: PolicyObservation): Goal[] {
  const goals: Goal[] = [];
  const env = baseEnv(policy, obs, { ...state });
  for (const row of policy.goals) {
    if (row.insert === "mission") {
      if (!mission) continue;
      if (row.unless && evaluate(row.unless, { ...env, missionId: mission.id }) === true) continue;
      goals.push({
        ...mission,
        priority: (s) => Number(evaluate(row.priority, { ...env, ...s, missionId: mission.id, missionPriority: mission.priority(s) })) || 0,
      });
      continue;
    }
    goals.push({ id: row.id, want: row.want, priority: (s) => Number(evaluate(row.priority, { ...env, ...s })) || 0 });
  }
  return goals;
}

/**
 * One operator verb goal (`assault`/`heal`/`regroup`) from the policy's `orders`.
 * @post The `$vars` in the id/want are substituted; an unknown name throws.
 */
export function policyOrder(policy: BrainPolicy, name: string, vars: Record<string, string | number> = {}): Goal {
  const row = policy.orders[name];
  if (!row) throw new Error(`brain policy.orders: no "${name}" order`);
  const sub = (value: unknown): unknown => {
    if (typeof value !== "string" || !value.startsWith("$")) return value;
    const key = value.slice(1);
    if (!(key in vars)) throw new Error(`brain policy.orders.${name}: missing $${key}`);
    return vars[key];
  };
  const want: Record<string, boolean | string | number> = {};
  for (const [key, value] of Object.entries(row.want)) want[key] = sub(value) as boolean | string | number;
  const id = row.id.replace(/\$(\w+)/g, (_m, key: string) => String(sub(`$${key}`)));
  return { id, want: want as WorldState, priority: () => row.priority };
}

/** The default brain file, relative to the process cwd. */
export const DEFAULT_BRAIN_PATH = "brains/soldier-default.json";

let cachedBrain: { path: string; file: BrainFile } | undefined;

/**
 * Resolve the brain file a host/driver runs when it passes no explicit brain.
 * @post One read per path per process; a missing or malformed file throws (P1:
 *       the combat vocabulary is the policy, so there is no silent default).
 */
export function resolveBrain(path = process.env.CE_BRAIN ?? DEFAULT_BRAIN_PATH, log?: (line: string) => void): BrainFile {
  if (cachedBrain?.path === path) return cachedBrain.file;
  const file = loadBrain(path, log);
  cachedBrain = { path, file };
  return file;
}

// ---------------------------------------------------------------------------
// P2 — selection: a role map (`brains/roles.json`) from role + risk to a brain.
// ---------------------------------------------------------------------------

/** One brain file's identity in the role map. */
export type RoleMapEntry = { path: string; role: string; risk: string };

/** The role map: brain ids to files, and each role's per-risk bundle. */
export type RoleMap = {
  v: 1;
  brains: Record<string, RoleMapEntry>;
  roles: Record<string, Record<string, string>>;
};

/**
 * Load and validate `brains/roles.json` (default `brains/roles.json`).
 * @post A role's bundle must name a brain in `brains`; a bad shape throws with
 *       the JSON path.
 */
export function loadRoles(path = "brains/roles.json"): RoleMap {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new Error(`roles ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`roles ${path}: invalid JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  const obj = section(parsed, "roles");
  if (obj.v !== 1) throw new Error(`roles ${path}: v must be 1`);
  const brainsRaw = section(obj.brains, "roles.brains");
  const brains: Record<string, RoleMapEntry> = {};
  for (const [id, row] of Object.entries(brainsRaw)) {
    const r = section(row, `roles.brains.${id}`);
    if (typeof r.path !== "string" || r.path.length === 0) throw new Error(`roles ${path}: roles.brains.${id}.path must be a file path`);
    if (typeof r.role !== "string" || r.role.length === 0) throw new Error(`roles ${path}: roles.brains.${id}.role must be a role`);
    if (typeof r.risk !== "string" || r.risk.length === 0) throw new Error(`roles ${path}: roles.brains.${id}.risk must be a risk level`);
    brains[id] = { path: r.path, role: r.role, risk: r.risk };
  }
  const rolesRaw = section(obj.roles, "roles.roles");
  const roles: Record<string, Record<string, string>> = {};
  for (const [role, row] of Object.entries(rolesRaw)) {
    const r = section(row, `roles.roles.${role}`);
    const bundles: Record<string, string> = {};
    for (const [risk, id] of Object.entries(r)) {
      if (typeof id !== "string") throw new Error(`roles ${path}: roles.roles.${role}.${risk} must be a brain id`);
      if (!brains[id]) throw new Error(`roles ${path}: roles.roles.${role}.${risk} names unknown brain "${id}"`);
      bundles[risk] = id;
    }
    roles[role] = bundles;
  }
  return { v: 1, brains, roles };
}

/** A resolved selection: the brain file plus the identity that chose it. */
export type BrainChoice = { id: string; path: string; role?: string; risk?: string; file: BrainFile };

/**
 * Resolve `--brain <file>` / `--brain-role+--risk` / the default file.
 * @post An explicit file wins; a role picks `roles[role][risk ?? "default"]`
 *       (falling back to `default`); an unknown role returns undefined so the
 *       caller can print `SELECT unknown=<role> no-brain` and start no session.
 * @why The role map is data, so a squad composition is a `brains/roles.json`
 *      edit; the caller logs `SELECT ... no-brain` before connecting.
 * @invariant An explicit file always wins over the role map, and a selected
 *            brain is the loaded object the session carries (test:
 *            role_map_resolves_and_refuses).
 */
export function resolveBrainChoice(
  spec: { file?: string; role?: string; risk?: string },
  log?: (line: string) => void,
): BrainChoice | undefined {
  if (spec.file !== undefined) {
    const file = loadBrain(spec.file, log);
    return { id: file.id, path: spec.file, ...(file.role === undefined ? {} : { role: file.role }), ...(file.risk === undefined ? {} : { risk: file.risk }), file };
  }
  if (spec.role !== undefined) {
    const map = loadRoles();
    const bundle = map.roles[spec.role];
    if (!bundle) return undefined;
    const id = bundle[spec.risk ?? "default"] ?? bundle.default;
    if (!id || !map.brains[id]) return undefined;
    const entry = map.brains[id];
    const file = loadBrain(entry.path, log);
    log?.(`SELECT role=${spec.role} risk=${spec.risk ?? "default"} → brain=${id}`);
    return { id, path: entry.path, role: entry.role, risk: entry.risk, file };
  }
  const file = loadBrain(DEFAULT_BRAIN_PATH, log);
  return { id: file.id, path: DEFAULT_BRAIN_PATH, file };
}
