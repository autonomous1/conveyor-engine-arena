// ARCHITECTURE: the K2 model contract — the four YAML sources validate, every
// row carries a unique id and the four trace fields, the registry covers every
// heading, the generated tables and the matrix equal their sources, and the
// client split resolves the pre-split section numbers the KB calls its API.
// Wiring: node --test from packages/modev; the root is this repo.
// Invariants: the checks are the same functions the lints run — no second rule.
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadIndex, querySection } from "../lib/index.mjs";
import { loadModels, schemaFindings, registryFindings, generatedFindings, budgetFindings, traceFindings, matrixFindings } from "../lib/model-checks.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../..");
const model = loadModels(ROOT);

test("the_four_models_validate_against_the_schema", () => {
  assert.ok(model, "packages/modev/data/*-model.yaml is missing");
  assert.deepEqual(schemaFindings(model), []);
});

test("every_row_has_a_unique_id_and_the_four_trace_fields", () => {
  const rows = model.docs.flatMap((doc) => doc.doc.sections.flatMap((section) => section.rows));
  assert.equal(rows.length, 181);
  assert.equal(new Set(rows.map((row) => row.id)).size, 181);
  for (const row of rows) {
    for (const field of ["test", "tag", "decision", "verified"]) {
      assert.equal(typeof row[field], "string", `${row.id} has no ${field}`);
      assert.notEqual(row[field], "", `${row.id} has an empty ${field}`);
    }
  }
});

test("every_trace_link_resolves", () => {
  assert.deepEqual(traceFindings(model), []);
});

test("the_section_registry_covers_every_kb_heading", () => {
  assert.deepEqual(registryFindings(model), []);
});

test("the_generated_tables_equal_their_yaml_source", () => {
  assert.deepEqual(generatedFindings(model), []);
});

test("the_matrix_equals_the_four_model_sources", () => {
  assert.deepEqual(matrixFindings(model), []);
});

test("every_kb_file_is_inside_the_read_window", () => {
  assert.deepEqual(budgetFindings(model), []);
});

test("the_client_split_resolves_the_pre_split_section_numbers", () => {
  const index = loadIndex(ROOT);
  const flow = querySection(index, "client", "3");
  assert.equal(flow.length, 1);
  assert.equal(flow[0].file, "agents/client-flow.md");
  const state = querySection(index, "client", "13");
  assert.equal(state.length, 1);
  assert.equal(state[0].file, "agents/client-model.md");
  assert.match(state[0].text, /Client state model/);
});
