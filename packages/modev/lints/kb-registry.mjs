// ARCHITECTURE: `agents/sections.json` declares every KB section — the numbers are
// the retrieval API, so an unregistered heading or a silent gap must fail.
// Wiring: check.mjs; lib/model-checks.mjs (registryFindings); the registry data.
// Invariants: one finding per unregistered/absent/duplicate section; a repo
// without the registry skips.
import { loadModels, registryFindings } from "../lib/model-checks.mjs";

export const id = "kb-registry";
export const description = "sections.json matches the headings in every KB file";

export function run(root) {
  const model = loadModels(root);
  if (!model) return [];
  return registryFindings(model);
}
