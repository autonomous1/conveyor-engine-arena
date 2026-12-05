#!/usr/bin/env node
// ARCHITECTURE: the `modev` command line — exact symbol lookup, KB section
// slices, entity rows, substring discovery, and the drift report, all over the
// generated codemap and the KB markdown. Read-only: it never writes agents/.
// Wiring: `node packages/modev/cli.mjs <cmd>`; tests import this file's main().
// Invariants: `query symbol` is exact (no fuzzy guess); a miss exits 1 without
// output; every query is logged to $MODEV_CACHE or packages/modev/.cache/queries.jsonl,
// never to the repo.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drift, findFiles, findSymbols, findText, loadIndex, queryEntity, queryRelation, querySection, querySummary } from "./lib/index.mjs";
import { loadModels } from "./lib/model-checks.mjs";
import { computeCoverage, healthLine, writeBaseline } from "./lib/coverage.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// The query log is a cache, not content: a temp dir in tests, the package's
// `.cache` in normal use. Never the repo root.
const CACHE_DIR = process.env.MODEV_CACHE ? path.resolve(process.env.MODEV_CACHE) : path.join(HERE, ".cache");
const DEFAULT_ROOT = path.resolve(HERE, "../..");
let optsRoot = DEFAULT_ROOT;

const USAGE = `modev — query the codemap and the KBs without reading them

  node packages/modev/cli.mjs query symbol <name> [--file <substr>] [--kind <k>]
  node packages/modev/cli.mjs query file <path>
  node packages/modev/cli.mjs query section <host|shared|client> <§N>
  node packages/modev/cli.mjs query entity <Pawn|Door|Cab|Pickup|Claim>
  node packages/modev/cli.mjs coverage [--write]
  node packages/modev/cli.mjs query relation <ID|layer:§> [--type <t>] [--depth <n>]
  node packages/modev/cli.mjs query summary <layer> <§N>
  node packages/modev/cli.mjs trace <KB-ID>
  node packages/modev/cli.mjs find <text> [--limit <n>]
  node packages/modev/cli.mjs drift
  node packages/modev/cli.mjs stats

Options: --root <dir> (default: this repo), --json (machine output),
--session <id> (or MODEV_SESSION / DSH_SESSION_ID).
Exit: 0 found/clean, 1 no result or drift findings, 2 usage.`;

function parseArgs(argv) {
  const opts = {
    root: DEFAULT_ROOT,
    json: false,
    file: undefined,
    kind: undefined,
    limit: 10,
    type: undefined,
    depth: 1,
    write: false,
    // Attribution without friction: the harness sets DSH_SESSION_ID per session.
    session: process.env.MODEV_SESSION ?? process.env.DSH_SESSION_ID ?? "unknown",
  };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "--root": opts.root = path.resolve(argv[++i] ?? "."); break;
      case "--json": opts.json = true; break;
      case "--file": opts.file = argv[++i]; break;
      case "--kind": opts.kind = argv[++i]; break;
      case "--limit": opts.limit = Number(argv[++i] ?? 10); break;
      case "--type": opts.type = argv[++i]; break;
      case "--depth": opts.depth = Number(argv[++i] ?? 1); break;
      case "--write": opts.write = true; break;
      case "--session": opts.session = argv[++i] ?? "unknown"; break;
      case "--help": case "-h": opts.help = true; break;
      default: positional.push(arg);
    }
  }
  return { opts, positional };
}

function log(opts, command, arg, hits) {
  try {
    const dir = CACHE_DIR;
    mkdirSync(dir, { recursive: true });
    appendFileSync(
      path.join(dir, "queries.jsonl"),
      JSON.stringify({ ts: new Date().toISOString(), session: opts.session, command, arg, hits }) + "\n",
    );
  } catch {
    // A log write must never fail a query.
  }
}

// Two stats: is the queried file newer than the codemap? Mid-task it is, and
// the entry is a snapshot of the last regeneration — say so instead of writing.
function isStale(root, file) {
  try {
    const map = statSync(path.join(root, "agents/codemap.md")).mtimeMs;
    return statSync(path.join(root, file)).mtimeMs > map;
  } catch {
    return false;
  }
}

