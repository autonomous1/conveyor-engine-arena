/**
 * Task 505 — the host NPC's standalone goal set (wander/escape/evade/fightback)
 * and the old `WanderNav` random reachable target.
 *
 * The old host brain (`src/shared/bots/arbiter.ts` at `2ca483a^`) owned the four
 * goals with fixed priorities and latches; the old `WanderNav` sampled random
 * region centres/local points and accepted only routes through currently open
 * doors. This module re-expresses both for the bot-client proto: the judge is
 * the same algorithm, parameterised by the brain JSON's `policy.params`; the
 * target sampler is the same weighted region/local sampler with the open-only
 * route gate. No planner/goap change.
 */
// ARCHITECTURE: the NPC goal arbiter (the old judge with JSON-tunable priorities/latches) and the old
//   WanderNav target sampler (random region/local points, open-only route validation, flee targets).
// Wiring: brain.ts's `wander` mission builds the sense, calls `npcJudge`, and runs the selected goal
//   through runBrain/runAttack; the probe's synthetic parity check compares `npcJudge` with the shared
//   `judge` at the default tuning.
// Order: `npcTuning` reads the resolved policy params once; `npcJudge` mutates the caller's Mind
//   latches; the sampler reads the live scene graph/regions/doors and never plans or presses.
// Invariants: the default tuning equals the old arbiter constants/BOT_TUNING; the route gate treats
//   every non-open door as unusable (open-only, no press); a sampled goal is in a baked region of its
//   place and its capsule is clear.
import type { Gate } from "../../../../src/shared/nav/route.js";
import { planRoute } from "../../../../src/shared/nav/route.js";
import type { BakedRegionsFile } from "../../../../src/shared/nav/regions.js";
import { findRegionPath, regionsOf } from "../../../../src/shared/nav/regions.js";
import { placeAt, type SceneGraph } from "../../../../src/shared/scene-graph.js";
import { hasLineOfSight } from "../../../../src/shared/hitscan.js";
import { hasLineOfSightDag } from "../../../../src/shared/hitscan.js";
import { EYE_HEIGHT } from "../../../../src/shared/look.js";
import {
  BOT_TUNING,
} from "../../../../src/shared/bots/bot-tuning.js";
import {
  DEFAULT_ARBITER_TUNING,
  ESCAPE_PRIORITY,
  EVADE_COOLDOWN_MS,
  EVADE_DWELL_MS,
  EVADE_HURT_PRIORITY,
  EVADE_UNDER_FIRE_PRIORITY,
  FIGHT_PRIORITY,
  HURT_MS,
  SAFE_DISTANCE_M,
  SAFE_HOLD_MS,
  SAFE_QUIET_MS,
  UNDER_FIRE_MS,
  WANDER_PRIORITY,
  resetMind,
  type Mind,
  type MindSense,
  type Verdict,
} from "../../../../src/shared/bots/arbiter.js";
import type { BotSession } from "../connection.js";
import type { BrainPolicy } from "../brain-json.js";
import { nearestCoverPoint, shutDoorBoxes } from "../brain-json.js";
import { planPointDag, standFree } from "./move.js";

/** The old `WanderNav` sampler constants not exported by the retired host module. */
const WANDER_LOCAL_M = 15;
const WANDER_SAMPLE_TRIES = 8;
/** The old WANDER_GOAL_TICKS/WANDER_RETRY_TICKS at 20 Hz (400/40 ticks). */
const WANDER_GOAL_MS = 20_000;
const WANDER_RETRY_MS = 2_000;
/** The old FLEE_TUNING.minRunM (the away-point fallback). */
const FLEE_MIN_RUN_M = 12;

/**
 * The NPC goal-set tunables. Every value is a `policy.params` number in
 * `brains/npc-default.json`; the defaults are the old arbiter/BOT_TUNING values
 * so a brain that omits a key is the old behaviour.
 */
