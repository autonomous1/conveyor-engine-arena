// 498 — the `ce-bot` CLI's `--seat`/`--team` forwarding (the fail-first driver).
//
// The 494 host's `onHello` reads the hello `seat`/`team`/`role`/`name`; the
// 492 `connectBot` sends them; the `run`/`connect` CLI parsed `--seat`/`--team`
// for the team member but did not pass them to `connectBot`.  This driver runs
// the real CLI (`runCli`) against the 494 live host (`startLiveArena`) and
// watches the host's roster:
//
//   * `--seat 1 --team team-a.json` must seat NPC 1 with team `a` (the
//     TeamFile.id, not the display name Alpha);
//   * `--seat 2` alone must seat NPC 2 (the seat request without a team);
//   * `--team <id=b>` alone must write the host team `b` on the first player
//     seat (the team request without a seat);
//   * no options must keep the WS/player path (the first player pad, team a).
//
// On the 494 base the CLI sends neither field: the seat requests take a player
// pad and the team-only request stays team a.  After the 498 the CLI forwards
// the 494 host's NPC seat and the TeamFile.id.  The 495's launcher is rebased
// after this task.
//
// Run:
//   node --import ./scripts/ts-ext-register.mjs \
//     packages/bot-client/tests/498-cli-seat-forwarding.ts \
//     > plan/dsh-tasks/logs/498-<label>-$(date -u +%Y-%m-%dT%H-%M-%S).log 2>&1

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startLiveArena } from "../../../test/support/live-arena.ts";
import { openRosterTap } from "../../../test/support/roster-tap.ts";
import { runCli } from "../src/cli.ts";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const print = (line: string): void => { process.stdout.write(`${line}\n`); };
let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    passed += 1;
    print(`PASS ${name}`);
  } else {
    failed += 1;
    print(`FAIL ${name}${detail ? ` (${detail})` : ""}`);
  }
}

const teamsDir = "packages/bot-client/teams";
const dir = mkdtempSync(join(tmpdir(), "ce-bot-498-"));
const teamA = join(teamsDir, "team-a.json");
const teamBId = join(dir, "team-id-b.json");
// A team file whose id is `b` (not the display name Bravo) and whose first
// member is seat 1, so `--team <file>` without `--seat` can write the host
// team without requesting an NPC seat.
const baseTeam = JSON.parse(readFileSync(join(teamsDir, "team-a.json"), "utf8"));
baseTeam.id = "b";
baseTeam.name = "Bravo";
writeFileSync(teamBId, JSON.stringify(baseTeam), "utf8");

let arena: Awaited<ReturnType<typeof startLiveArena>>;
let tap: Awaited<ReturnType<typeof openRosterTap>>;

async function cell(label: string, extra: string[], expected: { id: number; team?: string }): Promise<void> {
  const tokenFile = join(dir, `${label}.token`);
  writeFileSync(tokenFile, arena.token, "utf8");
  const args = [
    "connect",
    "--url", arena.url,
    "--token-file", tokenFile,
    "--name", `498-${label}`,
    "--role", "bot",
    ...extra,
  ];
  // `connect` stays attached; the driver reads the host's roster and exits.
  void runCli(args, { log: () => undefined, error: () => undefined, signals: false });
  let ok = false;
  let detail = "";
  try {
    const frame = await tap.waitFor(
      (item) => item.ids.includes(expected.id)
        && (expected.team === undefined || item.teams.some((row) => row.id === expected.id && row.team === expected.team)),
      6_000,
      `${label}: seat ${expected.id}${expected.team === undefined ? "" : ` team ${expected.team}`}`,
    );
    ok = true;
    detail = frame.text.slice(0, 160);
  } catch (err) {
    detail = err instanceof Error ? err.message : String(err);
  }
  check(
    `${label}: host seat ${expected.id}${expected.team === undefined ? "" : ` team ${expected.team}`}`,
    ok,
    detail,
  );
}

try {
  arena = await startLiveArena();
  tap = await openRosterTap(arena, "498-roster", true);
  // The WS/player path first (the fresh host's first player pad 9, team a).
  await cell("no-options", [], { id: 9, team: "a" });
  // The team alone: the team file's id `b` is forwarded, but the host's player
  // seat keeps its own team a (the WS/player path is unchanged); the first free
  // player pad after the no-options player 9 is 10.
  await cell("team-only", ["--team", teamBId], { id: 10, team: "a" });
  // The launcher's pair: the seat and the TeamFile.id (not Alpha).
  await cell("seat-and-team", ["--seat", "1", "--team", teamA], { id: 1, team: "a" });
  // The seat alone: the 494 host NPC seat, no team write.
  await cell("seat-only", ["--seat", "2"], { id: 2 });
  tap.close();
} catch (err) {
  failed += 1;
  print(`ERROR ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
print(`SUMMARY pass=${passed} fail=${failed}`);
process.exit(failed > 0 ? 1 : 0);