function anySrcNewer(root) {
  try {
    const map = statSync(path.join(root, "agents/codemap.md")).mtimeMs;
    for (const entry of readdirSync(path.join(root, "src"), { recursive: true, withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".ts")) {
        if (statSync(path.join(entry.parentPath, entry.name)).mtimeMs > map) return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function clip(list, max) {
  return list.length > max ? `${list.slice(0, max).join(", ")} … (+${list.length - max} more)` : list.join(", ");
}

function printSymbol(symbol, index) {
  const file = index.codemap.files.get(symbol.file);
  console.log(`${symbol.name}  ${symbol.kind}${symbol.local ? " (local)" : ""}  ${symbol.file}:${symbol.line}`);
  if (symbol.signature) console.log(`  ${symbol.signature}`);
  if (symbol.doc) console.log(`  ${symbol.doc}`);
  for (const tag of symbol.tags) console.log(`  ${tag.tag} ${tag.text}`.trimEnd());
  if (symbol.calls.length) console.log(`  calls: ${clip(symbol.calls, 8)}`);
  // The codemap tracks importers per module, not per symbol.
  if (file?.usedBy.length) console.log(`  module used by: ${clip(file.usedBy, 6)}`);
  if (isStale(optsRoot, symbol.file)) console.log(`  stale: ${symbol.file} changed after agents/codemap.md — run npm run codemap`);
}

function printSection(section) {
  console.log(`${section.layer} §${section.id} — ${section.title}`);
  console.log(`${section.file}:${section.line}-${section.endLine} (${section.text.split("\n").length} lines)`);
  console.log("");
  console.log(section.text);
}

const plain = (text) => text.replace(/`/g, "");

function printEntity(row) {
  console.log(`${row.entity}  (shared-model §13.6)`);
  console.log(`  shared: ${plain(row.factory)}`);
  console.log(`  host:   ${plain(row.host)}`);
  console.log(`  client: ${plain(row.client)}`);
  console.log(`  test:   ${plain(row.test)}`);
}

export function main(argv) {
  const { opts, positional } = parseArgs(argv);
  if (opts.help || positional.length === 0) {
    console.log(USAGE);
    return 0;
  }
  if (!existsSync(path.join(opts.root, "agents/codemap.md"))) {
    console.error(`modev: no ${path.join(opts.root, "agents/codemap.md")}; run npm run codemap`);
    return 2;
  }

  optsRoot = opts.root;
  const [command, sub, ...rest] = positional;
  const index = loadIndex(opts.root);

  if (command === "query" && sub === "symbol") {
    const name = rest[0];
    if (!name) { console.error("modev: query symbol <name>"); return 2; }
    const hits = findSymbols(index, name, { file: opts.file, kind: opts.kind });
    log(opts, "symbol", name, hits.length);
    if (hits.length === 0) {
      const hint = anySrcNewer(opts.root) ? " (src/ changed after agents/codemap.md — run npm run codemap)" : "";
      console.error(`modev: no symbol ${name}${hint}`);
      return 1;
    }
    if (opts.json) console.log(JSON.stringify(hits, null, 2));
    else hits.forEach((hit, i) => { if (i) console.log(""); printSymbol(hit, index); });
    return 0;
  }

  if (command === "query" && sub === "file") {
    const target = rest[0];
    if (!target) { console.error("modev: query file <path>"); return 2; }
    const files = findFiles(index, target);
    if (files.length === 0) { console.error(`modev: no file ${target}`); return 1; }
    if (files.length > 1) {
      console.error(`modev: ${target} matches ${files.length} files:`);
      for (const file of files) console.error(`  ${file.path}`);
      return 1;
    }
    const file = files[0];
    log(opts, "file", file.path, file.symbols.length);
    if (opts.json) console.log(JSON.stringify(file, null, 2));
    else {
      console.log(`${file.path} (${file.lines} lines)`);
      if (file.doc) console.log(`  ${file.doc}`);
      if (file.imports.length) console.log(`  imports: ${clip(file.imports, 8)}`);
      if (file.pkgs.length) console.log(`  pkgs: ${clip(file.pkgs, 6)}`);
      if (file.usedBy.length) console.log(`  used by: ${clip(file.usedBy, 6)}`);
      if (isStale(opts.root, file.path)) console.log(`  stale: ${file.path} changed after agents/codemap.md — run npm run codemap`);
      for (const symbol of file.symbols) {
        const doc = symbol.doc ? `  ${symbol.doc}` : "";
        console.log(`  ${symbol.name}  ${symbol.kind}${symbol.local ? " (local)" : ""}  :${symbol.line}${doc}`);
      }
    }
    return 0;
  }

  if (command === "query" && sub === "section") {
    const target = rest[0];
    const id = rest[1];
    if (!target || !id) { console.error("modev: query section <host|shared|client|layer-file> <§N>"); return 2; }
    // Accept the layer (`shared`) or the file (`shared-model`, `shared-model.md`);
    // the file form narrows resolution to that half.
    const fileMatch = /^(host|client|shared)-(kb|flow|model)(?:\.md)?$/.exec(target);
    const layer = fileMatch ? fileMatch[1] : target;
    // `*-kb` is the index: it declares no sections, so resolve by layer instead.
    const file =
      fileMatch && fileMatch[2] !== "kb" ? `${target.replace(/\.md$/, "")}.md` : undefined;
    const hits = querySection(index, layer, id).filter((hit) => !file || hit.file.endsWith(file));
    log(opts, "section", `${layer} ${id}`, hits.length);
    if (hits.length === 0) { console.error(`modev: no ${layer} §${id}`); return 1; }
    if (opts.json) console.log(JSON.stringify(hits, null, 2));
    else hits.forEach((hit, i) => { if (i) console.log(""); printSection(hit); });
    return 0;
  }

  if (command === "query" && sub === "entity") {
    const name = rest[0];
    if (!name) { console.error("modev: query entity <name>"); return 2; }
    const hits = queryEntity(index, name);
    log(opts, "entity", name, hits.length);
    if (hits.length === 0) { console.error(`modev: no entity ${name}`); return 1; }
    if (opts.json) console.log(JSON.stringify(hits, null, 2));
    else hits.forEach(printEntity);
    return 0;
  }

  if (command === "coverage") {
    const coverage = computeCoverage(opts.root);
    log(opts, "coverage", opts.write ? "write" : "read", coverage ? 1 : 0);
    if (!coverage) { console.error("modev: no graph/codemap/models to cover"); return 2; }
    if (opts.write) writeBaseline(opts.root, coverage, new Date().toISOString().slice(0, 10));
    if (opts.json) console.log(JSON.stringify(coverage, null, 2));
    else console.log(healthLine(coverage));
    return 0;
  }

  if (command === "query" && sub === "relation") {
    const target = rest[0];
    if (!target) { console.error("modev: query relation <ID|layer:§>"); return 2; }
    const result = queryRelation(index, target, { type: opts.type, depth: opts.depth });
    log(opts, "relation", target, result ? result.outgoing.length + result.incoming.length : 0);
    if (!result) { console.error(`modev: no row or section ${target}`); return 1; }
    if (opts.json) { console.log(JSON.stringify(result, null, 2)); return 0; }
    if (result.node) console.log(`${result.node.id}  ${result.node.layer} §${result.node.section}  ${result.node.kind}  ${result.node.symbol ?? ""}`.trimEnd());
    else console.log(`${result.section}  (${result.nodes.length} rows)`);
    const layerOf = (id) => (id.startsWith("KB-") ? id.split("-")[1] : id.split(":")[0]);
    const show = (edge, dir) => {
      const other = dir === "→" ? edge.to : edge.from;
      console.log(`  ${edge.type} ${dir} ${other} [${layerOf(other)}]${edge.crossLayer ? " cross" : ""} — ${edge.note || "—"}`);
    };
    console.log("outgoing:");
    if (result.outgoing.length === 0) console.log("  —");
    for (const edge of result.outgoing) show(edge, "→");
    console.log("incoming:");
    if (result.incoming.length === 0) console.log("  —");
    for (const edge of result.incoming) show(edge, "←");
    if (result.extra.length > 0) {
      console.log(`further (depth ${opts.depth}):`);
      for (const edge of result.extra) console.log(`  ${edge.type} ${edge.from} → ${edge.to}${edge.crossLayer ? " cross" : ""} — ${edge.note || "—"}`);
    }
    return 0;
  }

  if (command === "query" && sub === "summary") {
    const layer = rest[0];
    const n = rest[1];
    if (!layer || !n) { console.error("modev: query summary <layer> <§N>"); return 2; }
    const summary = querySummary(index, layer, n);
    log(opts, "summary", `${layer} ${n}`, summary ? 1 : 0);
    if (!summary) { console.error(`modev: no ${layer} §${n}`); return 1; }
    if (opts.json) { console.log(JSON.stringify(summary, null, 2)); return 0; }
    console.log(`${summary.layer} §${summary.n} — ${summary.title}`);
    console.log(`  owns: ${summary.owns || "—"}`);
    console.log(`  rows: S ${summary.counts.S}  B ${summary.counts.B}  X ${summary.counts.X}`);
    console.log(`  invariants: ${summary.invariants.length ? summary.invariants.join(", ") : "—"}`);
    console.log(`  edges: ${summary.edges}`);
    return 0;
  }

  if (command === "trace") {
    const id = sub;
    if (!id) { console.error("modev: trace <KB-ID>"); return 2; }
    const models = loadModels(opts.root);
    if (!models) { console.error("modev: no packages/modev/data/*-model.yaml"); return 2; }
    let found;
    for (const doc of models.docs) {
      for (const section of doc.doc.sections) {
        for (const row of section.rows) {
          if (row.id === id) found = { doc, section, row };
        }
      }
    }
    log(opts, "trace", id, found ? 1 : 0);
    if (!found) { console.error(`modev: no row ${id}`); return 1; }
    const { doc, section, row } = found;
    const hit = row.symbol ? findSymbols(index, row.symbol)[0] : undefined;
    if (opts.json) {
      console.log(JSON.stringify({ layer: doc.layer, section: section.n, kind: section.kind, ...row, code: hit ?? null }, null, 2));
      return 0;
    }
    console.log(`${row.id}  ${doc.layer} §${section.n}  ${section.kind}`);
    for (const [key, value] of Object.entries(row)) {
      if (key === "id" || key === "relations") continue;
      console.log(`  ${key}: ${value}`);
    }
    if (hit) {
      console.log(`  code: ${hit.file}:${hit.line}  ${hit.signature ?? ""}`.trimEnd());
      for (const tag of hit.tags) console.log(`  code tag: ${tag.tag} ${tag.text}`.trimEnd());
    } else if (row.symbol) {
      console.log(`  code: ${row.symbol} is not in the codemap`);
    }
    return 0;
  }

  if (command === "find") {
    const text = sub;
    if (!text) { console.error("modev: find <text>"); return 2; }
    const hits = findText(index, text, opts.limit);
    log(opts, "find", text, hits.length);
    if (hits.length === 0) {
      console.error(`modev: nothing matches ${text}`);
      console.error("  find matches symbol names and section titles; for source text, member names, and packages/ use rg");
      return 1;
    }
    if (opts.json) console.log(JSON.stringify(hits, null, 2));
    else {
      for (const hit of hits) {
        console.log(
          hit.kind === "symbol"
            ? `${hit.name}  ${hit.symbolKind}  ${hit.file}:${hit.line}`
            : `${hit.layer} §${hit.id}  ${hit.title}  ${hit.file}:${hit.line}`,
        );
      }
    }
    return 0;
  }

  if (command === "drift") {
    const findings = drift(index);
    if (opts.json) console.log(JSON.stringify(findings, null, 2));
    else if (findings.length === 0) console.log("modev: no drift");
    else for (const finding of findings) console.log(`${finding.file}:${finding.line}  ${finding.message}`);
    return findings.length === 0 ? 0 : 1;
  }

  if (command === "stats") {
    const file = path.join(CACHE_DIR, "queries.jsonl");
    if (!existsSync(file)) { console.log("modev: no queries logged yet"); return 0; }
    const rows = readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const bySession = new Map();
    const byCommand = new Map();
    const byArg = new Map();
    for (const row of rows) {
      bySession.set(row.session ?? "unknown", (bySession.get(row.session ?? "unknown") ?? 0) + 1);
      byCommand.set(row.command, (byCommand.get(row.command) ?? 0) + 1);
      const key = `${row.command} ${row.arg}`;
      byArg.set(key, (byArg.get(key) ?? 0) + 1);
    }
    console.log(`queries: ${rows.length}`);
    console.log("by session:");
    for (const [name, count] of [...bySession].sort((a, b) => b[1] - a[1])) console.log(`  ${name}: ${count}`);
    console.log("by command:");
    for (const [name, count] of [...byCommand].sort((a, b) => b[1] - a[1])) console.log(`  ${name}: ${count}`);
    console.log("top:");
    for (const [key, count] of [...byArg].sort((a, b) => b[1] - a[1]).slice(0, 10)) console.log(`  ${count}× ${key}`);
    return 0;
  }

  console.error(`modev: unknown command "${[command, sub].filter(Boolean).join(" ")}"`);
  console.error(USAGE);
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
