import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  loadRoles,
  resolveBrainChoice,
} from "../packages/bot-client/src/brain-json.ts";
import { runCli } from "../packages/bot-client/src/cli.ts";

test("role_map_resolves_and_refuses", () => {
  // The role map is data: soldier -> soldier-default, commander -> commander-flank.
  const soldier = resolveBrainChoice({ role: "soldier" });
  assert.ok(soldier, "soldier did not resolve");
  assert.equal(soldier!.id, "soldier-default");
  assert.equal(soldier!.role, "soldier");
  const commander = resolveBrainChoice({ role: "commander" });
  assert.ok(commander);
  assert.equal(commander!.id, "commander-flank");
  assert.equal(resolveBrainChoice({ role: "commander", risk: "high" })!.id, "commander-flank");
  // `--brain <file>` wins over a role.
  assert.equal(resolveBrainChoice({ file: "brains/soldier-default.json", role: "commander" })!.id, "soldier-default");
  // Unknown role: undefined here; the CLI prints `SELECT unknown=… no-brain` and exits 2.
  assert.equal(resolveBrainChoice({ role: "nobody" }), undefined);

  // A role bundle that names an unknown brain id is a load error with its path.
  const dir = mkdtempSync(path.join(tmpdir(), "roles-"));
  try {
    const bad = path.join(dir, "roles.json");
    writeFileSync(bad, JSON.stringify({ v: 1, brains: {}, roles: { soldier: { default: "missing" } } }));
    assert.throws(() => loadRoles(bad), /roles\.roles\.soldier\.default names unknown brain/);
    const badV = path.join(dir, "v.json");
    writeFileSync(badV, JSON.stringify({ v: 2, brains: {}, roles: {} }));
    assert.throws(() => loadRoles(badV), /v must be 1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two_sessions_keep_their_own_brain", () => {
  // Two seats in one process: each resolves its own file; the doctrine/policy
  // values differ and nothing is shared.
  const soldier = resolveBrainChoice({ role: "soldier" })!;
  const commander = resolveBrainChoice({ role: "commander" })!;
  assert.equal(soldier.file.doctrine.attack.retreatHp, 25);
  assert.equal(commander.file.doctrine.attack.retreatHp, 35);
  assert.equal(soldier.file.policy!.params.fireS, 8);
  assert.equal(commander.file.policy!.params.fireS, 6);
  assert.notEqual(soldier.file, commander.file);
  assert.equal(soldier.file.id, "soldier-default");
  assert.equal(commander.file.id, "commander-flank");
  // Resolving the same role again does not mutate the first session's object.
  const again = resolveBrainChoice({ role: "soldier" })!;
  assert.equal(again.file.doctrine.attack.retreatHp, 25);
  assert.equal(soldier.file.doctrine.attack.retreatHp, 25);
});

test("cli_refuses_a_bad_risk_and_an_unknown_role_before_connecting", async () => {
  const errors: string[] = [];
  const badRisk = await runCli(["run", "--risk", "extreme"], { log: () => {}, error: (line) => errors.push(line) });
  assert.equal(badRisk, 1);
  assert.ok(errors.some((line) => line.includes("bad risk")), errors.join("\n"));

  const dir = mkdtempSync(path.join(tmpdir(), "select-"));
  try {
    const token = path.join(dir, "token");
    writeFileSync(token, "x");
    const noBrain = await runCli(
      ["run", "--url", "ws://127.0.0.1", "--token-file", token, "--goal", "idle", "--brain-role", "nobody"],
      { log: () => {}, error: (line) => errors.push(line) },
    );
    assert.equal(noBrain, 2);
    assert.ok(errors.some((line) => line.includes("SELECT unknown=nobody no-brain")), errors.join("\n"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