export type NpcTuning = {
  wanderPriority: number;
  escapePriority: number;
  evadeHurtPriority: number;
  evadeUnderFirePriority: number;
  fightPriority: number;
  margin: number;
  fleeBelow: number;
  fightHysteresis: number;
  fightDwellMs: number;
  hurtMs: number;
  underFireMs: number;
  safeQuietMs: number;
  safeHoldMs: number;
  evadeDwellMs: number;
  evadeCooldownMs: number;
  safeDistanceM: number;
  trappedMs: number;
  respawnMs: number;
  outsideWedgedMs: number;
  coverBonus: number;
  wanderLocalM: number;
  wanderSampleTries: number;
  wanderGoalMs: number;
  wanderRetryMs: number;
  fleeMinRunM: number;
};

/** The default tuning: exactly the old arbiter's constants. */
export const NPC_TUNING_DEFAULTS: Readonly<NpcTuning> = Object.freeze({
  wanderPriority: WANDER_PRIORITY,
  escapePriority: ESCAPE_PRIORITY,
  evadeHurtPriority: EVADE_HURT_PRIORITY,
  evadeUnderFirePriority: EVADE_UNDER_FIRE_PRIORITY,
  fightPriority: FIGHT_PRIORITY,
  margin: BOT_TUNING.margin,
  fleeBelow: BOT_TUNING.fleeBelow,
  fightHysteresis: BOT_TUNING.fightHysteresis,
  fightDwellMs: BOT_TUNING.fightDwellMs,
  hurtMs: HURT_MS,
  underFireMs: UNDER_FIRE_MS,
  safeQuietMs: SAFE_QUIET_MS,
  safeHoldMs: SAFE_HOLD_MS,
  evadeDwellMs: EVADE_DWELL_MS,
  evadeCooldownMs: EVADE_COOLDOWN_MS,
  safeDistanceM: SAFE_DISTANCE_M,
  trappedMs: DEFAULT_ARBITER_TUNING.trappedMs,
  respawnMs: DEFAULT_ARBITER_TUNING.respawnMs,
  outsideWedgedMs: DEFAULT_ARBITER_TUNING.outsideWedgedMs,
  coverBonus: 1,
  wanderLocalM: WANDER_LOCAL_M,
  wanderSampleTries: WANDER_SAMPLE_TRIES,
  wanderGoalMs: WANDER_GOAL_MS,
  wanderRetryMs: WANDER_RETRY_MS,
  fleeMinRunM: FLEE_MIN_RUN_M,
});

/** The `policy.params` key for each tuning field. */
const PARAM_KEYS: Record<keyof NpcTuning, string> = {
  wanderPriority: "npcWanderPriority",
  escapePriority: "npcEscapePriority",
  evadeHurtPriority: "npcEvadeHurtPriority",
  evadeUnderFirePriority: "npcEvadeUnderFirePriority",
  fightPriority: "npcFightPriority",
  margin: "npcMargin",
  fleeBelow: "npcFleeBelow",
  fightHysteresis: "npcFightHysteresis",
  fightDwellMs: "npcFightDwellMs",
  hurtMs: "npcHurtMs",
  underFireMs: "npcUnderFireMs",
  safeQuietMs: "npcSafeQuietMs",
  safeHoldMs: "npcSafeHoldMs",
  evadeDwellMs: "npcEvadeDwellMs",
  evadeCooldownMs: "npcEvadeCooldownMs",
  safeDistanceM: "npcSafeDistanceM",
  trappedMs: "npcTrappedMs",
  respawnMs: "npcRespawnMs",
  outsideWedgedMs: "npcOutsideWedgedMs",
  coverBonus: "npcCoverBonus",
  wanderLocalM: "npcWanderLocalM",
  wanderSampleTries: "npcWanderSampleTries",
  wanderGoalMs: "npcWanderGoalMs",
  wanderRetryMs: "npcWanderRetryMs",
  fleeMinRunM: "npcFleeMinRunM",
};

/** Read the NPC tunables from the resolved brain policy's params. */
export function npcTuning(policy: BrainPolicy | undefined): NpcTuning {
  const params = policy?.params ?? {};
  const out = { ...NPC_TUNING_DEFAULTS };
  for (const key of Object.keys(PARAM_KEYS) as Array<keyof NpcTuning>) {
    const value = params[PARAM_KEYS[key]];
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
  }
  return out;
}

