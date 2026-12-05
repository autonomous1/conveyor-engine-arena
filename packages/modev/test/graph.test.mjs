// ARCHITECTURE: the K4 graph contract — the graph is current, every X row is
// cross-linked, and the relation/summary queries read the generated graph.
// Wiring: node --test from packages/modev; the clean case is the repo, defects
// are clones/copies under os.tmpdir().
// Invariants: the checks are the lints' functions; a mutation isolates one defect.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadModels, graphFindings, crossLayerFindings } from "../lib/model-checks.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../..");
const CLI = path.join(HERE, "..", "cli.mjs");
const CACHE = path.join(os.tmpdir(), "modev-graph-test-cache");
const model = loadModels(ROOT);

test("the_graph_is_current_and_every_x_row_is_cross_linked", () => {
  assert.deepEqual(graphFindings(model), []);
  assert.deepEqual(crossLayerFindings(model), []);
});

test("a_stale_graph_is_one_finding", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "modev-graph-"));
  mkdirSync(path.join(tmp, "agents"), { recursive: true });
  writeFileSync(path.join(tmp, "agents/KB-GRAPH.json"), "not the graph\n");
  const m = structuredClone(model);
  m.root = tmp;
  try {
    const findings = graphFindings(m);
    assert.equal(findings.length, 1);
    assert.match(findings[0].message, /stale/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("an_x_row_without_a_cross_layer_relation_is_one_finding", () => {
  const m = structuredClone(model);
  const host = m.docs.find((doc) => doc.layer === "host");
  const row = host.doc.sections.flatMap((section) => section.rows).find((entry) => entry.id === "KB-host-13.2-1");
  delete row.relations;
  const findings = crossLayerFindings(m);
  assert.equal(findings.length, 1);
  assert.match(findings[0].message, /KB-host-13\.2-1/);
});

function cli(args) {
  return spawnSync(process.execPath, [CLI, ...args, "--root", ROOT], {
    encoding: "utf8",
    env: { ...process.env, MODEV_CACHE: CACHE },
  });
}

test("query_relation_prints_the_cross_layer_edge", () => {
  const result = cli(["query", "relation", "KB-host-13.1-1"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /consumes/);
  assert.match(result.stdout, /KB-shared-13\.2-1/);
  assert.match(result.stdout, /cross/);
});

test("query_relation_accepts_a_section_pointer", () => {
  const result = cli(["query", "relation", "shared:13.1"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /shared:13\.1/);
  assert.match(result.stdout, /produces/);
});

test("query_summary_prints_the_counts_and_owns", () => {
  const result = cli(["query", "summary", "host", "13"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /host §13/);
  assert.match(result.stdout, /rows: S 12/);
  assert.match(result.stdout, /owns:/);
});

test("an_unknown_relation_or_summary_exits_1", () => {
  assert.equal(cli(["query", "relation", "KB-nope"]).status, 1);
  assert.equal(cli(["query", "summary", "host", "99"]).status, 1);
});
