// ARCHITECTURE: the four models' reference rows must match the model schema — a
// row whose shape, ID/trace format or ID-section link drifts is a data defect
// the Markdown cannot show.
// Wiring: check.mjs; lib/model-checks.mjs (schemaFindings); the data is
// packages/modev/data/*-model.yaml and the schema packages/modev/schema/schema.json.
// Invariants: one finding per row defect; a repo without the four models skips.
import { loadModels, schemaFindings } from "../lib/model-checks.mjs";

export const id = "kb-schema";
export const description = "the four model YAMLs validate against schema.json";

export function run(root) {
  const model = loadModels(root);
  if (!model) return [];
  return schemaFindings(model);
}
