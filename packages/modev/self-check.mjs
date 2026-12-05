// ARCHITECTURE: the lints' own proof — each lint, run on a fixture that violates
// exactly one thing, must report exactly one finding, and a clean fixture must pass.
// Wiring: `npm --prefix packages/modev run self-check`; builds fixtures under os.tmpdir().
// Order: clean fixture first, then one dirty fixture per lint; the other lints must stay quiet.
// Invariants: the self-check never touches the real repo; every fixture is temporary.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const lints = {};
for (const file of ["kb-length", "kb-section-refs", "kb-count-claims", "kb-verified"]) {
  lints[file] = await import(path.join(here, "lints", `${file}.mjs`));
}
const { loadModels } = await import(path.join(here, "lib/model-checks.mjs"));
const { renderMatrix } = await import(path.join(here, "generate.mjs"));
const k2trace = await import(path.join(here, "lints", "kb-trace.mjs"));
const k2matrix = await import(path.join(here, "lints", "kb-matrix.mjs"));
const kbIndex = await import(path.join(here, "lints", "kb-index.mjs"));
const kbGraph = await import(path.join(here, "lints", "kb-graph.mjs"));
const kbCross = await import(path.join(here, "lints", "kb-cross-layer.mjs"));
const kbCoverage = await import(path.join(here, "lints", "kb-coverage.mjs"));
const kbStale = await import(path.join(here, "lints", "kb-stale.mjs"));
const kbSymbols = await import(path.join(here, "lints", "kb-symbols.mjs"));
const { renderGraph } = await import(path.join(here, "generate.mjs"));
const ROOT = path.resolve(here, "../..");

const KBS = {
  "host-kb.md": "# Host knowledge base — index\n\nSee `agents/host-flow.md` §1 and `agents/host-model.md` §13.\n",
  "host-flow.md": "# Host flow\n\n*Last verified: 2026-12-05 @ e6e354f.*\n\n## 1. Boot\n\nx\n",
  "host-model.md": "# Host model\n\n*Last verified: 2026-12-05 @ e6e354f.*\n\n## 13. State\n\n| a | b |\n",
  "shared-kb.md": "# Shared knowledge base — index\n\nSee `agents/shared-flow.md` §2 and `agents/shared-model.md` §11.\n",
  "shared-flow.md": "# Shared flow\n\n*Last verified: 2026-12-05 @ e6e354f.*\n\n## 2. Wire\n\nx\n",
  "shared-model.md": "# Shared model\n\n*Last verified: 2026-12-05 @ e6e354f.*\n\n## 11. Invariants\n\nx\n",
  "client-kb.md": "# Client knowledge base\n\n## 13. Client state\n\nx\n",
};

function fixture(overrides = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "modev-"));
  mkdirSync(path.join(root, "agents"));
  mkdirSync(path.join(root, "test"));
  writeFileSync(path.join(root, "test/scopes.json"), JSON.stringify({ always: ["a", "b", "c", "d", "e", "f"] }));
  for (const [name, body] of Object.entries({ ...KBS, ...overrides })) {
    writeFileSync(path.join(root, "agents", name), body);
  }
  return root;
}

function counts(root) {
  return Object.fromEntries(Object.entries(lints).map(([id, lint]) => [id, lint.run(root).length]));
}

const clean = fixture();
assert.deepEqual(counts(clean), { "kb-length": 0, "kb-section-refs": 0, "kb-count-claims": 0, "kb-verified": 0 }, "clean fixture");

const long = fixture({ "host-model.md": "# Host model\n\n*Last verified: 2026-12-05 @ e6e354f.*\n\n## 13. State\n\n" + "filler\n".repeat(400) });
assert.deepEqual(counts(long), { "kb-length": 1, "kb-section-refs": 0, "kb-count-claims": 0, "kb-verified": 0 }, "length fixture");

const dangling = fixture({ "host-model.md": "# Host model\n\n*Last verified: 2026-12-05 @ e6e354f.*\n\n## 13. State\n\nSee `host-kb.md` §99.\n" });
assert.deepEqual(counts(dangling), { "kb-length": 0, "kb-section-refs": 1, "kb-count-claims": 0, "kb-verified": 0 }, "ref fixture");

const claim = fixture({ "client-kb.md": "# Client knowledge base\n\n## 13. State\n\nFive `always` gates.\n" });
assert.deepEqual(counts(claim), { "kb-length": 0, "kb-section-refs": 0, "kb-count-claims": 1, "kb-verified": 0 }, "claim fixture");

const unverified = fixture({ "host-flow.md": "# Host flow\n\n## 1. Boot\n\nx\n" });
assert.deepEqual(counts(unverified), { "kb-length": 0, "kb-section-refs": 0, "kb-count-claims": 0, "kb-verified": 1 }, "verified fixture");

for (const root of [clean, long, dangling, claim, unverified]) rmSync(root, { recursive: true, force: true });

