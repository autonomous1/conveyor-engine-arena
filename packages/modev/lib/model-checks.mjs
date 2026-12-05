// ARCHITECTURE: the K2 model checks — schema, trace links, section registry,
// generated tables, the matrix freshness and the read-window budget — shared by
// the lints, the standalone `validate.mjs` and the tests.
// Wiring: lints/kb-schema.mjs, kb-trace.mjs, kb-registry.mjs, kb-generated.mjs,
// kb-matrix.mjs; validate.mjs; test/trace.test.mjs.
// Order: each function loads what it needs from the repo root; none mutates.
// Invariants: a finding is `{ file, line, message }` (the check.mjs contract); a
// repo without the four models skips the model lints; the trace check reads the
// codemap and decisions but never writes them.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseYaml } from "./yaml.mjs";
import { readCodemap } from "./parse-codemap.mjs";
import { GRAPH_REL, LAYERS, MATRIX_REL, regenerate, renderGraph, renderMatrix } from "../generate.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA = path.join(HERE, "..", "schema", "schema.json");
const finding = (file, line, message) => ({ file, line: Math.max(1, line), message });

/** Load the four models, the schema and the registry, or undefined when the repo has none. */
export function loadModels(root) {
  const docs = [];
  for (const entry of LAYERS) {
    const yamlPath = path.join(root, entry.yaml);
    if (!existsSync(yamlPath)) return undefined;
    const text = readFileSync(yamlPath, "utf8");
    const doc = parseYaml(text);
    const lineOfId = new Map();
    text.split("\n").forEach((line, index) => {
      const match = /^\s*-\s*id:\s*"?([^"\n]+)"?/.exec(line);
      if (match) lineOfId.set(match[1], index + 1);
    });
    const markdownPath = path.join(root, entry.markdown);
    docs.push({
      layer: entry.layer,
      yamlRel: entry.yaml,
      markdownRel: entry.markdown,
      text,
      doc,
      lineOfId,
      markdown: existsSync(markdownPath) ? readFileSync(markdownPath, "utf8") : undefined,
    });
  }
  const registryPath = path.join(root, "agents/sections.json");
  const registry = existsSync(registryPath) ? JSON.parse(readFileSync(registryPath, "utf8")) : undefined;
  const schema = JSON.parse(readFileSync(SCHEMA, "utf8"));
  return { root, docs, schema, registry };
}

