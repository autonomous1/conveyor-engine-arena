// ARCHITECTURE: a KB row's `verified` date is its freshness claim; a row older
// than the file anchor's window is a finding (the file anchor stays kb-verified's).
// Wiring: check.mjs; lib/coverage.mjs (staleFindings).
// Invariants: the window is WINDOW_DAYS; a `—`/unparsable date is not a finding.
import { staleFindings } from "../lib/coverage.mjs";

export const id = "kb-stale";
export const description = "a KB row's verified date is inside the window";

export function run(root) {
  return staleFindings(root);
}
