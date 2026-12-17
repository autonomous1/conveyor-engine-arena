import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_DOCTRINE,
  canonicalJson,
  resolveBrainFile,
} from "../packages/bot-client/src/brain-json.ts";

/**
 * The 289 parity: the resolved canonical JSON of the two committed brains was
 * hashed before and after the base/overlay split. The fixtures are those exact
 * bytes (`plan/dsh-tasks/logs/289-resolve-*-after.json`).
 */
const GOLDEN = [
  {
    file: "brains/soldier-default.json",
    fixture: "test/fixtures/brains/soldier-default.resolved.json",
    hash: "b7dc8d013ac901039bf20aab4ca1d42ef5c25cdfd5d22c84922b03c063e23e74",
    sources: ["brains/base.json", "brains/soldier-default.json"],
  },
  {
    file: "brains/commander-flank.json",
    fixture: "test/fixtures/brains/commander-flank.resolved.json",
    hash: "f0938292623458f00024e72437926ef10dfc7f1bab1fc43d56fd4b1b29cfd735",
    sources: ["brains/base.json", "brains/commander-flank.json"],
  },
] as const;

function withDir(body: (dir: string, write: (name: string, value: unknown) => string) => void): void {
  const dir = mkdtempSync(path.join(tmpdir(), "brain-inherit-"));
  const write = (name: string, value: unknown): string => {
    const target = path.join(dir, name);
    writeFileSync(target, JSON.stringify(value));
    return target;
  };
  try {
    body(dir, write);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("resolve_extends_merges_base_then_overlay", () => {
  withDir((_dir, write) => {
    write("base.json", {
      v: 1,
      doctrine: { plan: { replanMs: 1_000 }, attack: { retreatHp: 20 } },
      policy: { params: { fireS: 8, keep: 1 }, actions: [], goals: [] },
    });
    write("mid.json", {
      v: 1,
      doctrine: { plan: { replanMs: 2_000 } },
    });
    const leaf = write("leaf.json", {
      v: 1,
      extends: ["base.json", "mid.json"],
      id: "leaf",
      doctrine: { attack: { retreatHp: 35 } },
    });
    const resolved = resolveBrainFile(leaf);
    assert.deepEqual(resolved.sources.map((s) => path.basename(s)), ["base.json", "mid.json", "leaf.json"]);
    assert.equal(resolved.brain.id, "leaf");
    assert.equal(resolved.brain.doctrine.attack.retreatHp, 35, "the leaf wins");
    assert.equal(resolved.brain.doctrine.plan.replanMs, 2_000, "the later source wins");
    assert.equal(resolved.brain.policy?.params.fireS, 8, "a base value is inherited");
    assert.equal("extends" in resolved.brain, false, "extends is stripped from the resolved brain");
  });
});

test("resolve_merges_policy_actions_and_goals_by_id", () => {
  withDir((_dir, write) => {
    const action = (id: string, exec: string, bind: string): Record<string, unknown> => ({ id, exec, bind, cost: 1 });
    const goal = (id: string): Record<string, unknown> => ({ id, want: {}, priority: 1 });
    write("base.json", {
      v: 1,
      policy: {
        actions: [action("a", "pickup", "healthCrate"), action("b", "pickup", "healthCrate")],
        goals: [goal("g1"), goal("g2")],
      },
    });
    const leaf = write("leaf.json", {
      v: 1,
      extends: "base.json",
      policy: {
        actions: [action("b", "reload", "ammoCrate"), action("c", "pickup", "ammoCrate")],
        goals: [goal("g1")],
      },
    });
    const actions = resolveBrainFile(leaf).brain.policy!.actions;
    assert.deepEqual(actions.map((row) => row.id), ["a", "b", "c"], "replace same id, append new, keep base order");
    assert.equal(actions[1]!.exec, "reload", "the overlay row replaced the base row");
    assert.deepEqual(resolveBrainFile(leaf).brain.policy!.goals.map((row) => row.id), ["g1", "g2"]);
  });
});

test("resolve_null_deletes_a_map_key_and_arrays_replace", () => {
  withDir((_dir, write) => {
    write("base.json", {
      v: 1,
      doctrine: { attack: { slideOffsetsRad: [0.6, -0.6] } },
      policy: { params: { fireS: 8, keep: 1 }, actions: [], goals: [] },
    });
    const leaf = write("leaf.json", {
      v: 1,
      extends: "base.json",
      doctrine: { attack: { slideOffsetsRad: [1.8, -1.8] } },
      policy: { params: { keep: null }, actions: [], goals: [] },
    });
    const brain = resolveBrainFile(leaf).brain;
    assert.deepEqual(brain.doctrine.attack.slideOffsetsRad, [1.8, -1.8], "a plain array replaces");
    assert.equal(brain.policy?.params.fireS, 8);
    assert.equal("keep" in (brain.policy?.params ?? {}), false, "null deletes the map key");
  });
});

test("resolve_replaces_expression_objects_whole", () => {
  withDir((_dir, write) => {
    const base = { and: [{ var: "targetPresent" }, { var: "threatVisible" }] };
    const over = { or: [{ var: "targetPresent" }, { var: "threatVisible" }] };
    write("base.json", { v: 1, policy: { facts: { f: base }, actions: [], goals: [] } });
    const leaf = write("leaf.json", { v: 1, extends: "base.json", policy: { facts: { f: over }, actions: [], goals: [] } });
    const fact = resolveBrainFile(leaf).brain.policy!.facts.f;
    assert.deepEqual(fact, over, "an expression is replaced whole, never patched");
  });
});

test("resolve_names_the_chain_on_a_cycle", () => {
  withDir((dir, write) => {
    write("a.json", { v: 1, extends: "b.json" });
    const b = write("b.json", { v: 1, extends: "a.json" });
    void dir;
    assert.throws(() => resolveBrainFile(b), /extends cycle .*b\.json -> .*a\.json -> .*b\.json/);
  });
});

test("resolve_names_the_chain_on_an_unknown_ancestor", () => {
  withDir((_dir, write) => {
    const leaf = write("leaf.json", { v: 1, extends: "nope.json" });
    assert.throws(() => resolveBrainFile(leaf), /brain .*nope\.json: .*ENOENT/);
  });
});

test("resolve_rejects_a_depth_over_five", () => {
  withDir((_dir, write) => {
    const files: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      files.push(write(`f${i}.json`, { v: 1, extends: i < 6 ? `f${i + 1}.json` : undefined }));
    }
    assert.throws(() => resolveBrainFile(files[0]!), /extends depth > 5/);
  });
});

test("resolve_carries_the_error_chain_for_a_bad_leaf", () => {
  withDir((_dir, write) => {
    write("base.json", { v: 1, doctrine: { attack: { retreatHp: 20 } } });
    const leaf = write("leaf.json", { v: 1, extends: "base.json", doctrine: { attack: { retreatHp: "high" } } });
    assert.throws(() => resolveBrainFile(leaf), /\(via .*base\.json\): doctrine\.attack\.retreatHp/);
  });
});

test("golden_snapshots_resolve_byte_equal", () => {
  for (const row of GOLDEN) {
    const resolved = resolveBrainFile(row.file);
    assert.equal(resolved.hash, row.hash, `${row.file} resolved hash`);
    assert.deepEqual(resolved.sources, [...row.sources]);
    const text = readFileSync(row.fixture, "utf8").trimEnd();
    assert.equal(canonicalJson(resolved.brain), text, `${row.file} canonical bytes`);
    assert.deepEqual(JSON.parse(text), resolved.brain, `${row.file} deep-equal`);
    assert.equal(canonicalJson(resolved.brain), canonicalJson(JSON.parse(text)));
  }
  // The golden values still equal the defaults migration: the soldier's 16 keys.
  assert.equal(DEFAULT_DOCTRINE.movement.walkClearanceM, 0.06);
  assert.equal(DEFAULT_DOCTRINE.team.doneClaimTtlMs, 60_000);
  assert.equal(DEFAULT_DOCTRINE.plan.exhaustedWaitMs, 1_500);
  assert.equal(DEFAULT_DOCTRINE.plan.altStandPenaltyM, 1.0);
});
