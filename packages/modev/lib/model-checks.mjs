// ARCHITECTURE: the K1 model checks — schema, section registry, generated tables,
// relation targets and the read-window budget — shared by the three lints and
// the standalone `validate.mjs`.
// Wiring: lints/kb-schema.mjs, kb-registry.mjs, kb-generated.mjs; validate.mjs.
// Order: each function loads what it needs from the repo root; none mutates.
// Invariants: a finding is `{ file, line, message }` (the check.mjs contract);
// a missing optional artifact is a skip only where the package is used outside
// the arena — the arena's own files are always present.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseYaml } from "./yaml.mjs";
import { regenerate } from "../generate.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA = path.join(HERE, "..", "schema", "schema.json");
const YAML = path.join(HERE, "..", "data", "shared-model.yaml");
const YAML_REL = "packages/modev/data/shared-model.yaml";

const finding = (file, line, message) => ({ file, line: Math.max(1, line), message });

/** Load the pilot model and its companions, or undefined when the repo has none. */
export function loadModel(root) {
  if (!existsSync(YAML)) return undefined;
  const text = readFileSync(YAML, "utf8");
  const doc = parseYaml(text);
  const lines = text.split("\n");
  const lineOfId = new Map();
  lines.forEach((line, index) => {
    const match = /^\s*-\s*id:\s*"?([^"\n]+)"?/.exec(line);
    if (match) lineOfId.set(match[1], index + 1);
  });
  const registryPath = path.join(root, "agents/sections.json");
  const registry = existsSync(registryPath) ? JSON.parse(readFileSync(registryPath, "utf8")) : undefined;
  const schema = JSON.parse(readFileSync(SCHEMA, "utf8"));
  const markdownPath = path.join(root, "agents/shared-model.md");
  const markdown = existsSync(markdownPath) ? readFileSync(markdownPath, "utf8") : undefined;
  return { root, doc, text, lineOfId, schema, registry, markdown, markdownPath };
}

/** 1. Every record matches `schema.json`'s shape, ids included. */
export function schemaFindings(model) {
  const { doc, schema, registry, lineOfId } = model;
  const out = [];
  const at = (id, message) => finding(YAML_REL, lineOfId.get(id) ?? 1, message);
  if (doc.v !== 1) out.push(at(null, `v must be 1, got ${JSON.stringify(doc.v)}`));
  if (!schema.properties.layer.enum.includes(doc.layer)) out.push(at(null, `layer ${JSON.stringify(doc.layer)} is not one of ${schema.properties.layer.enum.join("|")}`));
  if (!Array.isArray(doc.sections) || doc.sections.length === 0) out.push(at(null, "sections must be a non-empty array"));

  const kinds = schema.$defs.section.properties.kind.enum;
  const relationTypes = schema.$defs.relation.properties.type.enum;
  const idPattern = new RegExp(schema.$defs.id.pattern);
  const targetPattern = new RegExp(schema.$defs.relation.properties.target.pattern);
  const required = {
    state: schema.$defs.stateRow.required,
    entity: schema.$defs.entityRow.required,
    invariant: schema.$defs.invariantRow.required,
    test_pin: schema.$defs.testPinRow.required,
  };
  const allowed = {
    state: Object.keys(schema.$defs.stateRow.properties),
    entity: Object.keys(schema.$defs.entityRow.properties),
    invariant: Object.keys(schema.$defs.invariantRow.properties),
    test_pin: Object.keys(schema.$defs.testPinRow.properties),
  };
  const known = (target) => {
    if (!registry) return true;
    const [layer, n] = target.split(":");
    return (registry.layers[layer]?.sections ?? []).some((section) => section.n === n && section.status === "active");
  };

  const ids = new Set();
  const ns = new Set();
  for (const section of doc.sections ?? []) {
    if (!kinds.includes(section.kind)) out.push(at(null, `§${section.n}: unknown kind ${JSON.stringify(section.kind)}`));
    if (ns.has(section.n)) out.push(at(null, `§${section.n}: duplicate section`));
    ns.add(section.n);
    if (typeof section.title !== "string" || section.title.length === 0) out.push(at(null, `§${section.n}: title is empty`));
    if (!Array.isArray(section.rows) || section.rows.length === 0) out.push(at(null, `§${section.n}: rows is empty`));
    for (const [index, row] of (section.rows ?? []).entries()) {
      const where = `${section.n} row ${index + 1}`;
      if (typeof row.id !== "string" || !idPattern.test(row.id)) out.push(at(null, `${where}: bad id ${JSON.stringify(row.id)}`));
      else if (!row.id.startsWith(`KB-${doc.layer}-`)) out.push(at(row.id, `${where}: id layer does not match ${doc.layer}`));
      else if (ids.has(row.id)) out.push(at(row.id, `${where}: duplicate id ${row.id}`));
      else ids.add(row.id);
      for (const field of required[section.kind] ?? []) {
        const value = row[field];
        if (value === undefined || value === null) out.push(at(row.id ?? null, `${where}: missing ${field}`));
        else if (field !== "class" && typeof value !== "string") out.push(at(row.id ?? null, `${where}: ${field} must be a string`));
        else if (typeof value === "string" && value.length === 0) out.push(at(row.id ?? null, `${where}: ${field} is empty`));
      }
      for (const field of Object.keys(row)) {
        if (!(allowed[section.kind] ?? []).includes(field)) out.push(at(row.id ?? null, `${where}: unknown field ${field}`));
      }
      if (section.kind === "state" && !["S", "B", "X"].includes(row.class)) out.push(at(row.id ?? null, `${where}: class must be S|B|X`));
      for (const relation of row.relations ?? []) {
        if (!relationTypes.includes(relation.type)) out.push(at(row.id ?? null, `${where}: relation type ${JSON.stringify(relation.type)}`));
        if (typeof relation.target !== "string" || !targetPattern.test(relation.target)) out.push(at(row.id ?? null, `${where}: target ${JSON.stringify(relation.target)} is not layer:§`));
        else if (!known(relation.target)) out.push(at(row.id ?? null, `${where}: target ${relation.target} is not an active section`));
      }
    }
  }
  return out;
}