/** The old `judge`, with the priorities/latches read from `tuning`. */
export function npcJudge(
  mind: Mind,
  sense: MindSense,
  now: number,
  tuning: NpcTuning = NPC_TUNING_DEFAULTS,
): Verdict {
  if (!sense.alive) {
    resetMind(mind);
    return { goal: "wander", priority: tuning.wanderPriority, trapped: false, escapeMs: 0, respawn: false };
  }
  const base = escapeVerdict(mind, sense, now, tuning);
  const evade = evadeVerdict(mind, sense, now, tuning);
  const fight = fightVerdict(mind, sense, now, tuning);
  // Evade under fire is 9.5. That does not clear FightBack: the margin is 1.
  // Low hp, a dead target, and a lost grudge clear the latch themselves.
  if (fight !== undefined && (evade === undefined || evade < fight + tuning.margin)) {
    return { goal: "fightback", priority: fight, trapped: base.trapped, escapeMs: base.escapeMs, respawn: base.respawn };
  }
  if (!evade) return base;
  return { goal: "evade", priority: evade, trapped: base.trapped, escapeMs: base.escapeMs, respawn: base.respawn };
}

function fightVerdict(mind: Mind, sense: MindSense, now: number, tuning: NpcTuning): number | undefined {
  const fight = sense.fight;
  const armed = sense.armed === true;
  const hpFrac = sense.hpFrac ?? 1;
  const cornered = mind.cornered === true;
  const fightPreferred = cornered || (armed && hpFrac > tuning.fleeBelow);
  const giveUp = !cornered && hpFrac <= tuning.fleeBelow - tuning.fightHysteresis;
  const dead = fight?.neutralized === true;
  const lost = fight?.lost === true;
  const forgotten = fight?.forgotten === true;
  const wanted =
    fight?.threat === true &&
    armed &&
    fight.engageable === true &&
    fightPreferred &&
    !dead &&
    !lost &&
    !forgotten &&
    !giveUp;
  if (mind.fightSince !== undefined) {
    const dwellOk = now - mind.fightSince >= tuning.fightDwellMs;
    const end = dead || lost || forgotten || giveUp || fight === undefined;
    if (end && (dead || giveUp || dwellOk || fight === undefined)) mind.fightSince = undefined;
  }
  if (mind.fightSince === undefined && wanted) mind.fightSince = now;
  if (mind.fightSince === undefined) return undefined;
  return tuning.fightPriority;
}

function escapeVerdict(mind: Mind, sense: MindSense, now: number, tuning: NpcTuning): Verdict {
  const out = sense.place === "outside";
  const noRoute = sense.place !== undefined && !out && sense.routeOut !== undefined && !sense.routeOut.open;
  if (!noRoute) {
    mind.noRouteSince = undefined;
    mind.noRoutePlace = undefined;
  } else if (mind.noRouteSince === undefined || mind.noRoutePlace !== sense.place) {
    mind.noRouteSince = now;
    mind.noRoutePlace = sense.place;
  }
  if (out) {
    mind.escapeSince = undefined;
    return {
      goal: "wander",
      priority: tuning.wanderPriority,
      trapped: false,
      escapeMs: 0,
      respawn: sense.msNoProgress >= tuning.outsideWedgedMs,
    };
  }
  const wedged = sense.msNoProgress >= tuning.trappedMs;
  const walled = mind.noRouteSince !== undefined && now - mind.noRouteSince >= tuning.trappedMs;
  const trapped = wedged || walled;
  if (mind.escapeSince === undefined && trapped) mind.escapeSince = now;
  if (mind.escapeSince === undefined) {
    return { goal: "wander", priority: tuning.wanderPriority, trapped, escapeMs: 0, respawn: false };
  }
  const escapeMs = now - mind.escapeSince;
  return { goal: "escape", priority: tuning.escapePriority, trapped, escapeMs, respawn: escapeMs >= tuning.respawnMs };
}

