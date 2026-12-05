// ARCHITECTURE: `agents/KB-GRAPH.json` must equal the graph rendered from the
// four models — a hand-edited or forgotten graph is drift.
// Wiring: check.mjs; lib/model-checks.mjs (graphFindings); generate.mjs.
// Invariants: a missing graph is one finding, not a crash.
import { loadModels, graphFindings } from "../lib/model-checks.mjs";

export const id = "kb-graph";
export const description = "agents/KB-GRAPH.json matches the four model sources";

export function run(root) {
  const model = loadModels(root);
  if (!model) return [];
  return graphFindings(model);
}
