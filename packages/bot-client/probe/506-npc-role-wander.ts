/**
 * Task 506 — the `npc` role owns the 505 wander mission even when the
 * 495/504 launcher passes `--goal patrol:<team places>`.
 *
 * The probe starts a fresh local host (`npcInstances:false`), builds the 504
 * launcher's actual 8 NPC argv through `npcLaunchSpecs` (the team patrol goal,
 * `--brain brains/npc-default.json`, `--brain-role npc`, the team file and the
 * seat), and spawns one proto-CLI child per host NPC with exactly those args.
 * The proto CLI must select the `wander` mission for the `npc` role (not the
 * patrol), assign it at spawn, and keep the wander loop running through the
 * 24 h launcher timeout. The 60 s cell samples each child's position.
 *
 * The child (`--child-run <ce-bot args>`) runs the proto `runCli` with the 504
 * args and an `onSession` sampler; the parent owns the host and prints the
 * child argv, the selected mission, the `NPCGOAL`/`WANDER`/`PLAN*`/`wander:`
 * lines, the 5 s OBS rows and the final table.
 *
 * Offline: the pure role→mission control (`missionForRole`) — the npc role is
 * wander, a soldier/team role keeps the parsed patrol.
 *
 * Run: npm run probe -- --tree proto 506-npc-role-wander.ts --seconds 60 --seats 8 --seed 20260917 --port 4173
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runCli } from "../src/cli.ts";
import { missionForRole, parseMission } from "../src/missions.ts";
import type { BotSession } from "../src/connection.ts";
import { resolveBrainFile } from "../src/brain-json.ts";
import { loadArena } from "../../../src/server/world-loader.ts";
import { loadSigner, mint } from "../../../src/server/auth/tokens.ts";
import { npcLaunchSpecs, startArenaServer } from "../../../src/server/main.ts";

const argv = process.argv.slice(2);
const arg = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const CHILD_RUN = argv[0] === "--child-run";
const SECONDS = Number(arg("seconds") ?? 60);
const SEATS = Number(arg("seats") ?? 8);
const SEED = Number(arg("seed") ?? 20260917);
const BRAIN = arg("brain") ?? "brains/npc-default.json";
const PORT = Number(arg("port") ?? 0);

const print = (line: string): void => { process.stdout.write(`${line}\n`); };

if (process.env.BOT_CLIENT_TREE !== "proto") {
  print("506 ABORT: run with --tree proto");
  process.exit(2);
}
print(`probe tree=${process.env.BOT_CLIENT_TREE}`);

// ---- the child: the proto CLI run with the 504 launcher's args -------------
if (CHILD_RUN) {
  const cliArgs = argv.slice(1);
  const argOf = (name: string): string | undefined => {
    const i = cliArgs.indexOf(`--${name}`);
    return i >= 0 ? cliArgs[i + 1] : undefined;
  };
  const childSeat = Number(argOf("seat") ?? 0);
  let t0 = 0;
  let last = { alive: false, place: "-", hp: "?", x: 0, z: 0 };
  let lastSession: BotSession | undefined;
  const timers: Array<ReturnType<typeof setInterval>> = [];
  const onSession = (session: BotSession): void => {
    lastSession = session;
    const seat = session.seat ?? childSeat;
    if (t0 === 0) t0 = Date.now();
    const timer = setInterval(() => {
      const self = session.world.self();
      if (!self) return;
      const place = session.world.placeOf(self)?.id ?? "-";
      const hp = session.world.health?.()?.hp ?? "?";
      last = { alive: true, place, hp: String(hp), x: self.x, z: self.z };
      print(`OBS t=${((Date.now() - t0) / 1000).toFixed(0)}s seat=${seat} at=${self.x.toFixed(2)},${self.z.toFixed(2)} place=${place} hp=${hp}`);
    }, 5_000);
    timers.push(timer);
  };
  const code = await runCli(cliArgs, {
    log: (line) => print(line),
    error: (line) => print(`CLI ERROR ${line}`),
    signals: false,
    onSession,
  });
  for (const timer of timers) clearInterval(timer);
  const self = lastSession?.world.self();
  const health = lastSession?.world.health?.();
  const alive = self !== undefined && health?.dead !== true;
  const place = self ? lastSession?.world.placeOf(self)?.id ?? "-" : last.place;
  print(`FINAL seat=${childSeat} alive=${alive ? 1 : 0} place=${place} hp=${health?.hp ?? last.hp} code=${code}`);
  // A 60 s cell ends on the mission timeout (code 3); that is the normal end,
  // not a failed child. Connection/auth failures keep their non-zero code.
  process.exit(code === 0 || code === 3 ? 0 : code);
}

// ---- offline: the resolved brain + the role→mission control ---------------
const resolved = resolveBrainFile(BRAIN);
const goals = resolved.brain.policy?.goals.map((goal) => goal.id) ?? [];
print(`BRAIN role=${resolved.brain.role ?? "-"} id=${resolved.brain.id} goals=${goals.join(",")} sources=${resolved.sources.join(",")}`);
const SOLDIER_GOALS = ["survive", "heal", "defend", "rearm", "mission", "idle"];
const soldier = goals.filter((id) => SOLDIER_GOALS.includes(id));
print(`BRAINGOALS old-present=${["wander", "escape", "evade", "fightback"].every((id) => goals.includes(id)) ? 1 : 0} soldier-present=${soldier.length === 0 ? 0 : 1} soldier=${soldier.join(",") || "-"}`);

const patrolOrder = parseMission("patrol:brutalist-building-1-cbake.floor-1.hall,brutalist-building-1-cbake.floor-2.hall");
const npcMission = missionForRole("npc", patrolOrder);
const soldierMission = missionForRole("soldier", patrolOrder);
const defaultMission = missionForRole(undefined, patrolOrder);
print(`MISSIONCONTROL parsed=${patrolOrder?.kind ?? "-"} npc=${npcMission?.kind ?? "-"} soldier=${soldierMission?.kind ?? "-"} default=${defaultMission?.kind ?? "-"}`);
if (npcMission?.kind !== "wander" || soldierMission?.kind !== "patrol" || defaultMission?.kind !== "patrol") {
  print("506 ABORT: the role→mission control failed (the npc role must own wander; others keep patrol)");
  process.exit(1);
}
if (soldier.length > 0 || goals.length !== 4) {
  print("506 ABORT: the 505 npc-default brain goal set changed; the 506 must not edit it");
  process.exit(1);
}

// ---- the host fixture: a fixed port and the operator's auth when provided ----
// The 506 probe previously used startLiveArena's random port and a fresh fixture
// keypair, so the operator could neither predict the port nor verify their qa
// token. With --port the host is on a known port; if the operator's
// ARENA_VERIFY_KEY_FILE and ARENA_NPC_TOKEN_FILE are present, the host uses that
// stable key and the operator's bot token for the 8 proto children, so the
// operator's existing web token authenticates. Otherwise the fixture keypair is
// minted (the old self-contained behavior).
type ProbeArena = { url: string; token: string; tokenFile: string; mode: "operator" | "fixture"; close: () => Promise<void> };

async function startProbeArena(port: number): Promise<ProbeArena> {
  const dir = mkdtempSync(join(tmpdir(), "ce-506-"));
  const verifyKey = process.env.ARENA_VERIFY_KEY_FILE?.trim()
    || (existsSync(join(homedir(), ".config", "ce-arena", "ed25519.pub.pem")) ? join(homedir(), ".config", "ce-arena", "ed25519.pub.pem") : undefined);
  const homeToken = join(homedir(), ".config", "ce-arena", "npc-token.pem");
  const repoToken = join(process.cwd(), "plan", "dsh-tasks", "logs", "npc-token.pem");
  const npcTokenFile = process.env.ARENA_NPC_TOKEN_FILE?.trim()
    || (existsSync(homeToken) ? homeToken : undefined)
    || (existsSync(repoToken) ? repoToken : undefined);
  const operator = verifyKey !== undefined && npcTokenFile !== undefined;
  let token: string;
  let tokenFile: string;
  if (operator) {
    process.env.ARENA_AUTH = "required";
    process.env.ARENA_VERIFY_KEY_FILE = verifyKey;
    process.env.ARENA_REVOKED_FILE = join(dir, "revoked.json");
    tokenFile = npcTokenFile;
    token = readFileSync(npcTokenFile, "utf8").trim();
  } else {
    const keyFile = join(dir, "ed25519.key.pem");
    const pubFile = join(dir, "ed25519.pub.pem");
    const pair = generateKeyPairSync("ed25519");
    const priv = pair.privateKey.export({ type: "pkcs8", format: "pem" });
    const pub = pair.publicKey.export({ type: "spki", format: "pem" });
    if (typeof priv !== "string" || typeof pub !== "string") throw new Error("expected PEM text");
    writeFileSync(keyFile, priv, { mode: 0o600 });
    writeFileSync(pubFile, pub);
    const signer = await loadSigner(keyFile);
    const bot = await mint(signer, { sub: "bot-live", role: "bot", scope: ["scene-graph", "chat"], ttlS: 3_600 });
    tokenFile = join(dir, "npc-token.txt");
    writeFileSync(tokenFile, bot.token, { mode: 0o600 });
    token = bot.token;
    process.env.ARENA_AUTH = "required";
    process.env.ARENA_VERIFY_KEY_FILE = pubFile;
    process.env.ARENA_REVOKED_FILE = join(dir, "revoked.json");
  }
  const host = await startArenaServer(port, true, { npcInstances: false });
  return {
    url: host.url,
    token,
    tokenFile,
    mode: operator ? "operator" : "fixture",
    close: async () => {
      await host.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// ---- the live 8-host NPC cell ---------------------------------------------
type SeatStats = {
  seat: number;
  name: string;
  team: string;
  initial: { x: number; z: number } | undefined;
  targets: Set<string>;
  npcGoals: Record<string, number>;
  mission: string;
  missionGoal: string;
  noPlan: number;
  noTarget: number;
  legFail: number;
  reached: number;
  timeout: number;
  soldierGoals: number;
  planStarts: number;
  firstObs?: { t: number; x: number; z: number; place: string };
  lastObs?: { t: number; x: number; z: number; place: string };
  maxDisp: number;
};
const stats: SeatStats[] = [];
const finalStates = new Map<number, { alive: boolean; place: string; hp: string; code: string }>();

function capture(seat: number, line: string): void {
  const st = stats.find((row) => row.seat === seat);
  if (!st) return;
  const target = /WANDER seat=(\d+) target=(-?[\d.]+),(-?[\d.]+) place=(\S+) sample=(\w+)/.exec(line);
  if (target) st.targets.add(`${target[2]},${target[3]}`);
  const goal = /NPCGOAL seat=(\d+) id=(\w+) priority=([\d.]+)/.exec(line);
  if (goal) {
    st.npcGoals[goal[2]!] = (st.npcGoals[goal[2]!] ?? 0) + 1;
    if (SOLDIER_GOALS.includes(goal[2]!)) st.soldierGoals += 1;
  }
  const mission = /MISSION selected=(\w+) role=(\S+) goal=(\S+)/.exec(line);
  if (mission) {
    st.mission = mission[1]!;
    st.missionGoal = mission[3]!;
  }
  if (line.includes("no plan:")) st.noPlan += 1;
  if (line.startsWith("[npc:") || line.includes("wander:")) {
    if (line.includes("wander: reached")) st.reached += 1;
    if (line.includes("wander: leg-fail")) st.legFail += 1;
    if (line.includes("wander: no target")) st.noTarget += 1;
    if (line.includes("wander: timeout")) st.timeout += 1;
  }
  if (line.includes("PLANSTART")) st.planStarts += 1;
  const obs = /^OBS t=(\d+)s seat=(\d+) at=(-?[\d.]+),(-?[\d.]+) place=(\S+)/.exec(line);
  if (obs) {
    const row = stats.find((item) => item.seat === Number(obs[2]));
    if (row) {
      const point = { t: Number(obs[1]), x: Number(obs[3]), z: Number(obs[4]), place: obs[5]! };
      if (!row.firstObs) row.firstObs = point;
      row.lastObs = point;
      if (row.initial) row.maxDisp = Math.max(row.maxDisp, Math.hypot(point.x - row.initial.x, point.z - row.initial.z));
      else row.maxDisp = Math.max(row.maxDisp, 0);
    }
  }
  const final = /^FINAL seat=(\d+) alive=(\d) place=(\S*) hp=(\S*) code=(\S+)/.exec(line);
  if (final) {
    finalStates.set(Number(final[1]), { alive: final[2] === "1", place: final[3]!, hp: final[4]!, code: final[5]! });
  }
}

let arena: ProbeArena | undefined;
const childProcs: Array<ReturnType<typeof spawn>> = [];
const startedAt = Date.now();

function spawnChild(seat: number, argLine: readonly string[]): Promise<number> {
  const child = spawn(process.execPath, [
    "--import", "./scripts/probe-register.mjs",
    fileURLToPath(import.meta.url),
    "--child-run",
    ...argLine,
  ], {
    cwd: process.cwd(),
    env: { ...process.env, BOT_CLIENT_TREE: "proto" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  childProcs.push(child);
  let buffer = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      print(line);
      capture(seat, line);
      nl = buffer.indexOf("\n");
    }
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8").trim();
    if (text.length > 0) print(`CHILD seat=${seat} stderr ${text}`);
  });
  return new Promise((resolve) => {
    child.on("error", (err) => {
      print(`CHILD seat=${seat} spawn-error=${err.message}`);
      resolve(1);
    });
    child.on("close", (code) => {
      if (buffer.trim().length > 0) {
        print(buffer.trim());
        capture(seat, buffer.trim());
      }
      print(`CHILD seat=${seat} exit=${code ?? "-"}`);
      resolve(code ?? 1);
    });
  });
}

try {
  if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535) {
    print(`506 ABORT: bad --port ${String(arg("port"))}`);
    throw new Error(`bad port ${String(arg("port"))}`);
  }
  const loaded = loadArena();
  arena = await startProbeArena(PORT);
  print(`HOST url=${arena.url} npcInstances=0 port=${PORT} auth=${arena.mode}`);
  const specs = await npcLaunchSpecs({ loaded, url: arena.url, tokenFile: arena.tokenFile, timeoutS: SECONDS });
  print(`LAUNCHER specs=${specs.length} goal=patrol team-dir=packages/bot-client/teams`);
  if (specs.length < SEATS) {
    print(`506 ABORT: launcher specs=${specs.length} < seats=${SEATS} (the team files did not cover the 8 host NPCs)`);
    throw new Error(`launcher specs ${specs.length} < seats ${SEATS}`);
  }
  for (const spec of specs.slice(0, SEATS)) {
    const initialView = loaded.world.store.view(spec.seat);
    stats.push({
      seat: spec.seat,
      name: spec.name,
      team: spec.teamId,
      initial: initialView ? { x: initialView.position.x, z: initialView.position.z } : undefined,
      targets: new Set(),
      npcGoals: {},
      mission: "-",
      missionGoal: "-",
      noPlan: 0,
      noTarget: 0,
      legFail: 0,
      reached: 0,
      timeout: 0,
      soldierGoals: 0,
      planStarts: 0,
      maxDisp: 0,
    });
  }
  const childArgs = new Map<number, string[]>();
  for (const spec of specs.slice(0, SEATS)) {
    const args = [...spec.args, "--seed", String(SEED)];
    childArgs.set(spec.seat, args);
    print(`CHILD seat=${spec.seat} args=${args.join(" ")}`);
  }
  const t0 = Date.now();
  print(`RUN t0=${new Date(t0).toISOString()} seconds=${SECONDS} seats=${stats.length} seed=${SEED} mode=npc-role-504-patrol-argv`);
  const codes = await Promise.all(stats.map((st) => spawnChild(st.seat, childArgs.get(st.seat) ?? [])));
  const elapsed = ((Date.now() - t0) / 1_000).toFixed(1);

  for (const st of stats) {
    print(`SEAT seat=${st.seat} mission=${st.mission} missionGoal=${st.missionGoal} code=${finalStates.get(st.seat)?.code ?? codes[st.seat - 1]} targets=${st.targets.size} maxDisp=${st.maxDisp.toFixed(1)} noPlan=${st.noPlan} noTarget=${st.noTarget} legFail=${st.legFail} reached=${st.reached} timeout=${st.timeout} soldierGoals=${st.soldierGoals} plans=${st.planStarts}`);
  }
  const rows = stats.map((st) => finalStates.get(st.seat));
  const connected = rows.filter((row) => row !== undefined).length;
  const alive = rows.filter((row) => row?.alive === true).length;
  const selectedWander = stats.filter((st) => st.mission === "wander").length;
  const minTargets = Math.min(...stats.map((st) => st.targets.size));
  const minDisp = Math.min(...stats.map((st) => st.maxDisp));
  const totalSoldier = stats.reduce((sum, st) => sum + st.soldierGoals, 0);
  const totalNoPlan = stats.reduce((sum, st) => sum + st.noPlan, 0);
  const totalNoTarget = stats.reduce((sum, st) => sum + st.noTarget, 0);
  print(`SUMMARY elapsed=${elapsed}s connected=${connected}/${stats.length} alive=${alive}/${stats.length} mission-wander=${selectedWander}/${stats.length} minTargets=${minTargets} minDisp=${minDisp.toFixed(1)}m noPlan=${totalNoPlan} noTarget=${totalNoTarget} soldierGoals=${totalSoldier}`);
  const failures: string[] = [];
  if (connected !== stats.length) failures.push("connected");
  if (alive !== stats.length) failures.push("alive");
  if (selectedWander !== stats.length) failures.push("mission");
  if (minTargets < 4) failures.push("targets");
  if (minDisp <= 1) failures.push("moved");
  if (totalSoldier !== 0) failures.push("soldierGoals");
  print(`SUMMARY checks=${failures.length === 0 ? "ok" : "fail"} failed=${failures.join(",") || "-"}`);
  if (failures.length > 0) process.exitCode = 1;
  print("506 DONE");
} catch (err) {
  print(`506 ERROR ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  for (const child of childProcs) {
    if (child.exitCode === null && child.killed === false) {
      try {
        child.kill();
      } catch {
        // already gone
      }
    }
  }
  try {
    await arena?.close();
  } catch {
    // already closed
  }
  print(`506 closed elapsed=${((Date.now() - startedAt) / 1_000).toFixed(1)}s`);
}
