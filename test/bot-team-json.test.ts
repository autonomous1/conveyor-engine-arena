import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { loadTeam, memberAt } from "../packages/bot-client/src/team-json.ts";
import { runCli } from "../packages/bot-client/src/cli.ts";

const TEAM_A = "packages/bot-client/teams/team-a.json";
const TEAM_B = "packages/bot-client/teams/team-b.json";
/** The arena facts the loader cross-checks (the real values, kept narrow). */
const VIEW = {
  modelChoices: ["grok-bot", "player-1"],
  playerSpawns: [{ team: "a" }, { team: "b" }],
};

function withTeam(body: unknown, run: (file: string) => void): void {
  const dir = mkdtempSync(path.join(tmpdir(), "team-json-"));
  const file = path.join(dir, "team.json");
  writeFileSync(file, JSON.stringify(body));
  try {
    run(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function base(): Record<string, unknown> {
  return {
    v: 1,
    id: "a",
    name: "Alpha",
    spawn: "a",
    friends: ["a"],
    foes: ["b"],
    objective: { kind: "eliminate" },
    members: [{ seat: 1, name: "alpha-1", model: "grok-bot", brain: { path: "brains/soldier-default.json" } }],
  };
}

test("team_loader_validates_the_closed_schema", () => {
  const teamA = loadTeam(TEAM_A, VIEW);
  const teamB = loadTeam(TEAM_B, VIEW);
  assert.equal(teamA.id, "a");
  assert.equal(teamA.spawn, "a");
  assert.deepEqual(teamA.friends, ["a"]);
  assert.deepEqual(teamA.foes, ["b"]);
  assert.equal(teamA.objective.kind, "eliminate");
  assert.equal(teamA.members.length, 4);
  assert.equal(teamB.members.length, 3);
  assert.equal(memberAt(teamA, 2)?.name, "alpha-2");
  assert.equal(memberAt(teamB, 7)?.model, "grok-bot");
  assert.equal(memberAt(teamA, 9), undefined);
  // The view is read-only.
  assert.equal(VIEW.modelChoices.length, 2);
  assert.equal(VIEW.playerSpawns.length, 2);

  withTeam({ ...base(), extra: 1 }, (file) => assert.throws(() => loadTeam(file), /\.extra: unknown key/));
  const duplicated = base();
  duplicated.members = [
    { seat: 1, name: "a", model: "grok-bot", brain: { path: "brains/soldier-default.json" } },
    { seat: 1, name: "b", model: "grok-bot", brain: { path: "brains/soldier-default.json" } },
  ];
  withTeam(duplicated, (file) => assert.throws(() => loadTeam(file), /duplicate seat 1/));
  withTeam({ ...base(), members: [] }, (file) => assert.throws(() => loadTeam(file), /members: expected a non-empty array/));
  const badSeat = base();
  badSeat.members = [{ seat: 0, name: "a", model: "grok-bot", brain: { path: "brains/soldier-default.json" } }];
  withTeam(badSeat, (file) => assert.throws(() => loadTeam(file), /\.seat: expected a positive integer/));
  const badMemberKey = base();
  badMemberKey.members = [{ seat: 1, name: "a", model: "grok-bot", brain: { path: "brains/soldier-default.json" }, nope: 1 }];
  withTeam(badMemberKey, (file) => assert.throws(() => loadTeam(file), /members\[0\]\.nope: unknown key/));
});

test("team_loader_cross_checks_the_view", () => {
  const badModel = base();
  badModel.members = [{ seat: 1, name: "a", model: "nope", brain: { path: "brains/soldier-default.json" } }];
  withTeam(badModel, (file) => assert.throws(() => loadTeam(file, VIEW), /members\[0\]\.model: not in modelChoices \(grok-bot,player-1\)/));
  withTeam({ ...base(), spawn: "z" }, (file) => assert.throws(() => loadTeam(file, VIEW), /\.spawn: unknown arena team "z"/));
  withTeam({ ...base(), foes: ["a", "z"] }, (file) => assert.throws(() => loadTeam(file, VIEW), /\.foes: unknown arena team "z"/));
  // Without a view the model/spawn checks are skipped (the CLI has no arena).
  withTeam({ ...base(), spawn: "z" }, (file) => assert.equal(loadTeam(file).spawn, "z"));
});

test("team_loader_validates_the_member_brain", () => {
  const badPath = base();
  badPath.members = [{ seat: 1, name: "a", model: "grok-bot", brain: { path: "brains/nope.json" } }];
  withTeam(badPath, (file) => assert.throws(() => loadTeam(file), /brains\/nope\.json/));
  const badRole = base();
  badRole.members = [{ seat: 1, name: "a", model: "grok-bot", brain: { role: "nope" } }];
  withTeam(badRole, (file) => assert.throws(() => loadTeam(file), /no brain for role "nope"/));
  const emptyBrain = base();
  emptyBrain.members = [{ seat: 1, name: "a", model: "grok-bot", brain: {} }];
  withTeam(emptyBrain, (file) => assert.throws(() => loadTeam(file), /a brain needs a path or a role/));
});

test("the_cli_resolves_the_member_and_the_explicit_flags_win", async () => {
  const run = async (argv: string[]): Promise<{ code: number; out: string }> => {
    const out: string[] = [];
    const code = await runCli(argv, { log: (line) => out.push(line), error: (line) => out.push(`ERR ${line}`) });
    return { code, out: out.join("\n") };
  };

  const member = await run(["connect", "--team", TEAM_A, "--seat", "2", "--dry-run"]);
  assert.equal(member.code, 0);
  assert.match(member.out, /TEAM seat=2 name=alpha-2 model=player-1 brain=path:brains\/soldier-default\.json/);

  // An explicit --model wins over the member's model.
  const modelWin = await run(["connect", "--team", TEAM_A, "--seat", "2", "--model", "grok-bot", "--dry-run"]);
  assert.match(modelWin.out, /model=grok-bot/);

  // An explicit --brain wins over the member's brain.
  const brainWin = await run(["connect", "--team", TEAM_B, "--seat", "7", "--brain", "brains/soldier-default.json", "--dry-run"]);
  assert.match(brainWin.out, /brain=explicit:brains\/soldier-default\.json/);

  const missing = await run(["connect", "--team", TEAM_A, "--seat", "9", "--dry-run"]);
  assert.equal(missing.code, 1);
  assert.match(missing.out, /no member at seat 9/);
});
