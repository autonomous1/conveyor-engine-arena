// ARCHITECTURE: the KB coverage/staleness/health computations — the codemap's
// exported symbols joined to the graph's row symbols, the tag coverage, the stale
// rows, the line budgets and the ratchet baseline.
// Wiring: lints/kb-coverage.mjs, kb-stale.mjs, kb-symbols.mjs; check.mjs (the
// health line); cli.mjs (coverage [--write]); test/coverage.test.mjs.
// Order: computeCoverage loads the index, the four models and the registry; the
// baseline is read/written only by the CLI, never by a lint.
// Invariants: coverage is a per-layer join, not a global name match; the ratchet
// allows the baseline's uncovered set and fails on a new gap; the health line is
// informational and never changes the exit code.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadIndex } from "./index.mjs";
import { loadModels } from "./model-checks.mjs";

export const WINDOW_DAYS = 120;
export const BASELINE_REL = "packages/modev/data/coverage-baseline.json";
const finding = (file, line, message) => ({ file, line: Math.max(1, line), message });

/** The layer of a source file, or undefined for a file the KB does not model. */
export function layerOfFile(file) {
  if (file.startsWith("src/server/")) return "host";
  if (file.startsWith("src/shared/")) return "shared";
  if (file.startsWith("src/client/")) return "client";
  if (file.startsWith("packages/bot-client/src/")) return "bot";
  return undefined;
}

/** The repo path of a row's `file`, given the layer's path convention. */
export function resolveRowFile(layer, file) {
  if (layer === "bot") return `packages/bot-client/src/${file}`;
  if (file.startsWith("server/") || file.startsWith("client/")) return `src/${file}`;
  if (layer === "shared") return `src/shared/${file}`;
  return `src/${file}`;
}

function lineCount(root, rel) {
  return readFileSync(path.join(root, rel), "utf8").split("\n").length - 1;
}

function daysSince(date, now) {
  const at = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(at)) return 0;
  return Math.floor((now - at) / 86_400_000);
}

/**
 * The coverage, tag, stale, budget and health numbers.
 * @post A per-layer join (exports by file prefix, rows by graph symbol), or
 *       undefined when the graph/codemap/models are absent.
 */
