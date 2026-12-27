// ARCHITECTURE: the coverage ratchet, the stale window, the symbol resolution and
// the health line — the four K5 checks.
// Wiring: node --test from packages/modev; the clean case is the repo, defects
// are copies under os.tmpdir().
// Invariants: the checks are the lints' functions; a copy isolates one defect.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { computeCoverage } from "../lib/coverage.mjs";
import { run as coverageRun } from "../lints/kb-coverage.mjs";
import { run as staleRun } from "../lints/kb-stale.mjs";
import { run as symbolsRun } from "../lints/kb-symbols.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../..");
const CLI = path.join(HERE, "..", "cli.mjs");
const CACHE = path.join(os.tmpdir(), "modev-coverage-test-cache");

function copyTree() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "modev-coverage-"));
  cpSync(path.join(ROOT, "agents"), path.join(tmp, "agents"), { recursive: true });
  cpSync(path.join(ROOT, "packages/modev/data"), path.join(tmp, "packages/modev/data"), { recursive: true });
  return tmp;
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

test("the_coverage_is_current_and_the_health_is_green", () => {
  const coverage = computeCoverage(ROOT);
  assert.ok(coverage);
  assert.equal(coverage.exportsTotal, 1320);
  assert.equal(coverage.coveredTotal, 47);
  assert.equal(coverage.layers.host.exports, 162);
  assert.equal(coverage.layers.host.covered, 10);
  assert.equal(coverage.tags.total, 82);
  assert.equal(coverage.tags.uncovered.length, 41);
  assert.equal(coverage.taggedRows, 41);
  assert.equal(coverage.staleRows, 0);
  assert.equal(coverage.nearCap, 3);
  assert.deepEqual(coverageRun(ROOT), []);
  assert.deepEqual(staleRun(ROOT), []);
  assert.deepEqual(symbolsRun(ROOT), []);
});

test("a_new_uncovered_export_is_one_finding", () => {
  const tmp = copyTree();
  try {
    const file = path.join(tmp, "packages/modev/data/coverage-baseline.json");
    const baseline = JSON.parse(readFileSync(file, "utf8"));
    baseline.layers.host.uncovered.shift();
    writeFileSync(file, JSON.stringify(baseline, null, 2) + "\n");
    const findings = coverageRun(tmp);
    assert.equal(findings.length, 1);
    assert.match(findings[0].message, /outside the baseline/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("a_stale_row_is_one_finding", () => {
  const tmp = copyTree();
  try {
    mutateRow(tmp, "KB-host-12-1", "verified", "2020-01-01");
    const findings = staleRun(tmp);
    assert.equal(findings.length, 1);
    assert.match(findings[0].message, /KB-host-12-1/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("an_unresolved_symbol_is_one_finding", () => {
  const tmp = copyTree();
  try {
    mutateRow(tmp, "KB-host-12-1", "symbol", "Nope");
    const findings = symbolsRun(tmp);
    assert.equal(findings.length, 1);
    assert.match(findings[0].message, /Nope does not resolve/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("coverage_prints_the_health_line_and_json", () => {
  const plain = spawnSync(process.execPath, [CLI, "coverage", "--root", ROOT], {
    encoding: "utf8",
    env: { ...process.env, MODEV_CACHE: CACHE },
  });
  assert.equal(plain.status, 0);
  assert.match(plain.stdout, /KB health/);
  assert.match(plain.stdout, /47\/1320 exports/);
  const json = spawnSync(process.execPath, [CLI, "coverage", "--json", "--root", ROOT], {
    encoding: "utf8",
    env: { ...process.env, MODEV_CACHE: CACHE },
  });
  assert.equal(json.status, 0);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.coveredTotal, 47);
  assert.equal(parsed.tags.total, 82);
});