function evadeVerdict(mind: Mind, sense: MindSense, now: number, tuning: NpcTuning): number | undefined {
  const damage = sense.damage;
  const seq = sense.damageSeq;
  const seqChanged = seq !== undefined && seq !== mind.hurtSeq;
  if (seq !== undefined) mind.hurtSeq = seq;
  const hurt = seqChanged || (damage !== undefined && damage.ageMs <= tuning.hurtMs);
  const underFire = seqChanged || (damage !== undefined && damage.ageMs <= tuning.underFireMs);
  if (!hurt) mind.cornered = undefined;
  const armed = sense.armed === true;
  const hpFrac = sense.hpFrac ?? 1;
  const fightPreferred = mind.cornered === true || (armed && hpFrac > tuning.fleeBelow);
  const far = sense.threatDist !== undefined && sense.threatDist >= tuning.safeDistanceM;
  const hidden = sense.threatSeen === false;
  const quiet = !seqChanged && (damage === undefined || damage.ageMs >= tuning.safeQuietMs);
  const safe = quiet && (hidden || far);
  const hitAt = sense.damageAt ?? (damage !== undefined ? now - damage.ageMs : undefined);

  if (mind.evadeSince !== undefined) {
    if (safe) {
      if (mind.safeSince === undefined) mind.safeSince = now;
    } else {
      mind.safeSince = undefined;
    }
    const dwellOk = now - mind.evadeSince >= tuning.evadeDwellMs;
    const safeHeld = mind.safeSince !== undefined && now - mind.safeSince >= tuning.safeHoldMs;
    const done = dwellOk && safeHeld;
    if (done || fightPreferred) {
      if (done) {
        mind.evadeEndedAt = now;
        mind.coolHitAt = hitAt;
        mind.coolSeq = seq;
      }
      mind.evadeSince = undefined;
      mind.safeSince = undefined;
    }
  }

  const sameNote = seq !== undefined ? mind.coolSeq === seq : hitAt !== undefined && mind.coolHitAt === hitAt;
  const cooling =
    mind.evadeEndedAt !== undefined && now - mind.evadeEndedAt < tuning.evadeCooldownMs && sameNote;
  if (mind.evadeSince === undefined && hurt && !fightPreferred && !cooling) {
    mind.evadeSince = now;
    mind.safeSince = undefined;
  }
  if (mind.evadeSince === undefined) return undefined;
  const priority = underFire ? tuning.evadeUnderFirePriority : tuning.evadeHurtPriority;
  return sense.cover?.block ? priority + tuning.coverBonus : priority;
}

/** The SplitMix64 stream the old sampler used (local so no kernel import). */
export function splitMix(seed: number): () => number {
  let state = BigInt(seed) & 0xffffffffffffffffn;
  if (state === 0n) state = 1n;
  return () => {
    state = (state + 0x9e3779b97f4a7c15n) & 0xffffffffffffffffn;
    let z = state;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & 0xffffffffffffffffn;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & 0xffffffffffffffffn;
    z ^= z >> 31n;
    return Number(z >> 11n) / 2 ** 53;
  };
}

/**
 * The open-only door gate: only a currently open door is passable; every shut
 * or locked leaf is unusable. This is the old `doorFlags(nav, false)` gate —
 * wander and evade never press a door.
 */
export function openOnlyGate(session: BotSession): (portal: { kind: string; door?: string; id: string }) => Gate {
  return (portal) => {
    if (portal.kind !== "door") return "open";
    const base = portal.door ?? portal.id;
    const row = session.world.door(base) ?? session.world.door(`${base}-0`);
    if (row?.open === true) return "open";
    return "unusable";
  };
}

/** Whether the current place has a currently-open route out to `outside`. */
export function routeOutOpen(
  session: BotSession,
  pose: { x: number; y: number; z: number },
): boolean {
  const graph = session.world.sceneGraph();
  if (!graph) return false;
  const place = session.world.placeOf(pose)?.id;
  if (place === undefined) return false;
  if (place === "outside") return true;
  return planRoute(graph, pose, "outside", openOnlyGate(session)).ok;
}

