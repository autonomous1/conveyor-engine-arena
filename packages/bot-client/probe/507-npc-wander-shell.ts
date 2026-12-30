/**
 * Task 507 — the combined command-suite shell POC driver: the 8 host wander
 * NPCs (team `npc`) + the 8 4v4 soldiers (teams a/b) in one 16-seat shell.
 *
 * Starts a local host with `npcInstances:false` (no 495 launcher), then spawns
 * the proto `command-suite.ts --shell --attach … --npc --teams a,b --seats 8`.
 * The shell seats the 8 NPCs 1–8 (command hosts, `npc:…` names, team `npc`,
 * 505 `npc-default` brain, bot token) and the 8 soldiers 9–16 (486 team files,
 * team/soldier brains, QA token). The driver pipes `team npc wander 1`, the
 * two soldier-wander guards, and the 486 `team a arm` / `team a hunt 1`
 * soldier control, then `status`/`q`.
 *
 * The fixture mints both a bot token (the 8 NPCs) and a QA token (the 8
 * soldiers); with the operator's verify key + bot token + QA token present it
 * uses those instead so the operator's web token authenticates.
 *
 * Run: npm run probe -- --tree proto 507-npc-wander-shell.ts --seconds 60 --seats 8 --seed 20260917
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
const SECONDS = Number(arg("seconds") ?? 60);
const SEATS = Number(arg("seats") ?? 8);
const SEED = Number(arg("seed") ?? 20260917);
const PORT = Number(arg("port") ?? 0);

const print = (line: string): void => { process.stdout.write(`${line}\n`); };
const startedAt = Date.now();
if (process.env.BOT_CLIENT_TREE !== "proto") {
  print("507 ABORT: run with --tree proto");
  process.exit(2);
}
print(`probe tree=${process.env.BOT_CLIENT_TREE}`);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type ProbeArena = {
  url: string;
  token: string;
  qaToken: string;
  tokenFile: string;
  mode: "operator" | "fixture";
  close: () => Promise<void>;
};

async function startProbeArena(port: number): Promise<ProbeArena> {
  const dir = mkdtempSync(join(tmpdir(), "ce-507-"));
  const verifyKey = process.env.ARENA_VERIFY_KEY_FILE?.trim()
    || (existsSync(join(homedir(), ".config", "ce-arena", "ed25519.pub.pem")) ? join(homedir(), ".config", "ce-arena", "ed25519.pub.pem") : undefined);
  const homeBot = join(homedir(), ".config", "ce-arena", "npc-token.pem");
  const repoBot = join(process.cwd(), "plan", "dsh-tasks", "logs", "npc-token.pem");
  const npcTokenFile = process.env.ARENA_NPC_TOKEN_FILE?.trim()
    || (existsSync(homeBot) ? homeBot : undefined)
    || (existsSync(repoBot) ? repoBot : undefined);
  const qaFile = join(homedir(), ".config", "ce-arena", "qa-token.pem");
  const qaToken = (process.env.CE_TOKEN ?? "").trim()
    || (existsSync(qaFile) ? readFileSync(qaFile, "utf8").trim() : "");
  const operator = verifyKey !== undefined && npcTokenFile !== undefined && qaToken.length > 0;
  let botToken: string;
  let finalQa: string;
  let botTokenFile: string;
  process.env.ARENA_AUTH = "required";
  process.env.ARENA_REVOKED_FILE = join(dir, "revoked.json");
  if (operator) {
    process.env.ARENA_VERIFY_KEY_FILE = verifyKey;
    botTokenFile = npcTokenFile;
    botToken = readFileSync(npcTokenFile, "utf8").trim();
    finalQa = qaToken;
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
    const qa = await mint(signer, { sub: "qa-live", role: "qa", scope: ["scene-graph", "chat"], ttlS: 3_600 });
    botTokenFile = join(dir, "npc-token.txt");
    writeFileSync(botTokenFile, bot.token, { mode: 0o600 });
    botToken = bot.token;
    finalQa = qa.token;
    process.env.ARENA_VERIFY_KEY_FILE = pubFile;
  }
  const host = await startArenaServer(port, true, { npcInstances: false });
  return {
    url: host.url,
    token: botToken,
    qaToken: finalQa,
    tokenFile: botTokenFile,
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
  teamA: number[];
  teamB: number[];
  wanderStarts: number;
  wanderEnds: number;
  wanderAborts: number;
  npcGoals: number;
  rejectedNpc: number;
  targetsBySeat: Map<number, Set<string>>;
  obs: Map<number, { first?: { x: number; z: number }; last?: { x: number; z: number }; max: number }>;
  huntStarts: number;
  huntEnds: number;
  notArmed: number;
  busy: number;
  shellExits: string[];
};
const stats: Stats = {
  shellReady: false,
  seats: new Set(),
  members: new Set(),
  npcMembers: new Set(),
  teamNpc: [],
  teamA: [],
  teamB: [],
  wanderStarts: 0,
  wanderEnds: 0,
  wanderAborts: 0,
  npcGoals: 0,
  rejectedNpc: 0,
  targetsBySeat: new Map(),
  obs: new Map(),
  huntStarts: 0,
  huntEnds: 0,
  notArmed: 0,
  busy: 0,
  shellExits: [],
};

function parseSeats(spec: string): number[] {
  return spec.split(",").filter((v) => v.length > 0).map(Number);
}

function capture(line: string): void {
  const seat = /^SHELL seat (\d+) self=/.exec(line);
  if (seat) stats.seats.add(Number(seat[1]));
  const member = /^SHELL member seat=(\d+) /.exec(line);
  if (member) {
    const s = Number(member[1]);
    stats.members.add(s);
    if (line.includes("brain=brains/npc-default.json")) stats.npcMembers.add(s);
  }
  const teamNpc = /^SHELL team=npc seats=\[([^\]]*)\] count=(\d+)/.exec(line);
  if (teamNpc) stats.teamNpc = parseSeats(teamNpc[1]!);
  const teamA = /^SHELL team=a seats=\[([^\]]*)\] count=(\d+)/.exec(line);
  if (teamA) stats.teamA = parseSeats(teamA[1]!);
  const teamB = /^SHELL team=b seats=\[([^\]]*)\] count=(\d+)/.exec(line);
  if (teamB) stats.teamB = parseSeats(teamB[1]!);
  if (line.includes("wander start")) stats.wanderStarts += 1;
  if (line.includes("wander end")) stats.wanderEnds += 1;
  if (line.includes("wander abort")) stats.wanderAborts += 1;
  if (line.includes("NPCGOAL ")) stats.npcGoals += 1;
  if (line.includes("not-npc")) stats.rejectedNpc += 1;
  if (line.includes("HUNT start")) stats.huntStarts += 1;
  if (line.includes("HUNT end")) stats.huntEnds += 1;
  if (line.includes("not-armed")) stats.notArmed += 1;
  if (/\bbusy\b/.test(line)) stats.busy += 1;
  const target = /WANDER seat=(\d+) target=(-?[\d.]+),(-?[\d.]+)/.exec(line);
  if (target) {
    const s = Number(target[1]);
    const set = stats.targetsBySeat.get(s) ?? new Set<string>();
    set.add(`${target[2]},${target[3]}`);
    stats.targetsBySeat.set(s, set);
  }
  const obs = /^OBS t=([\d.]+)s seat=(\d+) at=(-?[\d.]+),(-?[\d.]+) place=(\S+) hp=(\S*) task=(\S+)/.exec(line);
  if (obs) {
    const s = Number(obs[2]);
    const row = stats.obs.get(s) ?? { max: 0 };
    const point = { x: Number(obs[3]), z: Number(obs[4]) };
    if (!row.first) row.first = point;
    row.last = point;
    const origin = row.first;
    row.max = Math.max(row.max, Math.hypot(point.x - origin.x, point.z - origin.z));
    stats.obs.set(s, row);
  }
  const exit = /^SHELL exit reason=(\S+) code=(\S+)/.exec(line);
  if (exit) stats.shellExits.push(`reason=${exit[1]} code=${exit[2]}`);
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
    "--teams", "a,b",
    "--seats", String(SEATS),
    "--label", "507-team-shell-cmd",
  ];
  print(`COMMAND-SUITE args=${args.slice(2).join(" ")}`);
  print(`RUN t0=${new Date().toISOString()} seconds=${SECONDS} seats=${SEATS} seed=${SEED}`);
  child = spawn(process.execPath, args, {
    cwd: process.cwd(),
    env: {
      ...process.env,
      BOT_CLIENT_TREE: "proto",
      CE_TOKEN: arena.qaToken,
      ARENA_NPC_TOKEN_FILE: arena.tokenFile,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "";
  let sent = false;
  let armSent = false;
  let huntSent = false;
  const send = (text: string): void => {
    print(`SEND ${text.replace(/\n/g, " | ")}`);
    child?.stdin?.write(text);
  };
  const onLine = (line: string): void => {
    print(line);
    // command-suite `record` rows carry the `t=<s>s ` prefix; the format lines
    // and the SHELL markers are the suffix.
    const body = line.replace(/^t=[\d.]+s /, "");
    capture(body);
    if (!sent && body.startsWith("SHELL seats=[")) {
      sent = true;
      stats.shellReady = true;
      // The NPCs are team npc; the soldiers are teams a/b (the 486 control).
      send("team npc wander 1\nteam a wander 1\nteam b wander 1\n");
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
  // Wait for the shell seats, then let the 1-minute wander commands run.
  for (let i = 0; i < 120 && !stats.shellReady; i += 1) await sleep(250);
  if (!stats.shellReady) {
    print("507 ABORT: the command-suite shell did not reach SHELL seats=");
    exitCode = 1;
  } else {
    await sleep(2_000);
    if (child.exitCode === null && !armSent) {
      armSent = true;
      send("team a arm\n");
    }
    await sleep(8_000);
    if (child.exitCode === null && !huntSent) {
      huntSent = true;
      send("team a hunt 1\n");
    }
    await sleep(Math.max(1, SECONDS) * 1_000);
    if (child.exitCode === null) send("status\n");
    await sleep(2_000);
    if (child.exitCode === null) send("q\n");
  }
  const code = await done;
  if (buffer.trim().length > 0) onLine(buffer.trim());
  const npcSeats = [...stats.npcMembers].sort((a, b) => a - b);
  const minMaxDisp = Math.min(...npcSeats.map((s) => stats.obs.get(s)?.max ?? 0));
  const minTargets = Math.min(...npcSeats.map((s) => stats.targetsBySeat.get(s)?.size ?? 0));
  print(`SUMMARY childExit=${code} seats=${stats.seats.size}/16 members=${stats.members.size}/16 npcMembers=${stats.npcMembers.size}/${SEATS} teamNpc=${stats.teamNpc.join(",") || "-"} teamA=${stats.teamA.join(",") || "-"} teamB=${stats.teamB.join(",") || "-"} wanderStarts=${stats.wanderStarts} wanderEnds=${stats.wanderEnds} wanderAborts=${stats.wanderAborts} npcGoals=${stats.npcGoals} rejectedNotNpc=${stats.rejectedNpc} targets=${[...stats.targetsBySeat.values()].reduce((n, set) => n + set.size, 0)} minTargets=${minTargets} minObsDisp=${Number.isFinite(minMaxDisp) ? minMaxDisp.toFixed(1) : "0"}m huntStarts=${stats.huntStarts} huntEnds=${stats.huntEnds} notArmed=${stats.notArmed} busy=${stats.busy}`);
  const failures: string[] = [];
  if (stats.seats.size !== 16) failures.push("seats");
  if (stats.members.size !== 16) failures.push("members");
  if (stats.npcMembers.size !== SEATS) failures.push("npc-members");
  if (stats.teamNpc.length !== SEATS) failures.push("team-npc");
  if (stats.teamA.length !== 4 || stats.teamB.length !== 4) failures.push("team-split");
  if (stats.wanderStarts !== SEATS) failures.push("wander-start");
  if (stats.npcGoals === 0) failures.push("npc-goal");
  if (minTargets < 4) failures.push("targets");
  if (!(minMaxDisp > 1)) failures.push("moved");
  if (stats.rejectedNpc !== 8) failures.push("soldier-wander-guard");
  print(`SUMMARY checks=${failures.length === 0 ? "ok" : "fail"} failed=${failures.join(",") || "-"}`);
  if (failures.length > 0) exitCode = 1;
  print("507 DONE");
} catch (err) {
  print(`507 ERROR ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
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
  print(`507 closed elapsed=${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
  process.exitCode = exitCode;
}