/** 2. `agents/sections.json` matches the headings of every KB file. */
export function registryFindings(model) {
  const { registry } = model;
  if (!registry) return [];
  const out = [];
  const statuses = ["active", "retired", "absent"];
  const headingsIn = (path) => {
    const lines = readFileSync(path, "utf8").split("\n");
    const out = [];
    lines.forEach((line, index) => {
      const match = /^## (\d+)\.\s/.exec(line);
      if (match) out.push({ n: match[1], line: index + 1 });
    });
    return out;
  };
  for (const [layer, entry] of Object.entries(registry.layers)) {
    const seen = new Set();
    for (const section of entry.sections) {
      if (seen.has(section.n)) out.push(finding("agents/sections.json", 1, `${layer} §${section.n} is registered twice`));
      seen.add(section.n);
      if (!statuses.includes(section.status)) out.push(finding("agents/sections.json", 1, `${layer} §${section.n}: bad status ${section.status}`));
    }
    const files = new Map();
    for (const section of entry.sections) files.set(section.file, (files.get(section.file) ?? []).concat(section));
    for (const [file, sections] of files) {
      if (!existsSync(path.join(model.root, file))) {
        out.push(finding("agents/sections.json", 1, `${layer}: file ${file} does not exist`));
        continue;
      }
      const headings = headingsIn(path.join(model.root, file));
      for (const section of sections) {
        const present = headings.find((heading) => heading.n === section.n);
        if (section.status === "active" && !present) out.push(finding(file, 1, `${layer} §${section.n} is active but has no heading`));
        if (section.status === "absent" && present) out.push(finding(file, present.line, `${layer} §${section.n} is absent but the heading exists`));
      }
      for (const heading of headings) {
        const match = sections.find((section) => section.n === heading.n);
        if (!match) out.push(finding(file, heading.line, `§${heading.n} is not registered for ${layer}`));
        else if (match.status !== "active") out.push(finding(file, heading.line, `§${heading.n} is registered as ${match.status}`));
      }
    }
  }
  return out;
}

/** 3. The marked blocks in `agents/shared-model.md` equal the YAML render. */
export function generatedFindings(model) {
  if (model.markdown === undefined) return [];
  try {
    const expected = regenerate(model.markdown, model.doc);
    if (expected !== model.markdown) {
      return [finding("agents/shared-model.md", 1, "generated blocks are stale — run: npm --prefix packages/modev run generate -- --write")];
    }
  } catch (error) {
    return [finding("agents/shared-model.md", 1, error.message)];
  }
  return [];
}

/** 5. Every KB file stays inside the 78% read-window budget. */
export function budgetFindings(model) {
  const { registry } = model;
  if (!registry) return [];
  const cap = registry.budgetLines ?? 312;
  const out = [];
  for (const entry of Object.values(registry.layers)) {
    for (const file of new Set(Object.values(entry.files))) {
      const full = path.join(model.root, file);
      if (!existsSync(full)) continue;
      const lines = readFileSync(full, "utf8").split("\n").length - 1;
      if (lines > cap) out.push(finding(file, cap + 1, `${lines} lines > ${cap} (78% of a 400-line window)`));
    }
  }
  return out;
}