/** 1. Every record matches `schema.json`'s shape, its id names its section, and the trace formats hold. */
export function schemaFindings(model) {
  const { docs, schema, registry } = model;
  const out = [];
  const at = (doc, id, message) => finding(doc.yamlRel, doc.lineOfId.get(id) ?? 1, message);

  const kinds = schema.$defs.section.properties.kind.enum;
  const relationTypes = schema.$defs.relation.properties.type.enum;
  const idPattern = new RegExp(schema.$defs.id.pattern);
  const targetPattern = new RegExp(schema.$defs.relation.properties.target.pattern);
  const traceTest = new RegExp(schema.$defs.traceTest.pattern);
  const traceTag = new Set(schema.$defs.traceTag.enum);
  const traceDecision = new RegExp(schema.$defs.traceDecision.pattern);
  const traceVerified = new RegExp(schema.$defs.traceVerified.pattern);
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
  const allIds = new Set();
  for (const doc of docs) {
    for (const section of doc.doc.sections ?? []) {
      for (const row of section.rows ?? []) {
        if (typeof row.id === "string") allIds.add(row.id);
      }
    }
  }
  const known = (target) => {
    if (target.startsWith("KB-")) return allIds.has(target);
    if (!registry) return true;
    const [layer, n] = target.split(":");
    return (registry.layers[layer]?.sections ?? []).some((section) => section.n === n && section.status === "active");
  };

  const ids = new Set();
  for (const doc of docs) {
    if (doc.doc.v !== 1) out.push(at(doc, null, `v must be 1, got ${JSON.stringify(doc.doc.v)}`));
    if (!schema.properties.layer.enum.includes(doc.doc.layer)) out.push(at(doc, null, `layer ${JSON.stringify(doc.doc.layer)} is not one of ${schema.properties.layer.enum.join("|")}`));
    if (doc.doc.layer !== doc.layer) out.push(at(doc, null, `layer ${JSON.stringify(doc.doc.layer)} does not match ${doc.layer}`));
    if (!Array.isArray(doc.doc.sections) || doc.doc.sections.length === 0) out.push(at(doc, null, "sections must be a non-empty array"));

    const seen = new Set();
    for (const section of doc.doc.sections ?? []) {
      if (!kinds.includes(section.kind)) out.push(at(doc, null, `§${section.n}: unknown kind ${JSON.stringify(section.kind)}`));
      if (seen.has(section.n)) out.push(at(doc, null, `§${section.n}: duplicate section`));
      seen.add(section.n);
      if (typeof section.title !== "string" || section.title.length === 0) out.push(at(doc, null, `§${section.n}: title is empty`));
      if (!Array.isArray(section.rows) || section.rows.length === 0) out.push(at(doc, null, `§${section.n}: rows is empty`));
      const expected = section.kind === "test_pin"
        ? `KB-${doc.layer}-${section.n.replace(/\.pins$/, "")}-pin-`
        : `KB-${doc.layer}-${section.n}-`;
      for (const [index, row] of (section.rows ?? []).entries()) {
        const where = `${section.n} row ${index + 1}`;
        if (typeof row.id !== "string" || !idPattern.test(row.id)) out.push(at(doc, null, `${where}: bad id ${JSON.stringify(row.id)}`));
        else if (!row.id.startsWith(`KB-${doc.layer}-`)) out.push(at(doc, row.id, `${where}: id layer does not match ${doc.layer}`));
        else if (!row.id.startsWith(expected)) out.push(at(doc, row.id, `${where}: id ${row.id} does not name §${section.n} (expected ${expected}…)`));
        else if (ids.has(row.id)) out.push(at(doc, row.id, `${where}: duplicate id ${row.id}`));
        else ids.add(row.id);
        for (const field of required[section.kind] ?? []) {
          const value = row[field];
          if (value === undefined || value === null) out.push(at(doc, row.id ?? null, `${where}: missing ${field}`));
          else if (field !== "class" && typeof value !== "string") out.push(at(doc, row.id ?? null, `${where}: ${field} must be a string`));
          else if (typeof value === "string" && value.length === 0) out.push(at(doc, row.id ?? null, `${where}: ${field} is empty`));
        }
        for (const field of Object.keys(row)) {
          if (!(allowed[section.kind] ?? []).includes(field)) out.push(at(doc, row.id ?? null, `${where}: unknown field ${field}`));
        }
        if (section.kind === "state" && !["S", "B", "X"].includes(row.class)) out.push(at(doc, row.id ?? null, `${where}: class must be S|B|X`));
        if (typeof row.test === "string" && !traceTest.test(row.test)) out.push(at(doc, row.id ?? null, `${where}: bad test ${JSON.stringify(row.test)}`));
        if (!traceTag.has(row.tag)) out.push(at(doc, row.id ?? null, `${where}: tag must be @invariant or —`));
        if (typeof row.decision === "string" && !traceDecision.test(row.decision)) out.push(at(doc, row.id ?? null, `${where}: bad decision ${JSON.stringify(row.decision)}`));
        if (typeof row.verified === "string" && !traceVerified.test(row.verified)) out.push(at(doc, row.id ?? null, `${where}: bad verified ${JSON.stringify(row.verified)}`));
        for (const relation of row.relations ?? []) {
          if (!relationTypes.includes(relation.type)) out.push(at(doc, row.id ?? null, `${where}: relation type ${JSON.stringify(relation.type)}`));
          if (typeof relation.target !== "string" || !targetPattern.test(relation.target)) out.push(at(doc, row.id ?? null, `${where}: target ${JSON.stringify(relation.target)} is not layer:§ or a KB row ID`));
          else if (!known(relation.target)) out.push(at(doc, row.id ?? null, `${where}: target ${relation.target} is not an active section or a known row`));
          if (relation.note !== undefined && (typeof relation.note !== "string" || relation.note.length === 0)) out.push(at(doc, row.id ?? null, `${where}: relation note must be a non-empty string`));
        }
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
  const headingsIn = (file) => {
    const lines = readFileSync(file, "utf8").split("\n");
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

/** 3. The marked blocks in the four model files equal their YAML render. */
export function generatedFindings(model) {
  const out = [];
  for (const doc of model.docs) {
    if (doc.markdown === undefined) {
      out.push(finding(doc.markdownRel, 1, "generated file is missing"));
      continue;
    }
    try {
      const expected = regenerate(doc.markdown, doc.doc);
      if (expected !== doc.markdown) out.push(finding(doc.markdownRel, 1, "generated blocks are stale — run: npm --prefix packages/modev run generate -- --write"));
    } catch (error) {
      out.push(finding(doc.markdownRel, 1, error.message));
    }
  }
  return out;
}

/** 4. Every row's trace links resolve: test file/name, D#, and the code @invariant join. */
export function traceFindings(model) {
  const out = [];
  const decisionsPath = path.join(model.root, "agents/decisions.md");
  const decisions = existsSync(decisionsPath) ? readFileSync(decisionsPath, "utf8") : "";
  const hasDecision = (id) => new RegExp(`^## ${id}\\b`, "m").test(decisions);
  let codemap;
  try {
    codemap = readCodemap(model.root);
  } catch {
    codemap = { files: new Map(), symbols: [] };
  }
  const byName = new Map(codemap.symbols.map((symbol) => [symbol.name, symbol]));
  const testNameIn = (file, name) => {
    try {
      return new RegExp(`\\btest\\(\\s*["']${name}["']`).test(readFileSync(file, "utf8"));
    } catch {
      return false;
    }
  };

  for (const doc of model.docs) {
    const at = (id, message) => finding(doc.yamlRel, doc.lineOfId.get(id) ?? 1, message);
    for (const section of doc.doc.sections ?? []) {
      for (const row of section.rows ?? []) {
        if (typeof row.test === "string" && row.test !== "—" && !row.test.startsWith("land")) {
          for (const ref of row.test.split(", ")) {
            const match = /^test\/(.+?)(?:::([A-Za-z0-9_]+))?$/.exec(ref);
            if (!match) {
              out.push(at(row.id, `bad test ref ${JSON.stringify(ref)}`));
              continue;
            }
            const file = path.join(model.root, "test", match[1]);
            if (!existsSync(file)) {
              out.push(at(row.id, `test file test/${match[1]} does not exist`));
              continue;
            }
            if (match[2] && !testNameIn(file, match[2])) out.push(at(row.id, `test/${match[1]} has no test named ${match[2]}`));
          }
        }
        if (row.decision !== "—" && !hasDecision(row.decision)) out.push(at(row.id, `decision ${row.decision} is not in agents/decisions.md`));

        if (section.kind !== "invariant") continue;
        const symbol = byName.get(row.symbol);
        const tag = symbol?.tags.find((item) => item.tag === "@invariant");
        if (row.tag === "@invariant") {
          if (!symbol) out.push(at(row.id, `symbol ${row.symbol} is not in the codemap`));
          else if (!tag) out.push(at(row.id, `symbol ${row.symbol} has no @invariant tag in the codemap`));
          else {
            const pin = /\(test:\s*([A-Za-z0-9_]+)\)/.exec(tag.text)?.[1];
            const lands = /\(test lands ([^)]+)\)/.exec(tag.text)?.[1];
            const rowName = row.test === "—" ? undefined : row.test.split("::")[1];
            if (pin && rowName && pin !== rowName) out.push(at(row.id, `row test pin ${rowName} disagrees with the code's ${pin}`));
            if (pin && !rowName && !/^land/.test(row.test ?? "")) out.push(at(row.id, `row has no test pin but the code's tag names ${pin}`));
            if (lands && !/^land/.test(row.test ?? "")) out.push(at(row.id, `row does not record the code's deferral (${lands})`));
          }
        } else if (tag) {
          out.push(at(row.id, `row says tag — but ${row.symbol} carries @invariant`));
        }
      }
    }
  }
  return out;
}

/** 5. `agents/KB-TRACE.md` is the matrix rendered from the four models. */
export function matrixFindings(model) {
  const full = path.join(model.root, MATRIX_REL);
  if (!existsSync(full)) return [finding(MATRIX_REL, 1, "the matrix is missing — run: npm --prefix packages/modev run generate -- --write")];
  let codemap;
  try {
    codemap = readCodemap(model.root);
  } catch {
    codemap = { files: new Map(), symbols: [] };
  }
  let expected;
  try {
    expected = renderMatrix(model.docs, codemap);
  } catch (error) {
    return [finding(MATRIX_REL, 1, error.message)];
  }
  if (readFileSync(full, "utf8") !== expected) {
    return [finding(MATRIX_REL, 1, "the matrix is stale — run: npm --prefix packages/modev run generate -- --write")];
  }
  return [];
}

/** 6. `agents/KB-GRAPH.json` is the graph rendered from the four models. */
export function graphFindings(model) {
  const full = path.join(model.root, GRAPH_REL);
  if (!existsSync(full)) return [finding(GRAPH_REL, 1, "the graph is missing — run: npm --prefix packages/modev run generate -- --write")];
  let expected;
  try {
    expected = `${JSON.stringify(renderGraph(model.docs), null, 2)}\n`;
  } catch (error) {
    return [finding(GRAPH_REL, 1, error.message)];
  }
  if (readFileSync(full, "utf8") !== expected) {
    return [finding(GRAPH_REL, 1, "the graph is stale — run: npm --prefix packages/modev run generate -- --write")];
  }
  return [];
}

/** 7. Every X row names at least one relation whose target is in another layer. */
export function crossLayerFindings(model) {
  const out = [];
  for (const doc of model.docs) {
    for (const section of doc.doc.sections ?? []) {
      for (const row of section.rows ?? []) {
        if (row.class !== "X") continue;
        const cross = (row.relations ?? []).some((relation) => {
          const layer = relation.target.startsWith("KB-") ? relation.target.split("-")[1] : relation.target.split(":")[0];
          return layer !== doc.layer;
        });
        if (!cross) out.push(finding(doc.yamlRel, doc.lineOfId.get(row.id) ?? 1, `${row.id} is an X row with no cross-layer relation`));
      }
    }
  }
  return out;
}

/** 8. Every KB file stays inside the 78% read-window budget. */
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
