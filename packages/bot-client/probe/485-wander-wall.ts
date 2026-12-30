/**
 * Task 485 — the 8-host-NPC wander wall-contact/stuck diagnostic driver.
 *
 * Starts a host with `npcInstances:false` (the 8 host NPCs only; no 4v4, no 495
 * launcher), then spawns the 507 proto command-suite `--npc --seats 8` attached
 * to it (the updated 507 toolset; read-only). The shell seats the 8 host NPCs
 * as team `npc` command hosts (the 505 `npc-default`/`wander`); the driver
 * sends `team npc wander 2`, captures the 120 s wall cell (the command-suite's
 * COLLIDE/CONTACT/FOLLOWER/OBS/`SHELL collisions` and the 505 `WANDER`/
 * `NPCGOAL`/`wander:`/`PLAN*` lines), then `status`/`q`.
 *
 * Run: npm run probe -- --tree proto 485-wander-wall.ts --seconds 120 --seats 8 --seed 20260917
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { startArenaServer } from "../../../src/server/main.ts";
import { loadSigner, mint } from "../../../src/server/auth/tokens.ts";

const argv = process.argv.slice(2);
const arg = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const SECONDS = Number(arg("seconds") ?? 120);
const SEATS = Number(arg("seats") ?? 8);
const PORT = Number(arg("port") ?? 0);
const STARTED = Date.now();

const print = (line: string): void => { process.stdout.write(`${line}\n`); };
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
if (process.env.BOT_CLIENT_TREE !== "proto") {
  print("485 ABORT: run with --tree proto");
  process.exit(2);
}
print(`probe tree=${process.env.BOT_CLIENT_TREE}`);

type ProbeArena = { url: string; token: string; tokenFile: string; mode: "operator" | "fixture"; close: () => Promise<void> };

async function startProbeArena(port: number): Promise<ProbeArena> {
  const dir = mkdtempSync(join(tmpdir(), "ce-485-"));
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
  process.env.ARENA_AUTH = "required";
  process.env.ARENA_REVOKED_FILE = join(dir, "revoked.json");
  if (operator) {
    process.env.ARENA_VERIFY_KEY_FILE = verifyKey;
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
    process.env.ARENA_VERIFY_KEY_FILE = pubFile;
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

let arena: ProbeArena | undefined;
let child: ReturnType<typeof spawn> | undefined;
let exitCode = 0;

type Stats = {
  shellReady: boolean;
  seats: Set<number>;
  members: Set<number>;
  npcMembers: Set<number>;
  teamNpc: number[];
  wanderStarts: number;
  wanderEnds: number;
  collides: number;
  contacts: number;
  followers: number;
  directs: number;
  grazes: number;
  stuck: number;
  wanderLines: number;
  npcGoals: number;
  noTarget: number;
  noPlan: number;
  planStart: number;
  planResult: number;
  lastObs: Map<number, { t: number; x: number; z: number; place: string; hp: string; task: string }>;
  firstObs: Map<number, { x: number; z: number }>;
  walls: Map<string, number>;
  directWalls: Map<string, number>;
};
const stats: Stats = {
  shellReady: false,
  seats: new Set(),
  members: new Set(),
  npcMembers: new Set(),
  teamNpc: [],
  wanderStarts: 0,
  wanderEnds: 0,
  collides: 0,
  contacts: 0,
  followers: 0,
  directs: 0,
  grazes: 0,
  stuck: 0,
  wanderLines: 0,
  npcGoals: 0,
  noTarget: 0,
  noPlan: 0,
  planStart: 0,
  planResult: 0,
  lastObs: new Map(),
  firstObs: new Map(),
  walls: new Map(),
  directWalls: new Map(),
};

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function capture(line: string): void {
  const seat = /^SHELL seat (\d+) self=/.exec(line);
  if (seat) stats.seats.add(Number(seat[1]));
  const member = /^SHELL member seat=(\d+) /.exec(line);
  if (member) {
    stats.members.add(Number(member[1]));
    if (line.includes("brain=brains/npc-default.json")) stats.npcMembers.add(Number(member[1]));
  }
  const team = /^SHELL team=npc seats=\[([^\]]*)\] count=(\d+)/.exec(line);
  if (team) stats.teamNpc = team[1]!.split(",").filter((v) => v.length > 0).map(Number);
  if (line.includes("wander start")) stats.wanderStarts += 1;
  if (line.includes("wander end")) stats.wanderEnds += 1;
  if (line.startsWith("COLLIDE ")) stats.collides += 1;
  if (line.startsWith("CONTACT ")) stats.contacts += 1;
  if (line.startsWith("FOLLOWER ")) {
    stats.followers += 1;
    const wall = /wall=([^ ]+)/.exec(line);
    if (wall && wall[1] !== "-") bump(stats.walls, wall[1]);
    if (line.includes("direct=1")) {
      stats.directs += 1;
      if (wall) bump(stats.directWalls, wall[1]!);
    }
    if (line.includes("graze=1")) stats.grazes += 1;
    if (line.includes("stuck=1")) stats.stuck += 1;
  }
  if (line.includes("WANDER seat=")) stats.wanderLines += 1;
  if (line.includes("NPCGOAL ")) stats.npcGoals += 1;
  if (line.includes("wander: no target")) stats.noTarget += 1;
  if (line.includes("no plan")) stats.noPlan += 1;
  if (line.includes("PLANSTART ")) stats.planStart += 1;
  if (line.includes("PLANRESULT ")) stats.planResult += 1;
  const obs = /^OBS t=([\d.]+)s seat=(\d+) at=(-?[\d.]+),(-?[\d.]+) place=(\S+) hp=(\S*) task=(\S+)/.exec(line);
  if (obs) {
    const seat = Number(obs[2]);
    const point = { x: Number(obs[3]), z: Number(obs[4]) };
    stats.lastObs.set(seat, { t: Number(obs[1]), x: point.x, z: point.z, place: obs[5]!, hp: obs[6]!, task: obs[7]! });
    if (!stats.firstObs.has(seat)) stats.firstObs.set(seat, point);
  }
}

try {
  arena = await startProbeArena(PORT);
  const port = new URL(arena.url).port;
  print(`HOST url=${arena.url} auth=${arena.mode} npcInstances=0 port=${port}`);
  const args = [
    "--import", "./scripts/probe-register.mjs",
    "packages/bot-client/probe/command-suite.ts",
    "--shell",
    "--attach", `ws://127.0.0.1:${port}`,
    "--npc",
    "--seats", String(SEATS),
    "--label", "485-wander-wall-cmd",
  ];
  print(`COMMAND-SUITE args=${args.slice(2).join(" ")}`);
  print(`RUN t0=${new Date().toISOString()} seconds=${SECONDS} seats=${SEATS} seed=${arg("seed") ?? "-"}`);
  child = spawn(process.execPath, args, {
    cwd: process.cwd(),
    env: { ...process.env, BOT_CLIENT_TREE: "proto", CE_TOKEN: arena.token, ARENA_NPC_TOKEN_FILE: arena.tokenFile },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "";
  let sent = false;
  const send = (text: string): void => {
    print(`SEND ${text.replace(/\n/g, " | ")}`);
    child?.stdin?.write(text);
  };
  const onLine = (line: string): void => {
    print(line);
    const body = line.replace(/^t=[\d.]+s /, "");
    capture(body);
    if (!sent && body.startsWith("SHELL seats=[")) {
      sent = true;
      stats.shellReady = true;
      send("team npc wander 2\n");
    }
  };
  child.stdout?.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      onLine(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf("\n");
    }
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8").trim();
    if (text.length > 0) print(`STDERR ${text}`);
  });
  const done = new Promise<number>((resolve) => {
    child?.on("error", (err) => { print(`CHILD error ${err.message}`); resolve(1); });
    child?.on("close", (code) => resolve(code ?? 1));
  });
  for (let i = 0; i < 160 && !stats.shellReady; i += 1) await sleep(250);
  if (!stats.shellReady) {
    print("485 ABORT: the command-suite shell did not reach SHELL seats=");
    exitCode = 1;
  } else {
    await sleep(Math.max(1, SECONDS) * 1_000);
    if (child.exitCode === null) send("status\n");
    await sleep(2_000);
    if (child.exitCode === null) send("q\n");
  }
  const code = await done;
  if (buffer.trim().length > 0) onLine(buffer.trim());
  const npcSeats = [...stats.npcMembers].sort((a, b) => a - b);
  const alive = npcSeats.filter((s) => {
    const row = stats.lastObs.get(s);
    return row !== undefined && row.hp !== "0" && row.hp !== "?" && row.hp !== "";
  }).length;
  const outside = npcSeats.filter((s) => stats.lastObs.get(s)?.place === "outside").length;
  const disp = npcSeats.map((s) => {
    const first = stats.firstObs.get(s);
    const last = stats.lastObs.get(s);
    return first && last ? Math.hypot(last.x - first.x, last.z - first.z) : 0;
  });
  const minDisp = disp.length > 0 ? Math.min(...disp) : 0;
  const topWalls = [...stats.walls.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, n]) => `${k}:${n}`).join(",") || "-";
  const topDirect = [...stats.directWalls.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, n]) => `${k}:${n}`).join(",") || "-";
  print(`SUMMARY childExit=${code} seats=${stats.seats.size}/${SEATS} members=${stats.members.size}/${SEATS} npcMembers=${stats.npcMembers.size}/${SEATS} teamNpc=${stats.teamNpc.join(",") || "-"} wanderStarts=${stats.wanderStarts} wanderEnds=${stats.wanderEnds} alive=${alive}/${SEATS} outside=${outside}/${SEATS} minDisp=${minDisp.toFixed(1)}m COLLIDE=${stats.collides} CONTACT=${stats.contacts} FOLLOWER=${stats.followers} direct=${stats.directs} graze=${stats.grazes} stuck=${stats.stuck} WANDER=${stats.wanderLines} NPCGOAL=${stats.npcGoals} noTarget=${stats.noTarget} noPlan=${stats.noPlan} PLANSTART=${stats.planStart} PLANRESULT=${stats.planResult} walls=${topWalls} directWalls=${topDirect}`);
  const failures: string[] = [];
  if (stats.seats.size !== SEATS) failures.push("seats");
  if (stats.members.size !== SEATS) failures.push("members");
  if (stats.npcMembers.size !== SEATS) failures.push("npc-members");
  if (stats.teamNpc.length !== SEATS) failures.push("team-npc");
  if (stats.wanderStarts !== SEATS) failures.push("wander-start");
  if (alive !== SEATS) failures.push("alive");
  print(`SUMMARY checks=${failures.length === 0 ? "ok" : "fail"} failed=${failures.join(",") || "-"}`);
  if (failures.length > 0) exitCode = 1;
  print("485 DONE");
} catch (err) {
  print(`485 ERROR ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  exitCode = 1;
} finally {
  try {
    if (child && child.exitCode === null) child.kill();
  } catch {
    // already gone
  }
  try {
    await arena?.close();
  } catch {
    // already closed
  }
  print(`485 closed elapsed=${((Date.now() - STARTED) / 1000).toFixed(1)}s`);
  process.exitCode = exitCode;
}
