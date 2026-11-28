/**
 * The GA genome: the numeric brain leaves a sweep may address.
 */
// ARCHITECTURE: The addressable numeric genes over a loaded brain: a whitelist of
//   JSON paths (doctrine and policy parameters) plus a pure get/set.
// Wiring: scripts/brain-ga.mjs reads GENE_PATHS and applies setGene to a loaded
//   brain; production never writes a gene (only the sweep does).
// Order: validate the path against the whitelist and the loaded brain before a
//   set; the result is a new brain, so a session's brain is never mutated.
// Invariants: setGene returns a new deep-cloned brain and never mutates the
//   input; only numeric leaves are addressable (expression shapes are v2); an
//   unknown path or a non-numeric value is an error naming its JSON path
//   (test: genome_paths_are_numeric_and_immutable).
import type { BrainFile } from "./brain-json.js";

/**
 * The five genes the P3 prototype swept (its §3 genome map). The whitelist is
 * deliberately closed: a new tunable is a deliberate edit here, not any numeric
 * path an operator happens to find.
 */
export const GENE_PATHS = [
  "policy.params.fireS",
  "doctrine.attack.retreatHp",
  "doctrine.executors.defend.radiusM",
  "doctrine.plan.replanMs",
  "doctrine.attack.fireMinM",
] as const;

const isWhitelisted = (path: string): boolean => (GENE_PATHS as readonly string[]).includes(path);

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
  const { leaf } = traverse(brain, path);
  const next = structuredClone(brain);
  let cursor: Record<string, unknown> = next as unknown as Record<string, unknown>;
  for (const part of path.split(".").slice(0, -1)) cursor = cursor[part] as Record<string, unknown>;
  cursor[leaf] = value;
  return next;
}