// The K2 lints need the four YAMLs, a decisions file, a codemap and the matrix.
function k2Fixture(testRef = "test/x.test.ts::x") {
  const root = mkdtempSync(path.join(os.tmpdir(), "modev-k2-"));
  mkdirSync(path.join(root, "packages/modev/data"), { recursive: true });
  mkdirSync(path.join(root, "agents"));
  mkdirSync(path.join(root, "test"));
  writeFileSync(path.join(root, "agents/decisions.md"), "# Decisions\n\n## D1 — fixture\n");
  writeFileSync(path.join(root, "agents/codemap.md"), "# Codemap\n\n## Modules\n");
  writeFileSync(path.join(root, "test/x.test.ts"), 'import test from "node:test";\ntest("x", () => {});\n');
  for (const [layer, n] of [["host", "12"], ["shared", "11"], ["client", "12"], ["bot", "11"]]) {
    const rowTest = layer === "host" ? testRef : "test/x.test.ts::x";
    writeFileSync(
      path.join(root, `packages/modev/data/${layer}-model.yaml`),
      `v: 1\nlayer: "${layer}"\nsections:\n  - n: "${n}"\n    title: "Invariant index"\n    kind: "invariant"\n    rows:\n      - id: "KB-${layer}-${n}-1"\n        symbol: "S"\n        statement: "s"\n        file: "f.ts"\n        test: "${rowTest}"\n        tag: "—"\n        decision: "D1"\n        verified: "2026-12-05 @ ef07fea"\n`,
    );
  }
  const models = loadModels(root);
  writeFileSync(path.join(root, "agents/KB-TRACE.md"), renderMatrix(models.docs, { symbols: [], files: new Map() }));
  return root;
}

function k2counts(root) {
  return { "kb-trace": k2trace.run(root).length, "kb-matrix": k2matrix.run(root).length };
}

const k2 = k2Fixture();
assert.deepEqual(k2counts(k2), { "kb-trace": 0, "kb-matrix": 0 }, "k2 clean fixture");
const k2bad = k2Fixture("test/nope.test.ts");
const k2badModels = loadModels(k2bad);
writeFileSync(path.join(k2bad, "agents/KB-TRACE.md"), renderMatrix(k2badModels.docs, { symbols: [], files: new Map() }));
assert.deepEqual(k2counts(k2bad), { "kb-trace": 1, "kb-matrix": 0 }, "k2 trace fixture");
const k2stale = k2Fixture();
writeFileSync(path.join(k2stale, "agents/KB-TRACE.md"), "not the matrix\n");
assert.deepEqual(k2counts(k2stale), { "kb-trace": 0, "kb-matrix": 1 }, "k2 matrix fixture");
for (const root of [k2, k2bad, k2stale]) rmSync(root, { recursive: true, force: true });

// The entry-map lint needs a registry, the index, and the files it budgets.
function k3Fixture({ budget = 1, description = "the layer", includeView = true } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "modev-k3-"));
  mkdirSync(path.join(root, "agents"));
  writeFileSync(
    path.join(root, "agents/sections.json"),
    JSON.stringify({
      v: 1,
      budgetLines: 312,
      views: [{ id: "context", title: "Context & scope", file: "agents/KB-CONTEXT.md" }],
      layers: { host: { files: { flow: "agents/host-flow.md", model: "agents/host-model.md" }, sections: [] } },
    }),
  );
  for (const file of ["host-flow.md", "host-model.md", "KB-CONTEXT.md"]) writeFileSync(path.join(root, "agents", file), "x\n");
  const rows = [
    `| host | [host-flow.md](host-flow.md) | ${budget} | ${description} |`,
    "| host | [host-model.md](host-model.md) | 1 | the model |",
  ];
  if (includeView) rows.push("| view | [KB-CONTEXT.md](KB-CONTEXT.md) | 1 | the view |");
  writeFileSync(
    path.join(root, "agents/KB-INDEX.md"),
    [
      "# Entry map",
      "",
      "> summary",
      "",
      "| Layer | File | Lines | What it is |",
      "|---|---|---|---|",
      ...rows,
      "",
      "## Task recipes",
      "### Adding a state field",
      "Read shared §13.",
      "### Adding a wire frame",
      "Read shared §2.",
      "### Adding a bot goal",
      "Read bot §3.",
      "",
    ].join("\n"),
  );
  return root;
}

const k3 = k3Fixture();
assert.deepEqual({ "kb-index": kbIndex.run(k3).length }, { "kb-index": 0 }, "k3 clean fixture");
const k3budget = k3Fixture({ budget: 99 });
assert.deepEqual({ "kb-index": kbIndex.run(k3budget).length }, { "kb-index": 1 }, "k3 budget fixture");
const k3desc = k3Fixture({ description: "" });
assert.deepEqual({ "kb-index": kbIndex.run(k3desc).length }, { "kb-index": 1 }, "k3 description fixture");
const k3missing = k3Fixture({ includeView: false });
assert.deepEqual({ "kb-index": kbIndex.run(k3missing).length }, { "kb-index": 1 }, "k3 missing view fixture");
for (const root of [k3, k3budget, k3desc, k3missing]) rmSync(root, { recursive: true, force: true });

