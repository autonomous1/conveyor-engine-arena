// ARCHITECTURE: the standalone K2 model gate — schema, trace links, registry,
// generated tables, matrix freshness and the read-window budget in one run, for
// the model-developer journal.
// Wiring: `npm --prefix packages/modev run validate`; the lints run the same
// checks individually under `modev:check`.
// Invariants: exit 1 and one line per finding; exit 0 with a one-line summary.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadModels, schemaFindings, traceFindings, registryFindings, generatedFindings, matrixFindings, graphFindings, crossLayerFindings, budgetFindings } from "./lib/model-checks.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const model = loadModels(root);
if (!model) {
  console.error("validate: the four packages/modev/data/*-model.yaml files are missing");
  process.exit(1);
}
const findings = [
  ...schemaFindings(model),
  ...traceFindings(model),
  ...registryFindings(model),
  ...generatedFindings(model),
  ...matrixFindings(model),
  ...graphFindings(model),
  ...crossLayerFindings(model),
  ...budgetFindings(model),
];
if (findings.length > 0) {
  for (const item of findings) console.error(`validate: ${item.file}:${item.line}  ${item.message}`);
  console.error(`validate: ${findings.length} finding(s)`);
  process.exit(1);
}
const rows = model.docs.reduce((sum, doc) => sum + doc.doc.sections.reduce((n, section) => n + section.rows.length, 0), 0);
console.log(`validate: OK — ${model.docs.length} layers, ${rows} records, budget ${model.registry?.budgetLines ?? 312}`);
