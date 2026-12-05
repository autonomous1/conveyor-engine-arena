// ARCHITECTURE: the K3 view contract — the entry map is complete and its budgets
// are the files' current line counts; the length/anchor lints cover the views.
// Wiring: node --test from packages/modev; the clean case is the repo, the
// defects are copies under os.tmpdir().
// Invariants: the checks are the lints' functions; a copy isolates one defect.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { indexFindings } from "../lints/kb-index.mjs";
import { run as lengthRun } from "../lints/kb-length.mjs";
import { run as verifiedRun } from "../lints/kb-verified.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../..");

function copyAgents() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "modev-views-"));
  cpSync(path.join(ROOT, "agents"), path.join(tmp, "agents"), { recursive: true });
  return tmp;
}

function rewriteIndex(root, change) {
  const file = path.join(root, "agents/KB-INDEX.md");
  const before = readFileSync(file, "utf8");
  const after = change(before);
  assert.notEqual(after, before, "the fixture change did not apply");
  writeFileSync(file, after);
}

test("the_entry_map_is_complete_and_budgeted", () => {
  assert.deepEqual(indexFindings(ROOT), []);
});

test("a_wrong_line_budget_is_one_finding", () => {
  const tmp = copyAgents();
  try {
    rewriteIndex(tmp, (text) => text.replace(/(\[`host-flow\.md`\]\(host-flow\.md\) \| )\d+( \|)/, "$1999$2"));
    const findings = indexFindings(tmp);
    assert.equal(findings.length, 1);
    assert.match(findings[0].message, /budget 999/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("a_missing_view_link_is_one_finding", () => {
  const tmp = copyAgents();
  try {
    rewriteIndex(tmp, (text) => text.split("\n").filter((line) => !line.includes("[`KB-CONTEXT.md`](KB-CONTEXT.md)")).join("\n"));
    const findings = indexFindings(tmp);
    assert.equal(findings.length, 1);
    assert.match(findings[0].message, /KB-CONTEXT\.md is not linked/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("a_recipe_without_a_section_is_one_finding", () => {
  const tmp = copyAgents();
  try {
    rewriteIndex(tmp, (text) => text.replace(/### Adding a state field[\s\S]*?(?=### Adding a wire frame)/, "### Adding a state field\n\nRead the model.\n\n"));
    const findings = indexFindings(tmp);
    assert.equal(findings.length, 1);
    assert.match(findings[0].message, /names no § section/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("the_views_and_index_are_length_and_anchor_checked", () => {
  assert.deepEqual(lengthRun(ROOT), []);
  assert.deepEqual(verifiedRun(ROOT), []);
  assert.ok(lengthRun(ROOT).length === 0);
});
