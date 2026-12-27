/**
 * The GA genome: the numeric brain leaves a sweep may address.
 */
// ARCHITECTURE: The addressable numeric genes over a loaded brain: a bounded
//   whitelist of JSON paths (doctrine and policy parameters, including the R5 314
//   tactics genes) plus a pure get/set.
// Wiring: scripts/brain-ga.mjs / scripts/ga-search.mjs read GENE_SPECS and apply
//   setGene to a loaded brain; `brains/brain-search.json` mirrors the same list
//   for the campaign; production never writes a gene (only the search does).
// Order: validate the path and the bounds against the loaded brain before a set;
//   the result is a new brain, so a session's brain is never mutated.
// Invariants: setGene returns a new deep-cloned brain and never mutates the
//   input; only numeric leaves are addressable (expression shapes are v2); an
//   unknown path, a non-numeric value or an out-of-bounds value is an error
//   naming its JSON path (test: genome_paths_are_numeric_and_immutable).
import type { BrainFile } from "./brain-json.js";

/**
 * One gene: the JSON path and the bounds the search samples inside.
 * @why The P3 prototype's five hand-picked genes are the seed of this list; a
 *      gene is a deliberate entry here (and in `brains/brain-search.json`), never
 *      any numeric path an operator happens to find. Expression shapes are v2.
 */
export type GeneSpec = { path: string; min: number; max: number; step: number };

/** The bounded gene set (G2): 52 numeric leaves across the doctrine and the policy params (the R5 314 T0 adds four tactics genes; the 470 A adds doctrine.nav.creepFloor). */
export const GENE_SPECS: readonly GeneSpec[] = Object.freeze([
  { path: "policy.params.fireS", min: 1, max: 20, step: 0.5 },
  { path: "policy.params.minM", min: 0.1, max: 5, step: 0.1 },
  { path: "policy.params.walkMps", min: 1, max: 10, step: 0.5 },
  { path: "policy.params.hpWounded", min: 10, max: 90, step: 5 },
  { path: "policy.params.hpCritical", min: 5, max: 60, step: 5 },
  { path: "doctrine.attack.retreatHp", min: 5, max: 80, step: 1 },
  { path: "doctrine.attack.fireMinM", min: 4, max: 30, step: 1 },
  { path: "doctrine.attack.fireMaxM", min: 8, max: 50, step: 1 },
  { path: "doctrine.attack.coverReachM", min: 0.2, max: 3, step: 0.1 },
  { path: "doctrine.attack.retreatThreats", min: 1, max: 8, step: 1 },
  { path: "doctrine.attack.retreatThreatM", min: 3, max: 20, step: 1 },
  { path: "doctrine.attack.retreatEscapeM", min: 6, max: 40, step: 1 },
  { path: "doctrine.attack.retreatMaxMs", min: 1_000, max: 20_000, step: 500 },
  { path: "doctrine.attack.standoffProbeM", min: 0.5, max: 3, step: 0.1 },
  { path: "doctrine.attack.straightProbeM", min: 0.5, max: 3, step: 0.1 },
  { path: "doctrine.attack.faceRad", min: 0.01, max: 0.5, step: 0.01 },
  { path: "doctrine.attack.faceSettleMs", min: 50, max: 600, step: 10 },
  { path: "doctrine.movement.standToleranceM", min: 0.1, max: 1.5, step: 0.05 },
  { path: "doctrine.movement.arrivalM", min: 0.2, max: 2, step: 0.1 },
  { path: "doctrine.movement.teamSpreadM", min: 0, max: 4, step: 0.1 },
  { path: "doctrine.movement.teamQueueM", min: 0, max: 5, step: 0.5 },
  { path: "doctrine.movement.queueHoldMs", min: 2_000, max: 30_000, step: 500 },
  { path: "doctrine.movement.queueArrivalM", min: 0.2, max: 4, step: 0.1 },
  { path: "doctrine.movement.walkClearanceM", min: 0, max: 0.4, step: 0.01 },
  { path: "doctrine.movement.dewedgeM", min: 0.5, max: 4, step: 0.25 },
  { path: "doctrine.movement.brakeMarginM", min: 0, max: 1.5, step: 0.1 },
  { path: "doctrine.movement.pickupWaitMs", min: 500, max: 10_000, step: 250 },
  { path: "doctrine.movement.graphWaitMs", min: 300, max: 5_000, step: 100 },
  { path: "doctrine.movement.useWaitMs", min: 300, max: 5_000, step: 100 },
  // R2 follower / ORCA tunables (the R2d defaults; the review §3 bounds).
  { path: "doctrine.nav.neighborDistM", min: 0.5, max: 5, step: 0.25 },
  { path: "doctrine.nav.timeHorizonS", min: 0.2, max: 3, step: 0.1 },
  { path: "doctrine.nav.portalZoneM", min: 0.5, max: 4, step: 0.1 },
  { path: "doctrine.nav.portalSpeedScale", min: 0.2, max: 1, step: 0.05 },
  { path: "doctrine.nav.stuckTicks", min: 10, max: 80, step: 5 },
  // 470 A: the short-path creep floor (the follower's terminal-brake dead zone).
  { path: "doctrine.nav.creepFloor", min: 0.02, max: 0.2, step: 0.02 },
  { path: "doctrine.plan.replanMs", min: 500, max: 20_000, step: 500 },
  { path: "doctrine.plan.planBudgetMs", min: 100, max: 2_000, step: 50 },
  { path: "doctrine.plan.coldPlanBudgetMs", min: 500, max: 10_000, step: 250 },
  { path: "doctrine.plan.exhaustedWaitMs", min: 500, max: 5_000, step: 250 },
  { path: "doctrine.plan.altStandPenaltyM", min: 0.25, max: 5, step: 0.25 },
  // R5 314 (T0): the fire-and-maneuver tunables (four genes).
  { path: "doctrine.tactics.overwatchLosM", min: 5, max: 40, step: 1 },
  { path: "doctrine.tactics.formationSpacingM", min: 1, max: 5, step: 0.25 },
  { path: "doctrine.tactics.sectorCount", min: 1, max: 8, step: 1 },
  { path: "doctrine.tactics.flankWeight", min: 0, max: 3, step: 0.1 },
  { path: "doctrine.pursuit.replanMs", min: 50, max: 1_000, step: 25 },
  { path: "doctrine.pursuit.driftM", min: 0.2, max: 5, step: 0.1 },
  { path: "doctrine.pursuit.windowMs", min: 100, max: 2_000, step: 50 },
  { path: "doctrine.pursuit.leadM", min: 0, max: 20, step: 0.5 },
  { path: "doctrine.executors.defend.radiusM", min: 5, max: 60, step: 1 },
  { path: "doctrine.executors.defend.holdDriftM", min: 0.2, max: 10, step: 0.1 },
  { path: "doctrine.executors.arm.attempts", min: 1, max: 20, step: 1 },
  { path: "doctrine.executors.reload.attempts", min: 1, max: 20, step: 1 },
]);