export type WanderSample = { x: number; y: number; z: number; placeId: string; sample: "region" | "local" };

function canStand(regions: BakedRegionsFile, placeId: string, x: number, y: number, z: number): boolean {
  const graph = regionsOf(regions, placeId);
  if (!graph) return false;
  return findRegionPath(graph, [x, y, z], [x, y, z]) !== undefined;
}

function sampleRegionPoint(regions: BakedRegionsFile, rng: () => number, onlyPlace?: string): WanderSample | undefined {
  const weighted: Array<{ placeId: string; region: { minX: number; maxX: number; minZ: number; maxZ: number; y: number }; area: number }> = [];
  let total = 0;
  for (const place of regions.places) {
    if (onlyPlace !== undefined && place.placeId !== onlyPlace) continue;
    for (const region of place.regions) {
      const area = Math.max(0, region.maxX - region.minX) * Math.max(0, region.maxZ - region.minZ);
      if (!(area > 0)) continue;
      weighted.push({ placeId: place.placeId, region, area });
      total += area;
    }
  }
  if (!(total > 0)) return undefined;
  let pick = rng() * total;
  let chosen = weighted[weighted.length - 1]!;
  for (const item of weighted) {
    pick -= item.area;
    if (pick <= 0) {
      chosen = item;
      break;
    }
  }
  const region = chosen.region;
  const x = region.minX + rng() * (region.maxX - region.minX);
  const z = region.minZ + rng() * (region.maxZ - region.minZ);
  return { x, y: region.y, z, placeId: chosen.placeId, sample: "region" };
}

function sampleLocalPoint(
  session: BotSession,
  regions: BakedRegionsFile,
  graph: SceneGraph,
  pose: { x: number; y: number; z: number },
  rng: () => number,
  localM: number,
): WanderSample | undefined {
  const placeId = placeAt(graph, pose.x, pose.y, pose.z).id;
  const graphRegions = regionsOf(regions, placeId);
  if (!graphRegions) return undefined;
  const near: Array<{ region: (typeof graphRegions.regions)[number]; area: number }> = [];
  let total = 0;
  for (const region of graphRegions.regions) {
    const dx = Math.max(region.minX - pose.x, 0, pose.x - region.maxX);
    const dz = Math.max(region.minZ - pose.z, 0, pose.z - region.maxZ);
    if (Math.hypot(dx, dz) > localM) continue;
    const area = Math.max(0, region.maxX - region.minX) * Math.max(0, region.maxZ - region.minZ);
    if (!(area > 0)) continue;
    near.push({ region, area });
    total += area;
  }
  if (!(total > 0)) return undefined;
  let pick = rng() * total;
  let chosen = near[near.length - 1]!;
  for (const item of near) {
    pick -= item.area;
    if (pick <= 0) {
      chosen = item;
      break;
    }
  }
  const region = chosen.region;
  return {
    x: region.minX + rng() * (region.maxX - region.minX),
    y: region.y,
    z: region.minZ + rng() * (region.maxZ - region.minZ),
    placeId,
    sample: "local",
  };
}

/** The baked region's floor y at (x,z) in `placeId`, for deterministic fallbacks. */
function regionYAt(regions: BakedRegionsFile, placeId: string | undefined, x: number, z: number): number | undefined {
  if (placeId === undefined) return undefined;
  const graphRegions = regionsOf(regions, placeId);
  if (!graphRegions) return undefined;
  for (const region of graphRegions.regions) {
    if (x >= region.minX && x <= region.maxX && z >= region.minZ && z <= region.maxZ) return region.y;
  }
  return undefined;
}

/** 513: the wander target sampler's optional route/place constraint. */
export type WanderTargetOptions = {
  /**
   * 513: the 505 wander target must be a reachable point in the outside place,
   * and an outside-to-outside walk must not cut through an open-arch building.
   * Evade/flee keeps the default (all places).
   */
  outsideOnly?: boolean;
  /** 517: validate the target at the caller's movement clearance, not 0. */
  clearance?: number;
};

