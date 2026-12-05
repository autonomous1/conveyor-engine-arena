// ARCHITECTURE: the generated tables in `agents/shared-model.md` must equal their
// YAML source — a hand-edited table is drift the next regeneration would erase.
// Wiring: check.mjs; lib/model-checks.mjs (generatedFindings); generate.mjs.
// Invariants: the comparison is the full file, marker blocks included; a missing
// generated file is one finding, not a crash.
import { loadModel, generatedFindings } from "../lib/model-checks.mjs";

export const id = "kb-generated";
export const description = "the generated shared-model tables match the YAML";

export function run(root) {
  const model = loadModel(root);
  if (!model) return [];
  return generatedFindings(model);
}