// The graph lints need the four models and a generated graph.
function k4Fixture({ relation = true } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "modev-k4-"));
  mkdirSync(path.join(root, "packages/modev/data"), { recursive: true });
  mkdirSync(path.join(root, "agents"));
  const state = (layer, id, cls, rel = "") => `v: 1\nlayer: "${layer}"\nsections:\n  - n: "13.1"\n    title: "State"\n    kind: "state"\n    rows:\n      - id: "${id}"\n        class: "${cls}"\n        state: "s"\n        owner: "o"\n        element: "e"\n        keyValue: "—"\n        writer: "w"\n        lifetime: "l"\n        test: "—"\n        tag: "—"\n        decision: "—"\n        verified: "2026-12-05 @ a5d6c6b"\n${rel}`;
  const rel = relation ? '        relations:\n          - type: "produces"\n            target: "shared:13.1"\n            note: "crosses"\n' : "";
  writeFileSync(path.join(root, "packages/modev/data/host-model.yaml"), state("host", "KB-host-13.1-1", "X", rel));
  writeFileSync(path.join(root, "packages/modev/data/shared-model.yaml"), state("shared", "KB-shared-13.1-1", "S"));
  writeFileSync(path.join(root, "packages/modev/data/client-model.yaml"), state("client", "KB-client-13.1-1", "S"));
  writeFileSync(path.join(root, "packages/modev/data/bot-model.yaml"), state("bot", "KB-bot-13.1-1", "S"));
  const models = loadModels(root);
  writeFileSync(path.join(root, "agents/KB-GRAPH.json"), `${JSON.stringify(renderGraph(models.docs), null, 2)}\n`);
  return root;
}

const k4 = k4Fixture();
assert.deepEqual({ graph: kbGraph.run(k4).length, cross: kbCross.run(k4).length }, { graph: 0, cross: 0 }, "k4 clean fixture");
const k4stale = k4Fixture();
writeFileSync(path.join(k4stale, "agents/KB-GRAPH.json"), "not the graph\n");
assert.deepEqual({ graph: kbGraph.run(k4stale).length, cross: kbCross.run(k4stale).length }, { graph: 1, cross: 0 }, "k4 graph fixture");
const k4uncovered = k4Fixture({ relation: false });
assert.deepEqual({ graph: kbGraph.run(k4uncovered).length, cross: kbCross.run(k4uncovered).length }, { graph: 0, cross: 1 }, "k4 cross fixture");
for (const root of [k4, k4stale, k4uncovered]) rmSync(root, { recursive: true, force: true });

// The coverage lints read the real codemap/graph; a copy is the clean fixture.
function k5Fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), "modev-k5-"));
  cpSync(path.join(ROOT, "agents"), path.join(root, "agents"), { recursive: true });
  cpSync(path.join(ROOT, "packages/modev/data"), path.join(root, "packages/modev/data"), { recursive: true });
  return root;
}

function k5Counts(root) {
  return { coverage: kbCoverage.run(root).length, stale: kbStale.run(root).length, symbols: kbSymbols.run(root).length };
}

function mutateRow(root, id, field, value) {
  const file = path.join(root, "packages/modev/data/host-model.yaml");
  const text = readFileSync(file, "utf8");
  const start = text.indexOf(`- id: "${id}"`);
  const next = text.indexOf("\n      - id:", start + 1);
  const end = next < 0 ? text.length : next;
  const block = text.slice(start, end).replace(new RegExp(`(${field}: )"[^"]*"`), `$1"${value}"`);
  writeFileSync(file, text.slice(0, start) + block + text.slice(end));
}

const k5 = k5Fixture();
assert.deepEqual(k5Counts(k5), { coverage: 0, stale: 0, symbols: 0 }, "k5 clean fixture");
const k5gap = k5Fixture();
const baselineFile = path.join(k5gap, "packages/modev/data/coverage-baseline.json");
const baseline = JSON.parse(readFileSync(baselineFile, "utf8"));
baseline.layers.host.uncovered.shift();
writeFileSync(baselineFile, JSON.stringify(baseline, null, 2) + "\n");
assert.deepEqual(k5Counts(k5gap), { coverage: 1, stale: 0, symbols: 0 }, "k5 gap fixture");
const k5stale = k5Fixture();
mutateRow(k5stale, "KB-host-12-1", "verified", "2020-01-01");
assert.deepEqual(k5Counts(k5stale), { coverage: 0, stale: 1, symbols: 0 }, "k5 stale fixture");
const k5symbol = k5Fixture();
mutateRow(k5symbol, "KB-host-12-1", "symbol", "Nope");
assert.deepEqual(k5Counts(k5symbol), { coverage: 0, stale: 0, symbols: 1 }, "k5 symbol fixture");
for (const root of [k5, k5gap, k5stale, k5symbol]) rmSync(root, { recursive: true, force: true });

console.log("modev: self-check passed — 19 fixtures, one finding per failure mode");
