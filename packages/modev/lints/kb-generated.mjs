// ARCHITECTURE: the generated tables in the four model files must equal their
// YAML source — a hand-edited table is drift the next regeneration would erase.
// Wiring: check.mjs; lib/model-checks.mjs (generatedFindings); generate.mjs.
// Invariants: the comparison is the full file, marker blocks included; a missing
// generated file is one finding, not a crash.
import { loadModels, generatedFindings } from "../lib/model-checks.mjs";

export const id = "kb-generated";
export const description = "the generated model tables match their YAML sources";

export function run(root) {
  const model = loadModels(root);
  if (!model) return [];
  return generatedFindings(model);
}
