// ARCHITECTURE: the four model sources' rows must resolve every trace link — the
// test file/name exists, the D# is in decisions.md, and the code @invariant tag
// agrees with the row's pin. A broken link is one finding, named by row ID.
// Wiring: check.mjs; lib/model-checks.mjs (traceFindings).
// Invariants: one finding per broken link; a repo without the models skips.
import { loadModels, traceFindings } from "../lib/model-checks.mjs";

export const id = "kb-trace";
export const description = "every KB row's test/tag/decision trace link resolves";

export function run(root) {
  const model = loadModels(root);
  if (!model) return [];
  return traceFindings(model);
}
