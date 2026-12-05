// ARCHITECTURE: the exported-symbol coverage is a ratchet — the committed
// baseline allows the known gaps; a new uncovered export (or a covered symbol
// that lost its row) fails until the model adds a row or re-baselines.
// Wiring: check.mjs; lib/coverage.mjs (coverageFindings); the CLI `coverage`.
// Invariants: the lint never writes; the baseline is the model developer's.
import { coverageFindings } from "../lib/coverage.mjs";

export const id = "kb-coverage";
export const description = "the exported-symbol coverage has not regressed";

export function run(root) {
  return coverageFindings(root);
}
