// ARCHITECTURE: every invariant row's symbol must resolve in the codemap (a
// top-level name or a dotted member's root); every row with a file must name an
// existing file. The function-local sceneGraphHash is named in the statement, not
// used as the symbol.
// Wiring: check.mjs; lib/coverage.mjs (symbolFindings).
// Invariants: one finding per unresolved symbol/file; the codemap is the authority.
import { symbolFindings } from "../lib/coverage.mjs";

export const id = "kb-symbols";
export const description = "every KB row's symbol and file resolve";

export function run(root) {
  return symbolFindings(root);
}
