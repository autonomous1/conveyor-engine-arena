// ARCHITECTURE: the K2 model generator — renders the four YAML sources into the
// marked blocks of `agents/host-model.md`, `shared-model.md`, `client-model.md`
// and `bot-kb.md`, and generates `agents/KB-TRACE.md` from the same rows plus the
// codemap, so the tables and the matrix cannot drift from the data.
// Wiring: `check.mjs`'s kb-generated/kb-matrix lints, `validate.mjs` and the
// `generate` script import it; `--write` rewrites, the default checks.
// Order: parse the YAML, replace each marker block, then render the matrix; a
// missing marker or file is an error, not a silent skip.
// Invariants: a block is a pure function of its YAML — same rows, same order, same
// text; the prose between blocks is never touched; a table cell escapes `|`.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseYaml } from "./lib/yaml.mjs";
import { readCodemap } from "./lib/parse-codemap.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");

export const LAYERS = [
  { layer: "host", yaml: "packages/modev/data/host-model.yaml", markdown: "agents/host-model.md" },
  { layer: "shared", yaml: "packages/modev/data/shared-model.yaml", markdown: "agents/shared-model.md" },
  { layer: "client", yaml: "packages/modev/data/client-model.yaml", markdown: "agents/client-model.md" },
  { layer: "bot", yaml: "packages/modev/data/bot-model.yaml", markdown: "agents/bot-model.md" },
];

export const MATRIX_REL = "agents/KB-TRACE.md";
export const GRAPH_REL = "agents/KB-GRAPH.json";

const STATE_COLUMNS = ["tag", "state", "container / owner", "element type", "key → value", "written by", "lifetime"];
const ENTITY_COLUMNS = ["entity", "shared factory / type", "host container", "client copy", "test"];

