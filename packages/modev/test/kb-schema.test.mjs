// ARCHITECTURE: the K1 model contract — the YAML records validate, the registry
// covers every heading, the generated tables equal their source, and the client
// split resolves the pre-split section numbers the KB calls its API.
// Wiring: node --test from packages/modev; the root is this repo.
// Invariants: the checks are the same functions the lints run — no second rule.
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadIndex, querySection } from "../lib/index.mjs";
import { loadModel, schemaFindings, registryFindings, generatedFindings, budgetFindings } from "../lib/model-checks.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../..");
const model = loadModel(ROOT);

test("the_pilot_records_validate_against_the_schema", () => {
  assert.ok(model, "packages/modev/data/shared-model.yaml is missing");
  assert.deepEqual(schemaFindings(model), []);
});

test("the_section_registry_covers_every_kb_heading", () => {
  assert.deepEqual(registryFindings(model), []);
});

test("the_generated_tables_equal_their_yaml_source", () => {
  assert.deepEqual(generatedFindings(model), []);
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
