// ARCHITECTURE: every X (cross-boundary) state row must name at least one
// relation whose target is in another layer — the AGENTS.md cross-layer rule.
// Wiring: check.mjs; lib/model-checks.mjs (crossLayerFindings).
// Invariants: one finding per uncovered X row; no rows means no findings.
import { loadModels, crossLayerFindings } from "../lib/model-checks.mjs";

export const id = "kb-cross-layer";
export const description = "every X row names a cross-layer relation";

export function run(root) {
  const model = loadModels(root);
  if (!model) return [];
  return crossLayerFindings(model);
}