/**
 * The old `chooseWanderGoal`: weighted region centres, a local own-place point
 * every other sample, each accepted only when it stands in its region, its
 * capsule is clear, and the route uses currently open doors only.
 *
 * 513: the outside target/route validation and a deterministic nearby fallback
 * replace the 511 current-pose `standAt` fallback. The 510 local fallback is
 * kept and widened; the fallback never returns the current pose (the freeze).
 */
export function chooseWanderTarget(
  session: BotSession,
  pose: { x: number; y: number; z: number },
  rng: () => number,
  tuning: NpcTuning = NPC_TUNING_DEFAULTS,
  options: WanderTargetOptions = {},
): WanderSample | undefined {
  const graph = session.world.sceneGraph();
  const regions = session.world.regions();
  if (!graph || !regions) return undefined;
  const gate = openOnlyGate(session);
  const outsideOnly = options.outsideOnly === true;
  const posePlace = placeAt(graph, pose.x, pose.y, pose.z).id;
  // 517: an outside-only team-npc inside a building must use the 505 escape
  // route, not sample an outside target it cannot reach through a locked door
  // (the 516 seat-5 no-plan/door-locked loop). Evade/flee is unaffected.
  if (outsideOnly && posePlace !== "outside") return undefined;
  const acceptSample = (sample: WanderSample): boolean => {
    if (outsideOnly && sample.placeId !== "outside") return false;
    if (!canStand(regions, sample.placeId, sample.x, sample.y, sample.z)) return false;
    if (!standFree(session, sample.x, sample.z, sample.y, options.clearance ?? 0)) return false;
    if (placeAt(graph, sample.x, sample.y, sample.z).id !== sample.placeId) return false;
    const route = planRoute(graph, pose, { x: sample.x, y: sample.y, z: sample.z }, gate);
    if (!route.ok) return false;
    // The place-level route is necessary but not sufficient: the DAG path is
    // what the walker follows, and it can cut through a building whose hall is
    // reachable through an open archway. The old WanderNav stayed in the
    // route's places (outside, with the doors shut); validate the actual path.
    const planned = planPointDag(session, graph, pose, { x: sample.x, y: sample.y, z: sample.z }, gate, { clearance: 0 });
    if (!planned.ok) return false;
    if (planned.placeId !== sample.placeId) return false;
    const allowed = new Set(route.places);
    // 514: one placeAt per path point (the 513 checked route.places and then
    // the outside rule in two passes; the same acceptance, half the placeAt).
    const outsidePath = outsideOnly && posePlace === "outside";
    for (const point of planned.points) {
      const id = placeAt(graph, point[0], point[1], point[2]).id;
      if (!allowed.has(id)) return false;
      if (outsidePath && id !== "outside") return false;
    }
    return true;
  };
  for (let attempt = 0; attempt < Math.max(1, Math.round(tuning.wanderSampleTries)); attempt += 1) {
    const local = attempt % 2 === 1 && (!outsideOnly || posePlace === "outside")
      ? sampleLocalPoint(session, regions, graph, pose, rng, tuning.wanderLocalM)
      : undefined;
    const sample = local ?? sampleRegionPoint(regions, rng, outsideOnly ? "outside" : undefined);
    if (!sample) return undefined;
    if (acceptSample(sample)) return sample;
  }
  // 510: the 505 no-target residual — after the normal tries, a wider
  // local/current-place fallback, still open-only and route/DAG validated. The
  // goal set/priorities and the sampler's normal weight/region path stay.
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const local = posePlace === "outside"
      ? sampleLocalPoint(session, regions, graph, pose, rng, Math.max(tuning.wanderLocalM, 30))
      : undefined;
    const sample = local ?? sampleRegionPoint(regions, rng, outsideOnly ? "outside" : undefined);
    if (!sample) continue;
    if (Math.hypot(sample.x - pose.x, sample.z - pose.z) < 1) continue;
    if (acceptSample(sample)) return sample;
  }
  if (outsideOnly) {
    // 513: the 511 current-pose fallback was an immediate standAt and froze the
    // seat. The replacement is a validated nearby outside point on a ring; it
    // never returns the present pose and keeps the outside route constraint.
    const radii = [3, 6, 10, 16, 24, 36, 50];
    const dirs = 16;
    const base = rng() * Math.PI * 2;
    for (const radius of radii) {
      for (let k = 0; k < dirs; k += 1) {
        const angle = base + (2 * Math.PI * k) / dirs;
        const x = pose.x + Math.cos(angle) * radius;
        const z = pose.z + Math.sin(angle) * radius;
        const placeId = placeAt(graph, x, pose.y, z).id;
        if (placeId !== "outside") continue;
        const y = regionYAt(regions, placeId, x, z);
        if (y === undefined) continue;
        const sample: WanderSample = { x, y, z, placeId, sample: "local" };
        if (acceptSample(sample)) return sample;
      }
    }
  }
  return undefined;
}