/** The paths only (the legacy surface); the bounds live in {@link GENE_SPECS}. */
export const GENE_PATHS = GENE_SPECS.map((gene) => gene.path) as readonly string[];

const SPEC_BY_PATH = new Map(GENE_SPECS.map((gene) => [gene.path, gene]));

const isWhitelisted = (path: string): boolean => SPEC_BY_PATH.has(path);

function traverse(brain: BrainFile, path: string): { leaf: string; value: unknown } {
  if (/^policy\.(facts|goals|actions)(\.|$)/.test(path)) {
    throw new Error(`genome ${path}: only numeric leaves are addressable (expression shapes are v2)`);
  }
  if (!isWhitelisted(path)) throw new Error(`genome ${path}: unknown gene`);
  const parts = path.split(".");
  let cursor: Record<string, unknown> = brain as unknown as Record<string, unknown>;
  for (const part of parts.slice(0, -1)) {
    const next = cursor[part];
    if (typeof next !== "object" || next === null) throw new Error(`genome ${path}: unknown path`);
    cursor = next as Record<string, unknown>;
  }
  const leaf = parts[parts.length - 1]!;
  if (!(leaf in cursor)) throw new Error(`genome ${path}: unknown path`);
  return { leaf, value: cursor[leaf] };
}

/**
 * Read one gene from a loaded brain.
 * @post The numeric leaf at the whitelisted path; an unknown path or a
 *       non-numeric leaf throws with its JSON path.
 * @invariant getGene never mutates the brain
 *            (test: genome_paths_are_numeric_and_immutable).
 */
export function getGene(brain: BrainFile, path: string): number {
  const { value } = traverse(brain, path);
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`genome ${path}: not a numeric leaf`);
  }
  return value;
}

/**
 * Set one gene and return a new brain.
 * @post The input is unchanged; the returned clone carries the new number, and
 *       the value is a finite number (a string/boolean is refused with its path).
 * @invariant The input brain is never mutated
 *            (test: genome_paths_are_numeric_and_immutable).
 */
export function setGene(brain: BrainFile, path: string, value: number): BrainFile {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`genome ${path}: value must be a finite number, got ${JSON.stringify(value)}`);
  }
  const spec = SPEC_BY_PATH.get(path);
  if (spec !== undefined && (value < spec.min || value > spec.max)) {
    throw new Error(`genome ${path}: value ${value} out of bounds [${spec.min}, ${spec.max}]`);
  }
  const { leaf } = traverse(brain, path);
  const next = structuredClone(brain);
  let cursor: Record<string, unknown> = next as unknown as Record<string, unknown>;
  for (const part of path.split(".").slice(0, -1)) cursor = cursor[part] as Record<string, unknown>;
  cursor[leaf] = value;
  return next;
}