function cell(value) {
  return String(value ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

/** Render one row set to its Markdown block (no markers). */
export function renderBlock(section) {
  const lines = [];
  if (section.kind === "invariant") {
    lines.push("| ID | symbol | statement | test | tag | D# | verified |");
    lines.push("|---|---|---|---|---|---|---|");
    for (const row of section.rows) {
      const statement = String(row.statement).replace(/\.$/, "");
      lines.push(
        `| ${cell(row.id)} | \`${row.symbol}\` | ${cell(statement)} | ${cell(row.test)} | ${cell(row.tag)} | ${cell(row.decision)} | ${cell(row.verified)} |`,
      );
    }
    return lines.join("\n");
  }
  if (section.kind === "test_pin") {
    lines.push("| ID | Convention | Test pins the pair | verified |");
    lines.push("|---|---|---|---|");
    for (const row of section.rows) {
      lines.push(`| ${cell(row.id)} | ${cell(row.convention)} | ${cell(row.pinned)} | ${cell(row.verified)} |`);
    }
    return lines.join("\n");
  }
  if (section.kind === "state") {
    lines.push(`| ID | ${STATE_COLUMNS.join(" | ")} |`);
    lines.push("|---|---|---|---|---|---|---|---|");
    for (const row of section.rows) {
      lines.push(
        `| ${cell(row.id)} | ${cell(row.class)} | ${cell(row.state)} | ${cell(row.owner)} | ${cell(row.element)} | ${cell(row.keyValue)} | ${cell(row.writer)} | ${cell(row.lifetime)} |`,
      );
    }
    return lines.join("\n");
  }
  if (section.kind === "entity") {
    lines.push(`| ID | ${ENTITY_COLUMNS.join(" | ")} |`);
    lines.push("|---|---|---|---|---|---|");
    for (const row of section.rows) {
      lines.push(
        `| ${cell(row.id)} | ${cell(row.entity)} | ${cell(row.factory)} | ${cell(row.hostContainer)} | ${cell(row.clientCopy)} | ${cell(row.test)} |`,
      );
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

/** Load all four YAML documents and their Markdown companions. */
export function loadDocs(root = ROOT) {
  return LAYERS.map((entry) => {
    const yamlPath = path.join(root, entry.yaml);
    if (!existsSync(yamlPath)) throw new Error(`generate: missing ${entry.yaml}`);
    const text = readFileSync(yamlPath, "utf8");
    const doc = parseYaml(text);
    if (doc.v !== 1) throw new Error(`generate: ${entry.yaml}: unsupported v ${doc.v}`);
    if (doc.layer !== entry.layer) throw new Error(`generate: ${entry.yaml}: layer ${JSON.stringify(doc.layer)} != ${entry.layer}`);
    const markdownPath = path.join(root, entry.markdown);
    return {
      ...entry,
      doc,
      text,
      markdownRel: entry.markdown,
      markdownPath,
      markdown: existsSync(markdownPath) ? readFileSync(markdownPath, "utf8") : undefined,
    };
  });
}

/** The codemap is optional in a fixture; an absent map means no gap rows. */
function loadCodemap(root) {
  try {
    return readCodemap(root);
  } catch {
    return { files: new Map(), symbols: [] };
  }
}

function pinOf(symbol) {
  const tag = symbol.tags.find((item) => item.tag === "@invariant");
  if (!tag) return "—";
  const test = /\(test:\s*([A-Za-z0-9_]+)\)/.exec(tag.text)?.[1];
  if (test) return test;
  const lands = /\(test lands ([^)]+)\)/.exec(tag.text)?.[1];
  return lands ? `lands ${lands}` : "—";
}

/**
 * Render the traceability matrix.
 * @post One generated file: the summary, the invariant rows and the code-tag gaps.
 */
export function renderMatrix(docs, codemap = { files: new Map(), symbols: [] }) {
  const rows = docs.flatMap((entry) =>
    entry.doc.sections.flatMap((section) =>
      section.rows.map((row) => ({ ...row, layer: entry.layer, section: section.n, kind: section.kind })),
    ),
  );
  const invariants = rows.filter((row) => row.kind === "invariant");
  const tagged = rows.filter((row) => row.tag === "@invariant");
  const tested = rows.filter((row) => row.test && row.test !== "—" && !/^land/.test(row.test));
  const deferred = rows.filter((row) => /^land/.test(row.test ?? ""));
  const decided = rows.filter((row) => row.decision !== "—");
  const verified = rows.filter((row) => row.verified !== "—");
  // A tagged symbol is covered when any row names it (not only an invariant row:
  // a §13 container row that names the symbol is the KB row the gap refers to).
  const rowText = rows.map((row) => JSON.stringify(row)).join("\n");
  const covered = (name) => new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(rowText);
  const gaps = (codemap.symbols ?? []).filter(
    (symbol) => symbol.tags.some((tag) => tag.tag === "@invariant") && !covered(symbol.name),
  );

  const lines = [
    "# KB traceability matrix",
    "",
    "Generated by `npm --prefix packages/modev run generate -- --write` from",
    "`packages/modev/data/*.yaml` plus `agents/codemap.md`. Do not edit by hand:",
    "`kb-matrix` fails when this file is stale. A tagged symbol is covered when any",
    "KB row names it.",
    "",
    `**Summary:** ${rows.length} rows (${invariants.length} invariants); ${tagged.length} tagged; ${tested.length} tested; ${deferred.length} deferred; ${decided.length} decided; ${verified.length} verified; ${gaps.length} code \`@invariant\` tags without a KB row.`,
    "",
    "## Invariant rows",
    "",
    "| ID | layer § | symbol | file | @invariant | test | D# | verified |",
    "|---|---|---|---|---|---|---|---|",
    ...invariants.map(
      (row) =>
        `| ${cell(row.id)} | ${cell(`${row.layer} §${row.section}`)} | \`${row.symbol}\` | ${cell(row.file)} | ${cell(row.tag)} | ${cell(row.test)} | ${cell(row.decision)} | ${cell(row.verified)} |`,
    ),
    "",
    "## Gaps — code `@invariant` tags with no KB row",
    "",
  ];
  if (gaps.length === 0) {
    lines.push("Every code `@invariant` tag has a KB row.");
  } else {
    lines.push("| symbol | file | test pin |");
    lines.push("|---|---|---|");
    for (const symbol of gaps) {
      lines.push(`| \`${symbol.name}\` | ${cell(symbol.file)} | ${cell(pinOf(symbol))} |`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

/** The section's `**Owns:**` line, or "" when the Markdown is absent. */
function ownsFor(markdown, n) {
  if (!markdown) return "";
  const lines = markdown.split("\n");
  const heading = new RegExp(`^#{2,3} ${n.replace(/\./g, "\\.")}(?:\\.|\\s)`);
  const start = lines.findIndex((line) => heading.test(line));
  if (start < 0) return "";
  for (let i = start + 1; i < lines.length && !/^#{2,3} /.test(lines[i]); i++) {
    const match = /^\*\*Owns:\*\*\s*(.*)$/.exec(lines[i]);
    if (match) return match[1].trim();
  }
  return "";
}

/** A subsection inherits the chapter's `**Owns:**` when it has none of its own. */
function ownsOf(markdown, n) {
  const direct = ownsFor(markdown, n);
  if (direct) return direct;
  const parent = n.split(".")[0];
  return parent === n ? "" : ownsFor(markdown, parent);
}

/**
 * Render the typed KB graph: every row is a node, every relation an edge, every
 * section a summary (owns + S/B/X counts + invariant IDs + outgoing edges).
 * @post Deterministic JSON: same YAML, same graph.
 */
export function renderGraph(docs) {
  const nodes = [];
  const sections = [];
  const edges = [];
  for (const entry of docs) {
    for (const section of entry.doc.sections) {
      const counts = { S: 0, B: 0, X: 0 };
      const invariants = [];
      let edgeCount = 0;
      for (const row of section.rows) {
        if (row.class) counts[row.class] += 1;
        if (section.kind === "invariant") invariants.push(row.id);
        nodes.push({
          id: row.id,
          layer: entry.layer,
          section: section.n,
          kind: section.kind,
          symbol: row.symbol ?? row.entity ?? row.state ?? row.convention ?? null,
          class: row.class ?? null,
          file: row.file ?? null,
        });
        for (const relation of row.relations ?? []) {
          const targetLayer = relation.target.startsWith("KB-")
            ? relation.target.split("-")[1]
            : relation.target.split(":")[0];
          edges.push({
            from: row.id,
            to: relation.target,
            type: relation.type,
            note: relation.note ?? "",
            crossLayer: targetLayer !== entry.layer,
          });
          edgeCount += 1;
        }
      }
      sections.push({
        layer: entry.layer,
        n: section.n,
        title: section.title,
        owns: ownsOf(entry.markdown, section.n),
        counts,
        invariants,
        edges: edgeCount,
      });
    }
  }
  return { v: 1, nodes, sections, edges };
}

/** Check or write every generated file. */
export function runGenerator({ root = ROOT, write = false, log = console.log } = {}) {
  const docs = loadDocs(root);
  const stale = [];
  for (const entry of docs) {
    if (entry.markdown === undefined) {
      stale.push(entry.markdownPath);
      continue;
    }
    const after = regenerate(entry.markdown, entry.doc);
    if (write) {
      if (after !== entry.markdown) writeFileSync(entry.markdownPath, after);
      log(`generate: wrote ${sectionKeys(entry.doc).length} blocks to ${entry.markdownRel}`);
    } else if (after !== entry.markdown) {
      stale.push(entry.markdownPath);
    }
  }
  const matrix = renderMatrix(docs, loadCodemap(root));
  const matrixPath = path.join(root, MATRIX_REL);
  const current = existsSync(matrixPath) ? readFileSync(matrixPath, "utf8") : undefined;
  if (write) {
    if (current !== matrix) writeFileSync(matrixPath, matrix);
    log(`generate: wrote ${MATRIX_REL}`);
  } else if (current !== matrix) {
    stale.push(MATRIX_REL);
  }
  const graph = `${JSON.stringify(renderGraph(docs), null, 2)}\n`;
  const graphPath = path.join(root, GRAPH_REL);
  const currentGraph = existsSync(graphPath) ? readFileSync(graphPath, "utf8") : undefined;
  if (write) {
    if (currentGraph !== graph) writeFileSync(graphPath, graph);
    log(`generate: wrote ${GRAPH_REL}`);
  } else if (currentGraph !== graph) {
    stale.push(GRAPH_REL);
  }
  return stale;
}

function main() {
  const write = process.argv.includes("--write");
  let stale;
  try {
    stale = runGenerator({ write });
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  if (write) return;
  if (stale.length > 0) {
    for (const file of stale) console.error(`generate: ${file} is stale`);
    console.error("generate: run: npm --prefix packages/modev run generate -- --write");
    process.exit(1);
  }
  console.log("generate: all generated files are current");
}

if (import.meta.url === `file://${process.argv[1]}`) main();
