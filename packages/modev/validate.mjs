// ARCHITECTURE: the standalone K1 model gate — schema, registry, generated tables
// and the read-window budget in one run, for the model-developer journal.
// Wiring: `npm --prefix packages/modev run validate`; the lints run the same
// checks individually under `modev:check`.
// Invariants: exit 1 and one line per finding; exit 0 with a one-line summary.
import { loadModel, schemaFindings, registryFindings, generatedFindings, budgetFindings } from "./lib/model-checks.mjs";

const root = process.cwd();
const model = loadModel(root);
if (!model) {
  console.error("validate: no packages/modev/data/shared-model.yaml — nothing to validate");
  process.exit(1);
}
const findings = [
  ...schemaFindings(model),
  ...registryFindings(model),
  ...generatedFindings(model),
  ...budgetFindings(model),
];
if (findings.length > 0) {
  for (const item of findings) console.error(`validate: ${item.file}:${item.line}  ${item.message}`);
  console.error(`validate: ${findings.length} finding(s)`);
  process.exit(1);
}
const rows = model.doc.sections.reduce((sum, section) => sum + section.rows.length, 0);
console.log(`validate: OK — ${model.doc.sections.length} sections, ${rows} records, budget ${model.registry?.budgetLines ?? 312}`);
