// ARCHITECTURE: the K2 trace contract — one broken link at a time is one finding,
// and the `trace <ID>` CLI prints the row it names.
// Wiring: node --test from packages/modev; the real repo is the clean case and
// each defect is a structured clone so the committed data is never touched.
// Invariants: the checks are the lints' functions; a mutation isolates one defect.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadModels, schemaFindings, traceFindings, matrixFindings } from "../lib/model-checks.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../..");
const CLI = path.join(HERE, "..", "cli.mjs");
const CACHE = path.join(os.tmpdir(), "modev-trace-test-cache");
const model = loadModels(ROOT);
const clone = () => structuredClone(model);
const hostRow = (m) => m.docs.find((doc) => doc.layer === "host").doc.sections.find((section) => section.n === "12").rows[0];

test("the_trace_links_are_clean_on_the_repo", () => {
  assert.deepEqual(traceFindings(model), []);
  assert.deepEqual(matrixFindings(model), []);
});

test("an_id_that_names_the_wrong_section_is_one_finding", () => {
  const m = clone();
  hostRow(m).id = "KB-host-13.1-99";
  const findings = schemaFindings(m);
  assert.equal(findings.length, 1);
  assert.match(findings[0].message, /does not name §12/);
});

test("a_missing_test_file_is_one_finding", () => {
  const m = clone();
  hostRow(m).test = "test/nope.test.ts::door_blockers_one_obstacle_per_door";
  const findings = traceFindings(m);
  assert.equal(findings.length, 1);
  assert.match(findings[0].message, /test file test\/nope\.test\.ts does not exist/);
});

test("a_decision_that_is_not_in_decisions_md_is_one_finding", () => {
  const m = clone();
  hostRow(m).decision = "D999";
  const findings = traceFindings(m);
  assert.equal(findings.length, 1);
  assert.match(findings[0].message, /D999/);
});

test("a_tag_that_disagrees_with_the_code_is_one_finding", () => {
  const m = clone();
  hostRow(m).tag = "—";
  const findings = traceFindings(m);
  assert.equal(findings.length, 1);
  assert.match(findings[0].message, /carries @invariant/);
});

test("a_stale_matrix_is_one_finding", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "modev-matrix-"));
  mkdirSync(path.join(tmp, "agents"), { recursive: true });
  writeFileSync(path.join(tmp, "agents/KB-TRACE.md"), "not the matrix\n");
  const m = clone();
  m.root = tmp;
  try {
    const findings = matrixFindings(m);
    assert.equal(findings.length, 1);
    assert.match(findings[0].message, /stale/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("trace_unknown_id_exits_1", () => {
  const result = spawnSync(process.execPath, [CLI, "trace", "KB-nope", "--root", ROOT], {
    encoding: "utf8",
    env: { ...process.env, MODEV_CACHE: CACHE },
  });
  assert.equal(result.status, 1);
});

test("trace_known_id_prints_the_row_and_its_links", () => {
  const result = spawnSync(process.execPath, [CLI, "trace", "KB-host-12-1", "--root", ROOT], {
    encoding: "utf8",
    env: { ...process.env, MODEV_CACHE: CACHE },
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /KB-host-12-1/);
  assert.match(result.stdout, /DoorBlockers/);
  assert.match(result.stdout, /server-invariants\.test\.ts/);
});
