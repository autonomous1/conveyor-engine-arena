// ARCHITECTURE: the K1 model generator — renders the YAML reference records into
// the marked table blocks of `agents/shared-model.md`, so the rows have one
// source and the table cannot drift from it.
// Wiring: `check.mjs`'s kb-generated lint and `validate.mjs` import it; the
// `generate` script runs it (check mode by default, `--write` rewrites).
// Order: parse the YAML, then replace each `<!-- generated: layer.N -->` block;
// a missing marker is an error, not a silent skip.
// Invariants: a block is a pure function of the YAML — same rows, same order,
// same text; the prose between blocks is never touched.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseYaml } from "./lib/yaml.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const MARKDOWN = path.join(ROOT, "agents/shared-model.md");
const YAML = path.join(HERE, "data/shared-model.yaml");
const MARKDOWN_REL = "agents/shared-model.md";
const YAML_REL = "packages/modev/data/shared-model.yaml";

const STATE_COLUMNS = ["tag", "state", "container / owner", "element type", "key → value", "written by", "lifetime"];
const ENTITY_COLUMNS = ["entity", "shared factory / type", "host container", "client copy", "test"];

/** Render one row set to its Markdown block (no markers). */
export function renderBlock(section) {
  const lines = [];
  if (section.kind === "invariant") {
    for (const row of section.rows) {
      const statement = String(row.statement).replace(/\.$/, "");
      lines.push(`- \`${row.symbol}\` — ${statement} (\`${row.file}\`).`);
    }
    return lines.join("\n");
  }
  if (section.kind === "test_pin") {
    lines.push("| Convention | Test pins the pair |");
    lines.push("|---|---|");
    for (const row of section.rows) lines.push(`| ${row.convention} | ${row.pinned} |`);
    return lines.join("\n");
  }
  if (section.kind === "state") {
    lines.push(`| ${STATE_COLUMNS.join(" | ")} |`);
    lines.push("|---|---|---|---|---|---|---|");
    for (const row of section.rows) {
      lines.push(`| ${row.class} | ${row.state} | ${row.owner} | ${row.element} | ${row.keyValue} | ${row.writer} | ${row.lifetime} |`);
    }
    return lines.join("\n");
  }
  if (section.kind === "entity") {
    lines.push(`| ${ENTITY_COLUMNS.join(" | ")} |`);
    lines.push("|---|---|---|---|---|");
    for (const row of section.rows) {
      lines.push(`| ${row.entity} | ${row.factory} | ${row.hostContainer} | ${row.clientCopy} | ${row.test} |`);
    }
    return lines.join("\n");
  }
  throw new Error(`generate: unknown section kind ${section.kind} (${section.n})`);
}

/** Every section key a Markdown file must carry a marker for. */
export function sectionKeys(doc) {
  return doc.sections.map((section) => `${doc.layer}.${section.n}`);
}

/**
 * Replace the content between each marker pair.
 * @post A missing marker or an unknown section key is an error, not a silent skip.
 */
export function regenerate(markdown, doc) {
  let out = markdown;
  for (const section of doc.sections) {
    const key = `${doc.layer}.${section.n}`;
    const begin = `<!-- generated: ${key} -->`;
    const end = "<!-- /generated -->";
    const start = out.indexOf(begin);
    if (start < 0) throw new Error(`generate: missing marker ${begin}`);
    const finish = out.indexOf(end, start);
    if (finish < 0) throw new Error(`generate: missing end marker after ${begin}`);
    out = out.slice(0, start + begin.length) + "\n" + renderBlock(section) + "\n" + out.slice(finish);
  }
  return out;
}

/** Read the pilot document. */
export function loadModel() {
  const doc = parseYaml(readFileSync(YAML, "utf8"));
  if (doc.v !== 1) throw new Error(`generate: unsupported v ${doc.v}`);
  return doc;
}

function main() {
  const doc = loadModel();
  const before = readFileSync(MARKDOWN, "utf8");
  const after = regenerate(before, doc);
  if (process.argv.includes("--write")) {
    if (after !== before) writeFileSync(MARKDOWN, after);
    console.log(`generate: wrote ${sectionKeys(doc).length} blocks to ${MARKDOWN_REL}`);
    return;
  }
  if (after !== before) {
    console.error(`generate: ${MARKDOWN_REL} is stale (run: npm --prefix packages/modev run generate -- --write)`);
    process.exit(1);
  }
  console.log(`generate: ${MARKDOWN_REL} is current`);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
