// ARCHITECTURE: the query layer over the parsed codemap and KBs — symbol lookup,
// section slice, entity row, substring discovery, and the drift report.
// Wiring: cli.mjs; lints stay separate (check.mjs).
// Order: loadIndex() once per process; every query is a pure read.
// Invariants: no query writes the repo; symbol lookup is exact (find is the only
// substring entry); a drift finding names one place and one defect.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { readCodemap } from "./parse-codemap.mjs";
import { readKb, findSection, entitiesOf, kbFiles } from "./parse-kb.mjs";
import { sectionRefFindings } from "./refs.mjs";

function readGraph(root) {
  const file = path.join(root, "agents/KB-GRAPH.json");
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, "utf8"));
}

export function loadIndex(root) {
  return { root, codemap: readCodemap(root), kb: readKb(root), graph: readGraph(root) };
}

/** The graph node for a row ID, or all nodes in a `layer:§` section. */
function targetNodes(graph, target) {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  if (target.startsWith("KB-")) {
    const node = byId.get(target);
    return node ? { ids: new Set([target]), node, section: undefined } : undefined;
  }
  const match = /^(host|shared|client|bot):([0-9]+(?:\.[0-9]+)?)$/.exec(target);
  if (!match) return undefined;
  const nodes = graph.nodes.filter((node) => node.layer === match[1] && node.section === match[2]);
  if (nodes.length === 0) return undefined;
  return { ids: new Set(nodes.map((node) => node.id)), node: undefined, section: target };
}

/**
 * Outgoing then incoming edges for a row ID or a `layer:§` section, optionally
 * over a BFS depth. The graph is a pure read; the CLI renders it.
 */
export function queryRelation(index, target, { type, depth = 1 } = {}) {
  const graph = index.graph;
  if (!graph) return undefined;
  const resolved = targetNodes(graph, target);
  if (!resolved) return undefined;
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const keep = (edge) => !type || edge.type === type;
  const outgoing = graph.edges.filter((edge) => resolved.ids.has(edge.from) && keep(edge));
  const incoming = graph.edges.filter(
    (edge) => (resolved.ids.has(edge.to) || edge.to === resolved.section) && keep(edge),
  );
  const direct = new Set([...outgoing, ...incoming]);
  const extra = [];
  if (depth > 1) {
    const seen = new Set(resolved.ids);
    let frontier = new Set(resolved.ids);
    for (let level = 1; level < depth && frontier.size > 0; level++) {
      const next = new Set();
      for (const edge of graph.edges) {
        if (!keep(edge)) continue;
        if (!frontier.has(edge.from) && !frontier.has(edge.to)) continue;
        if (!direct.has(edge)) extra.push(edge);
        if (byId.has(edge.from)) next.add(edge.from);
        if (byId.has(edge.to)) next.add(edge.to);
      }
      frontier = new Set([...next].filter((id) => !seen.has(id)));
      for (const id of frontier) seen.add(id);
    }
  }
  return { target, node: resolved.node, section: resolved.section, nodes: [...resolved.ids], outgoing, incoming, extra };
}

/** The generated summary for a section, or the aggregate of a chapter's subsections. */
export function querySummary(index, layer, n) {
  if (!index.graph) return undefined;
  const id = String(n);
  const exact = index.graph.sections.find((section) => section.layer === layer && section.n === id);
  if (exact) return { ...exact, parts: [exact] };
  const parts = index.graph.sections.filter((section) => section.layer === layer && section.n.startsWith(`${id}.`));
  if (parts.length === 0) return undefined;
  const counts = { S: 0, B: 0, X: 0 };
  const invariants = [];
  let edges = 0;
  for (const part of parts) {
    for (const key of ["S", "B", "X"]) counts[key] += part.counts[key] ?? 0;
    invariants.push(...part.invariants);
    edges += part.edges;
  }
  const chapter = findSection(index.kb, layer, id)[0];
  return { layer, n: id, title: chapter?.title ?? `${parts.length} subsections`, owns: parts[0]?.owns ?? "", counts, invariants, edges, parts };
}

export function findSymbols(index, name, { file, kind } = {}) {
  return index.codemap.symbols.filter(
    (s) =>
      s.name === name &&
      (!file || s.file.endsWith(file)) &&
      (!kind || s.kind.includes(kind)),
  );
}

export function findFiles(index, target) {
  const exact = index.codemap.files.get(target);
  if (exact) return [exact];
  return [...index.codemap.files.values()].filter((file) => file.path.endsWith(target));
}

export function querySection(index, layer, rawId) {
  const id = rawId.replace(/^§/, "");
  return findSection(index.kb, layer, id).map((section) => ({
    layer,
    id: section.id,
    title: section.title,
    file: `agents/${section.file}`,
    line: section.line,
    endLine: section.endLine,
    text: section.text,
  }));
}

export function queryEntity(index, name) {
  const wanted = name.toLowerCase();
  return entitiesOf(index.kb).filter((row) => row.entity.toLowerCase() === wanted);
}

export function findText(index, text, limit = 10) {
  const needle = text.toLowerCase();
  const symbols = index.codemap.symbols
    .filter((s) => s.name.toLowerCase().includes(needle))
    .slice(0, limit)
    .map((s) => ({ kind: "symbol", name: s.name, symbolKind: s.kind, file: s.file, line: s.line }));
  const sections = [];
  for (const entry of index.kb.files) {
    if (sections.length >= limit) break;
    for (const section of entry.sections) {
      if (sections.length >= limit) break;
      if (section.title.toLowerCase().includes(needle)) {
        sections.push({
          kind: "section",
          layer: entry.layer,
          id: section.id,
          title: section.title,
          file: `agents/${entry.file}`,
          line: section.line,
        });
      }
    }
  }
  return [...symbols, ...sections].slice(0, limit);
}

function readLines(dir, file) {
  return readFileSync(path.join(dir, file), "utf8").split("\n");
}

// Mechanical, advisory: a § ref that does not resolve, a KB file path that is gone
// (or missing from the codemap), a §13.6 test pin that names no test file.
export function drift(index) {
  const findings = sectionRefFindings(index.root);
  const agentsDir = path.join(index.root, "agents");

  for (const file of kbFiles(agentsDir)) {
    readLines(agentsDir, file).forEach((line, i) => {
      for (const m of line.matchAll(/`((?:src|test|packages|agents|scripts|web)\/[\w./-]+\.(?:ts|json|md))`/g)) {
        const rel = m[1];
        if (!existsSync(path.join(index.root, rel))) {
          findings.push({ file: `agents/${file}`, line: i + 1, message: `${rel} does not exist` });
        } else if (rel.startsWith("src/") && !index.codemap.files.has(rel)) {
          findings.push({
            file: `agents/${file}`,
            line: i + 1,
            message: `${rel} is not in the codemap (run npm run codemap)`,
          });
        }
      }
    });
  }

  const section = findSection(index.kb, "shared", "13.6")[0];
  if (section) {
    for (const row of entitiesOf(index.kb)) {
      for (const m of row.test.matchAll(/([\w.-]+\.test\.ts)/g)) {
        if (!existsSync(path.join(index.root, "test", m[1]))) {
          findings.push({
            file: `agents/${section.file}`,
            line: section.line,
            message: `§13.6 ${row.entity} names test/${m[1]}, which does not exist`,
          });
        }
      }
    }
  }

  return findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}
