// ARCHITECTURE: `agents/KB-TRACE.md` must equal the matrix rendered from the four
// models + the codemap; a hand-edited or forgotten matrix is drift.
// Wiring: check.mjs; lib/model-checks.mjs (matrixFindings); generate.mjs.
// Invariants: a missing matrix is one finding, not a crash.
import { loadModels, matrixFindings } from "../lib/model-checks.mjs";

export const id = "kb-matrix";
export const description = "agents/KB-TRACE.md matches the four model sources";

export function run(root) {
  const model = loadModels(root);
  if (!model) return [];
  return matrixFindings(model);
}
