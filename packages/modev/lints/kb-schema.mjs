// ARCHITECTURE: the K1 pilot's reference rows must match the model schema — a row
// whose shape drifts (a missing field, a bad id, an unknown relation) is a data
// defect the Markdown cannot show.
// Wiring: check.mjs; lib/model-checks.mjs (schemaFindings); the data is
// packages/modev/data/shared-model.yaml and the schema packages/modev/schema/schema.json.
// Invariants: one finding per row defect; a repo without the pilot data skips.
import { loadModel, schemaFindings } from "../lib/model-checks.mjs";

export const id = "kb-schema";
export const description = "the model YAML records validate against schema.json";

export function run(root) {
  const model = loadModel(root);
  if (!model) return [];
  return schemaFindings(model);
}