export function computeCoverage(root) {
  const index = loadIndex(root);
  if (!index.graph || !index.codemap) return undefined;
  const model = loadModels(root);
  if (!model) return undefined;

  const rowsByLayer = { host: new Set(), shared: new Set(), client: new Set(), bot: new Set() };
  for (const node of index.graph.nodes) {
    if (node.symbol && rowsByLayer[node.layer]) rowsByLayer[node.layer].add(node.symbol);
  }

  const totals = { host: 0, shared: 0, client: 0, bot: 0 };
  const coveredByLayer = { host: [], shared: [], client: [], bot: [] };
  const uncoveredByLayer = { host: [], shared: [], client: [], bot: [] };
  for (const symbol of index.codemap.symbols) {
    if (symbol.local) continue;
    const layer = layerOfFile(symbol.file);
    if (!layer) continue;
    totals[layer] += 1;
    if (rowsByLayer[layer].has(symbol.name)) coveredByLayer[layer].push(symbol.name);
    else uncoveredByLayer[layer].push(symbol.name);
  }
  const layers = {};
  for (const layer of ["host", "shared", "client", "bot"]) {
    layers[layer] = {
      exports: totals[layer],
      covered: coveredByLayer[layer].length,
      uncovered: uncoveredByLayer[layer].sort(),
    };
  }

  // The tag coverage uses the matrix's rule: a tagged symbol is covered when any
  // row mentions it (an invariant row, a §13 container row or a prose field).
  const rowText = model.docs.flatMap((doc) => doc.doc.sections.flatMap((section) => section.rows.map((row) => JSON.stringify(row)))).join("\n");
  const tags = index.codemap.symbols.filter((symbol) => symbol.tags.some((tag) => tag.tag === "@invariant"));
  const tagCovered = tags.filter((symbol) => new RegExp(`\\b${symbol.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(rowText));
  const tagUncovered = tags.filter((symbol) => !tagCovered.includes(symbol));

  const taggedRows = model.docs.reduce(
    (sum, doc) => sum + doc.doc.sections.reduce((n, section) => n + section.rows.filter((row) => row.tag === "@invariant").length, 0),
    0,
  );

  const now = Date.now();
  let rows = 0;
  let staleRows = 0;
  for (const doc of model.docs) {
    for (const section of doc.doc.sections) {
      for (const row of section.rows) {
        rows += 1;
        const match = /^(\d{4}-\d{2}-\d{2})/.exec(row.verified ?? "");
        if (match && daysSince(match[1], now) > WINDOW_DAYS) staleRows += 1;
      }
    }
  }

  const cap = model.registry?.budgetLines ?? 312;
  const files = new Set();
  for (const entry of Object.values(model.registry?.layers ?? {})) {
    for (const file of Object.values(entry.files ?? {})) files.add(file);
  }
  for (const view of model.registry?.views ?? []) files.add(view.file);
  let worst = null;
  let nearCap = 0;
  for (const file of files) {
    if (!existsSync(path.join(root, file))) continue;
    const lines = lineCount(root, file);
    if (!worst || lines > worst.lines) worst = { file, lines, cap, free: cap - lines };
    if (lines / cap >= 0.82) nearCap += 1;
  }

  const exportsTotal = Object.values(layers).reduce((sum, layer) => sum + layer.exports, 0);
  const coveredTotal = Object.values(layers).reduce((sum, layer) => sum + layer.covered, 0);
  return {
    layers,
    tags: { total: tags.length, covered: tagCovered.length, uncovered: tagUncovered.map((symbol) => symbol.name).sort() },
    taggedRows,
    rows,
    staleRows,
    worst,
    nearCap,
    exportsTotal,
    coveredTotal,
    percent: exportsTotal === 0 ? 0 : Number(((coveredTotal / exportsTotal) * 100).toFixed(1)),
  };
}

/** The one-line health summary the runner prints after the lints. */
export function healthLine(coverage) {
  const worst = coverage.worst
    ? `worst ${coverage.worst.file.replace(/^agents\//, "").replace(/\.md$/, "")} ${coverage.worst.lines}/${coverage.worst.cap} (${coverage.worst.free} free)`
    : "worst —";
  return `modev: KB health — ${coverage.coveredTotal}/${coverage.exportsTotal} exports (${coverage.percent}%), ${coverage.taggedRows} tagged rows / ${coverage.tags.uncovered.length} tag gaps, ${coverage.staleRows} stale rows, ${worst}, ${coverage.nearCap} near the cap`;
}

/** The committed baseline shape: the allowed gaps per layer + the tag numbers. */
export function baselineData(coverage, verifiedAt) {
  const layers = {};
  for (const [layer, data] of Object.entries(coverage.layers)) {
    layers[layer] = { exports: data.exports, covered: data.covered, uncovered: data.uncovered };
  }
  return {
    v: 1,
    verifiedAt,
    layers,
    tags: { total: coverage.tags.total, covered: coverage.tags.covered, taggedRows: coverage.taggedRows, uncovered: coverage.tags.uncovered },
  };
}

export function readBaseline(root) {
  const file = path.join(root, BASELINE_REL);
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, "utf8"));
}

export function writeBaseline(root, coverage, verifiedAt) {
  const data = baselineData(coverage, verifiedAt);
  writeFileSync(path.join(root, BASELINE_REL), `${JSON.stringify(data, null, 2)}\n`);
  return data;
}

/** The ratchet: a current uncovered export outside the baseline's set is a new gap. */
export function coverageFindings(root) {
  const coverage = computeCoverage(root);
  if (!coverage) return [];
  const baseline = readBaseline(root);
  if (!baseline) return [finding(BASELINE_REL, 1, "the coverage baseline is missing — run: npm --prefix packages/modev run coverage")];
  const out = [];
  for (const [layer, current] of Object.entries(coverage.layers)) {
    const base = baseline.layers?.[layer];
    if (!base) {
      out.push(finding(BASELINE_REL, 1, `${layer}: the baseline has no layer`));
      continue;
    }
    const allowed = new Set(base.uncovered ?? []);
    const gaps = current.uncovered.filter((name) => !allowed.has(name));
    if (gaps.length > 0) {
      const shown = gaps.slice(0, 6).join(", ") + (gaps.length > 6 ? " …" : "");
      out.push(finding(BASELINE_REL, 1, `${layer}: ${gaps.length} uncovered export(s) outside the baseline: ${shown}`));
    }
  }
  return out;
}

/** Every row whose `verified` date is older than the window. */
export function staleFindings(root, now = Date.now()) {
  const model = loadModels(root);
  if (!model) return [];
  const out = [];
  for (const doc of model.docs) {
    for (const section of doc.doc.sections) {
      for (const row of section.rows) {
        const match = /^(\d{4}-\d{2}-\d{2})/.exec(row.verified ?? "");
        if (!match) continue;
        const days = daysSince(match[1], now);
        if (days > WINDOW_DAYS) {
          out.push({ file: doc.yamlRel, line: doc.lineOfId.get(row.id) ?? 1, message: `${row.id}: verified ${days} days ago (> ${WINDOW_DAYS}); re-read the row` });
        }
      }
    }
  }
  return out;
}

/** Every invariant row's symbol resolves (a top-level or dotted root) and its file exists. */
export function symbolFindings(root) {
  const model = loadModels(root);
  if (!model) return [];
  const index = loadIndex(root);
  const names = new Set(index.codemap.symbols.map((symbol) => symbol.name));
  const hasSourceTree = existsSync(path.join(root, "src"));
  const out = [];
  for (const doc of model.docs) {
    for (const section of doc.doc.sections) {
      if (section.kind !== "invariant") continue;
      for (const row of section.rows) {
        const rootName = String(row.symbol).split(".")[0];
        if (!names.has(rootName)) {
          out.push({ file: doc.yamlRel, line: doc.lineOfId.get(row.id) ?? 1, message: `${row.id}: symbol ${row.symbol} does not resolve in the codemap` });
        }
        if (row.file && hasSourceTree) {
          const rel = resolveRowFile(doc.layer, row.file);
          if (!existsSync(path.join(root, rel))) {
            out.push({ file: doc.yamlRel, line: doc.lineOfId.get(row.id) ?? 1, message: `${row.id}: file ${rel} does not exist` });
          }
        }
      }
    }
  }
  return out;
}