export type FleeTarget = { x: number; y: number; z: number; placeId: string; kind: "cover" | "far" | "away" };

/**
 * The evade target: cover first (the old `nearestCover`), then the reachable
 * sampled target farthest from the threat, then a point away from it. Every
 * candidate is validated with the open-only gate (evade never presses a door).
 */
export function chooseFleeTarget(
  session: BotSession,
  pose: { x: number; y: number; z: number },
  threat: { x: number; y: number; z: number },
  rng: () => number,
  tuning: NpcTuning = NPC_TUNING_DEFAULTS,
): FleeTarget | undefined {
  const graph = session.world.sceneGraph();
  const regions = session.world.regions();
  if (!graph || !regions) return undefined;
  const gate = openOnlyGate(session);
  const valid = (s: { x: number; y: number; z: number }, placeId: string): boolean => (
    canStand(regions, placeId, s.x, s.y, s.z)
    && standFree(session, s.x, s.z, s.y, 0)
    && planRoute(graph, pose, { x: s.x, y: s.y, z: s.z }, gate).ok
  );
  // Cover first: a point within 12 m that breaks the threat's sight line.
  const dag = session.world.spatialDag();
  const dynamic = shutDoorBoxes(session);
  const los = (from: { x: number; y: number; z: number }, to: { x: number; y: number; z: number }): boolean => (
    dag ? hasLineOfSightDag(dag, from, to, dynamic) : hasLineOfSight(from, to, session.world.aabbs)
  );
  const eye = { x: pose.x, y: pose.y + EYE_HEIGHT, z: pose.z };
  const threatEye = { x: threat.x, y: threat.y + EYE_HEIGHT, z: threat.z };
  const cover = nearestCoverPoint(session, threat, eye, threatEye, los);
  if (cover) {
    const place = session.world.placeOf(cover)?.id;
    if (place !== undefined && valid(cover, place)) return { ...cover, placeId: place, kind: "cover" };
  }
  // The reachable sampled target farthest from the threat.
  let best: WanderSample | undefined;
  let bestD = 1;
  const samples = Math.max(2, Math.round(tuning.wanderSampleTries / 2));
  for (let attempt = 0; attempt < samples; attempt += 1) {
    const sample = chooseWanderTarget(session, pose, rng, tuning);
    if (!sample) continue;
    const d = Math.hypot(sample.x - threat.x, sample.z - threat.z);
    if (d > bestD) {
      best = sample;
      bestD = d;
    }
  }
  if (best) return { x: best.x, y: best.y, z: best.z, placeId: best.placeId, kind: "far" };
  // A point away from the threat, at the old distance ladder.
  const dx = pose.x - threat.x;
  const dz = pose.z - threat.z;
  const d = Math.hypot(dx, dz);
  if (d > 1e-8) {
    for (const dist of [tuning.fleeMinRunM, 6, 3, 1.5]) {
      const point = { x: pose.x + (dx / d) * dist, y: pose.y, z: pose.z + (dz / d) * dist };
      const place = session.world.placeOf(point)?.id;
      if (place !== undefined && valid(point, place)) return { ...point, placeId: place, kind: "away" };
    }
  }
  return undefined;
}
