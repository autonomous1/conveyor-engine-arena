/**
 * Task 520 — the static-DAG bot collision/stand spike driver.
 *
 * Two cells: the 8-host-NPC local fixture (the 485 cell; 8 host NPCs, no
 * `npcInstances`, `team npc wander 2`, 120 s) and the operator's 4v4/16-worker
 * host (`--npc --teams a,b`, the corrected 10-minute sequence: `team npc wander
 * 10`; arm a/b; reload a/b; wait ~80 s; `team a hunt 10`; `team b hunt 10`; 600 s).
 * The probe is a thin wrapper over the read-only command-suite shell; the
 * prototype's DAG/exception collision is in `packages/bot-client/proto/nav/`.
 *
 * The preflight prints the AABB classification and the DAG coverage (the
 * current chunk's triangles vs the static AABBs) without connecting. After the
 * run the probe reads the command-suite's file log (the DAGCOLL lines are
 * file-only via the 514 console budget) and writes a trace JSON.
 *
 * Run (8-NPC):
 *   npm run probe -- --tree proto 520-dag-collision.ts --npc --seconds 120 --seats 8 --seed 20260917
 * Run (4v4, operator host):
 *   npm run probe -- --tree proto 520-dag-collision.ts --teams a,b --url ws://127.0.0.1:4173 --seconds 600
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { startArenaServer } from "../../../src/server/main.ts";
import { loadSigner, mint } from "../../../src/server/auth/tokens.ts";
import { loadArena } from "../../../src/server/world-loader.ts";
import { createBotWorld } from "../src/world.ts";

const argv = process.argv.slice(2);
const arg = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const flag = (name: string): boolean => argv.includes(`--${name}`);
const SECONDS = Number(arg("seconds") ?? (flag("teams") ? 600 : 120));
const SEATS = Number(arg("seats") ?? 8);
/** The 4v4/16-worker shell opens 8 NPC + 8 soldier seats. */
const EXPECTED_SEATS = arg("teams") !== undefined ? 16 : SEATS;
const PORT = Number(arg("port") ?? 0);
const TEAMS = arg("teams");
const URL_ARG = arg("url") ?? "ws://127.0.0.1:4173";
const LABEL = arg("label") ?? `520-${TEAMS !== undefined ? "4v4" : "8npc"}`;
const TRACE = arg("trace") ?? "plan/dsh-tasks/logs/520-trace.json";
const PREFLIGHT_ONLY = flag("preflight");
const STARTED = Date.now();
const STAMP = new Date(STARTED).toISOString().replace(/[:.]/g, "-").slice(0, 19);

const print = (line: string): void => { process.stdout.write(`${line}\n`); };
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
if (process.env.BOT_CLIENT_TREE !== "proto") {
  print("520 ABORT: run with --tree proto");
  process.exit(2);
}
print(`probe tree=${process.env.BOT_CLIENT_TREE}`);

// --- the offline classification/DAG-coverage preflight (no host, no connect) ---
const arena = loadArena();
const view = arena.view;
const preflightWorld = createBotWorld(view);
preflightWorld.applyWelcome({
  pickups: view.pickups?.map((p) => p.id) ?? [],
  doors: (view.doors ?? []).map((door) => ({ id: door.id, open: door.open, locked: door.locked === true })),
  elevators: (view.elevators ?? []).map((cab) => ({ id: cab.id, y: 0, doorsOpen: false, stop: 0 })),
  players: [],
  weapon: "",
  ammo: 0,
  keys: [],
  role: "qa",
} as unknown as Parameters<typeof preflightWorld.applyWelcome>[0]);
// The probe's own preflight classification (the same source rule as the proto
// collider; the proto-only module cannot be imported through the tree switch).
const isStaticSource = (source: string | undefined): boolean => {
  if (source === undefined || source.length === 0) return true;
  if (source === "aabb") return false;
  if (source.startsWith("lift:")) return false;
  if (source.endsWith("-box")) return false;
  return true;
};
type PreflightClassification = { staticCount: number; exceptionCount: number; props: number; lifts: number; generic: number; unnamed: number };
const classification = ((): PreflightClassification => {
  let staticCount = 0;
  let props = 0;
  let lifts = 0;
  let generic = 0;
  let unnamed = 0;
  for (const box of preflightWorld.aabbs) {
    const source = (box as { source?: string }).source;
    if (source === undefined || source.length === 0) { staticCount += 1; unnamed += 1; continue; }
    if (source === "aabb") { generic += 1; continue; }
    if (source.startsWith("lift:")) { lifts += 1; continue; }
    if (source.endsWith("-box")) { props += 1; continue; }
    staticCount += 1;
  }
  return { staticCount, exceptionCount: props + lifts + generic, props, lifts, generic, unnamed };
})();
const dag = preflightWorld.spatialDag();
const rawDag = view.spatialDag as { hash?: string; chunks?: Array<{ positions?: number[]; indices?: number[] }> } | undefined;
const dagPositions = new Set<string>();
let dagTris = 0;
for (const chunk of rawDag?.chunks ?? []) {
  const positions = chunk.positions ?? [];
  dagTris += (chunk.indices?.length ?? 0) / 3;
  for (let i = 0; i + 2 < positions.length; i += 3) {
    dagPositions.add(`${Math.round(positions[i]! * 1000) / 1000},${Math.round(positions[i + 1]! * 1000) / 1000},${Math.round(positions[i + 2]! * 1000) / 1000}`);
  }
}
const staticBoxes = view.aabbs.filter((box) => isStaticSource((box as { source?: string }).source));
let coveredFully = 0;
let partial = 0;
let uncovered = 0;
for (const box of staticBoxes) {
  let corners = 0;
  for (const x of [box.minX, box.maxX]) for (const y of [box.minY ?? 0, box.maxY ?? 0]) for (const z of [box.minZ, box.maxZ]) {
    if (dagPositions.has(`${Math.round(x * 1000) / 1000},${Math.round(y * 1000) / 1000},${Math.round(z * 1000) / 1000}`)) corners += 1;
  }
  if (corners === 8) coveredFully += 1;
  else if (corners > 0) partial += 1;
  else uncovered += 1;
}
const localRegions = arena.regions;
print(
  `DAGCOVER static=${classification.staticCount} exception=${classification.exceptionCount} props=${classification.props} ` +
    `lifts=${classification.lifts} generic=${classification.generic} unnamed=${classification.unnamed} ` +
    `staticBoxes=${staticBoxes.length} coveredFully=${coveredFully} partial=${partial} uncovered=${uncovered} ` +
    `chunks=${dag?.chunks.length ?? 0} triangles=${dagTris} dagHash=${rawDag?.hash ?? "-"} ` +
    `regionsRadius=${localRegions?.radius ?? "-"}`,
);
print(
  `DAGCLASS source=static:${classification.staticCount} prop:${classification.props} lift:${classification.lifts} ` +
    `aabb:${classification.generic} unnamed:${classification.unnamed} ` +
    `patterns=buildings/rooms:not-*-box,lift:*,aabb;props/pickups:*-box;doors:shutDoorBoxes(elevator:lift:*)`,
);
if (PREFLIGHT_ONLY) {
  print("520 DONE preflight");
  process.exit(0);
}

type ProbeArena = { url: string; token: string; tokenFile: string; mode: "operator" | "fixture"; close: () => Promise<void> };

/** The 8-NPC local fixture host (the 485 startProbeArena: src server, no build, operator auth when available). */
async function startProbeArena(port: number): Promise<ProbeArena> {
  const dir = mkdtempSync(join(tmpdir(), "ce-520-"));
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

/** The operator's qa token and the NPC token file for the attached 4v4 (never copied into the repo). */
function tokenPaths(): { qa: string; npc: string | undefined } {
  const qaPath = join(homedir(), ".config", "ce-arena", "qa-token.pem");
  const qa = process.env.CE_TOKEN?.trim() || (existsSync(qaPath) ? readFileSync(qaPath, "utf8").trim() : "");
  const npc = process.env.ARENA_NPC_TOKEN_FILE?.trim()
    || [join(homedir(), ".config", "ce-arena", "npc-token.pem"), join(process.cwd(), "plan", "dsh-tasks", "logs", "npc-token.pem")]
      .find((path) => existsSync(path));
  return { qa, npc };
}

/** The operator host's regions must be the 519 bake (plan radius); a stale host is a stop. */
async function hostPreflight(url: string, expectedRadius: number): Promise<boolean> {
  const http = url.replace(/^ws/, "http").replace(/\/$/, "");
  let arenaJson: unknown;
  try {
    const response = await fetch(`${http}/arena.json`);
    if (!response.ok) {
      print(`HOST preflight arena.json status=${response.status}`);
      return false;
    }
    arenaJson = await response.json();
  } catch (err) {
    print(`HOST preflight failed url=${url} ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
  void arenaJson;
  const { qa } = tokenPaths();
  if (qa.length === 0) {
    print("HOST preflight no qa token");
    return false;
  }
  try {
    const response = await fetch(`${http}/regions.json`, { headers: { Authorization: `Bearer ${qa}` } });
    if (!response.ok) {
      print(`HOST preflight regions.json status=${response.status}`);
      return false;
    }
    const regions = await response.json() as { radius?: number; version?: number };
    print(`HOST preflight regions radius=${regions.radius ?? "?"} expected=${expectedRadius} version=${regions.version ?? "?"}`);
    if (regions.radius !== expectedRadius) {
      print(`520 STALE host regions radius=${regions.radius ?? "?"} expected=${expectedRadius}`);
      return false;
    }
    return true;
  } catch (err) {
    print(`HOST preflight regions failed ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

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
  huntsOk: number;
  huntsFail: number;
  armOk: number;
  armFail: number;
  rearmOk: number;
  rearmFail: number;
  doorLocked: number;
  safeStands: number;
  reloadDagPaths: number;
  armDagPaths: number;
  stepAborts: number;
  lastObs: Map<number, { t: number; x: number; z: number; place: string; hp: string; task: string }>;
  firstObs: Map<number, { x: number; z: number }>;
  walls: Map<string, number>;
  directWalls: Map<string, number>;
  wallStarts: number;
  wallDirect: number;
  wallGraze: number;
  wallMaxPen: number;
  dagColl: Map<number, string>;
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
  huntsOk: 0,
  huntsFail: 0,
  armOk: 0,
  armFail: 0,
  rearmOk: 0,
  rearmFail: 0,
  doorLocked: 0,
  safeStands: 0,
  reloadDagPaths: 0,
  armDagPaths: 0,
  stepAborts: 0,
  lastObs: new Map(),
  firstObs: new Map(),
  walls: new Map(),
  directWalls: new Map(),
  wallStarts: 0,
  wallDirect: 0,
  wallGraze: 0,
  wallMaxPen: 0,
  dagColl: new Map(),
};

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

/** Parse one command-suite log line (the `t=…s ` prefix already stripped). */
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
  if (line.includes("no plan: door-locked")) stats.doorLocked += 1;
  if (line.includes("PLANSTART ")) stats.planStart += 1;
  if (line.includes("PLANRESULT ")) stats.planResult += 1;
  const result = /^SHELL result seat=\d+ name=(\S+) ok=([01])/.exec(line);
  if (result) {
    const name = result[1];
    const ok = result[2] === "1";
    if (name === "hunt") { if (ok) stats.huntsOk += 1; else stats.huntsFail += 1; }
    if (name === "arm") { if (ok) stats.armOk += 1; else stats.armFail += 1; }
    if (name === "rearm") { if (ok) stats.rearmOk += 1; else stats.rearmFail += 1; }
  }
  if (line.includes("WALL start")) {
    stats.wallStarts += 1;
    if (line.includes("direct=1")) stats.wallDirect += 1;
    if (line.includes("graze=1")) stats.wallGraze += 1;
    const pen = / pen=([\d.]+)/.exec(line);
    if (pen) stats.wallMaxPen = Math.max(stats.wallMaxPen, Number(pen[1]));
  }
  if (line.includes("pickup: safe stand")) stats.safeStands += 1;
  if (line.includes("DAGPATH ") && line.includes("reload")) stats.reloadDagPaths += 1;
  if (line.includes("DAGPATH ") && line.includes("arm")) stats.armDagPaths += 1;
  if (line.includes("STEP abort")) stats.stepAborts += 1;
  const dag = /shell\[(\d+)\]\s+DAGCOLL (.*)$/.exec(line);
  if (dag) stats.dagColl.set(Number(dag[1]), dag[2]!);
  const obs = /^OBS t=([\d.]+)s seat=(\d+) at=(-?[\d.]+),(-?[\d.]+) place=(\S+) hp=(\S*) task=(\S+)/.exec(line);
  if (obs) {
    const seatId = Number(obs[2]);
    const point = { x: Number(obs[3]), z: Number(obs[4]) };
    stats.lastObs.set(seatId, { t: Number(obs[1]), x: point.x, z: point.z, place: obs[5]!, hp: obs[6]!, task: obs[7]! });
    if (!stats.firstObs.has(seatId)) stats.firstObs.set(seatId, point);
  }
}

/** The newest command-suite log for this run's label (the command-suite appends the stamp). */
function newestSuiteLog(label: string): string | undefined {
  const dir = "plan/dsh-tasks/logs";
  if (!existsSync(dir)) return undefined;
  const rows = readdirSync(dir)
    .filter((name) => name.startsWith(`${label}-`) && name.endsWith(".log"))
    .map((name) => ({ name, at: statSync(join(dir, name)).mtimeMs }))
    .sort((a, b) => b.at - a.at);
  return rows.length > 0 ? join(dir, rows[0]!.name) : undefined;
}

let arenaHost: ProbeArena | undefined;
let child: ReturnType<typeof spawn> | undefined;
let exitCode = 0;
let logFile: string | undefined;

try {
  const isTeams = TEAMS !== undefined;
  let url: string;
  let qaToken = "";
  let npcTokenFile = "";
  if (isTeams) {
    const expected = localRegions?.radius ?? -1;
    if (!(await hostPreflight(URL_ARG, expected))) {
      print("520 NO-RUN the operator host is down or its regions are not the 519 bake; no host started, no run");
      exitCode = 2;
      throw new Error("host preflight failed");
    }
    const tokens = tokenPaths();
    if (tokens.qa.length === 0 || tokens.npc === undefined) {
      print("520 NO-RUN the qa/npc token files are missing");
      exitCode = 2;
      throw new Error("token files missing");
    }
    url = URL_ARG;
    qaToken = tokens.qa;
    npcTokenFile = tokens.npc;
    print(`HOST attach url=${url} owner=operator (the probe does not spawn or kill it)`);
  } else {
    arenaHost = await startProbeArena(PORT);
    url = arenaHost.url;
    qaToken = arenaHost.token;
    npcTokenFile = arenaHost.tokenFile;
    const port = new URL(url).port;
    print(`HOST url=${url} auth=${arenaHost.mode} npcInstances=0 port=${port}`);
    url = `ws://127.0.0.1:${port}`;
  }
  const args = [
    "--import", "./scripts/probe-register.mjs",
    "packages/bot-client/probe/command-suite.ts",
    "--shell",
    "--attach", url,
    "--npc",
    ...(isTeams ? ["--teams", TEAMS!] : ["--seats", String(SEATS)]),
    "--label", LABEL,
  ];
  print(`COMMAND-SUITE args=${args.slice(2).join(" ")}`);
  print(`RUN t0=${new Date(STARTED).toISOString()} mode=${isTeams ? "4v4" : "8npc"} seconds=${SECONDS} seats=${EXPECTED_SEATS} label=${LABEL} seed=${arg("seed") ?? "-"}`);
  child = spawn(process.execPath, args, {
    cwd: process.cwd(),
    env: { ...process.env, BOT_CLIENT_TREE: "proto", CE_TOKEN: qaToken, ARENA_NPC_TOKEN_FILE: npcTokenFile },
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
    if (!sent && line.replace(/^t=[\d.]+s /, "").startsWith("SHELL seats=[")) {
      sent = true;
      stats.shellReady = true;
      if (isTeams) {
        send("team npc wander 10\n");
      } else {
        send("team npc wander 2\n");
      }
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
    print("520 ABORT: the command-suite shell did not reach SHELL seats=");
    exitCode = 1;
  } else if (isTeams) {
    // The corrected 10-minute sequence (517 timing): wander; arm a/b; wait 20 s;
    // reload a/b; wait 80 s; hunt a/b; the 600 s hunt; status; q.
    await sleep(1_000);
    send("team a arm\n");
    await sleep(1_000);
    send("team b arm\n");
    await sleep(20_000);
    send("team a reload\n");
    await sleep(1_000);
    send("team b reload\n");
    await sleep(80_000);
    send("team a hunt 10\n");
    await sleep(1_000);
    send("team b hunt 10\n");
    await sleep(Math.max(1, SECONDS) * 1_000);
    if (child.exitCode === null) send("status\n");
    await sleep(2_000);
    if (child.exitCode === null) send("q\n");
  } else {
    await sleep(Math.max(1, SECONDS) * 1_000);
    if (child.exitCode === null) send("status\n");
    await sleep(2_000);
    if (child.exitCode === null) send("q\n");
  }
  const code = await done;
  if (buffer.trim().length > 0) onLine(buffer.trim());
  // The file log has every row (console + file-only DAGCOLL/arm/reload details).
  await sleep(500);
  logFile = newestSuiteLog(LABEL);
  if (logFile !== undefined && existsSync(logFile)) {
    for (const line of readFileSync(logFile, "utf8").split("\n")) {
      const body = line.replace(/^t=[\d.]+s /, "");
      if (body.length > 0) capture(body);
    }
    print(`SUITELOG file=${logFile}`);
  } else {
    print("SUITELOG missing; falling back to the child stdout for the metrics");
    for (const line of (buffer ?? "").split("\n")) {
      const body = line.replace(/^t=[\d.]+s /, "");
      if (body.length > 0) capture(body);
    }
  }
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
  // The DAGCOLL per-worker lines (the last one per shell seat) and the sum.
  const dagCollLines: string[] = [];
  let sum = { calls: 0, staticHits: 0, exception: 0, staticAabbReads: 0, exceptionAabbReads: 0, ms: 0 };
  for (const [seat, text] of [...stats.dagColl.entries()].sort((a, b) => a[0] - b[0])) {
    dagCollLines.push(`DAGCOLL shell=${seat} ${text}`);
    const num = (key: string): number => {
      const m = new RegExp(`(?:^| )${key}=(-?[\\d.]+)`).exec(text);
      return m ? Number(m[1]) : 0;
    };
    sum = {
      calls: sum.calls + num("calls"),
      staticHits: sum.staticHits + num("staticHits"),
      exception: sum.exception + num("exception"),
      staticAabbReads: sum.staticAabbReads + num("staticAabbReads"),
      exceptionAabbReads: sum.exceptionAabbReads + num("exceptionAabbReads"),
      ms: sum.ms + num("ms"),
    };
  }
  for (const line of dagCollLines) print(line);
  print(`DAGCOLL-TOTAL seats=${stats.dagColl.size} calls=${sum.calls} staticHits=${sum.staticHits} exception=${sum.exception} staticAabbReads=${sum.staticAabbReads} exceptionAabbReads=${sum.exceptionAabbReads} ms=${sum.ms.toFixed(1)}`);
  print(
    `SUMMARY childExit=${code} seats=${stats.seats.size}/${EXPECTED_SEATS} members=${stats.members.size}/${EXPECTED_SEATS} ` +
      `npcMembers=${stats.npcMembers.size}/${SEATS} teamNpc=${stats.teamNpc.join(",") || "-"} ` +
      `wanderStarts=${stats.wanderStarts} wanderEnds=${stats.wanderEnds} alive=${alive}/${SEATS} outside=${outside}/${SEATS} ` +
      `minDisp=${minDisp.toFixed(1)}m COLLIDE=${stats.collides} CONTACT=${stats.contacts} FOLLOWER=${stats.followers} ` +
      `direct=${stats.directs} graze=${stats.grazes} stuck=${stats.stuck} WANDER=${stats.wanderLines} NPCGOAL=${stats.npcGoals} ` +
      `noTarget=${stats.noTarget} noPlan=${stats.noPlan} PLANSTART=${stats.planStart} PLANRESULT=${stats.planResult} ` +
      `huntsOk=${stats.huntsOk} huntsFail=${stats.huntsFail} armOk=${stats.armOk} armFail=${stats.armFail} ` +
      `rearmOk=${stats.rearmOk} rearmFail=${stats.rearmFail} doorLocked=${stats.doorLocked} ` +
      `safeStands=${stats.safeStands} reloadDagPaths=${stats.reloadDagPaths} armDagPaths=${stats.armDagPaths} ` +
      `stepAborts=${stats.stepAborts} walls=${topWalls} directWalls=${topDirect} ` +
      `WALLS=${stats.wallStarts} wallDirect=${stats.wallDirect} wallGraze=${stats.wallGraze} wallMaxPen=${stats.wallMaxPen.toFixed(3)}`,
  );
  const failures: string[] = [];
  if (stats.seats.size !== EXPECTED_SEATS) failures.push("seats");
  if (stats.members.size !== EXPECTED_SEATS) failures.push("members");
  if (stats.npcMembers.size !== SEATS) failures.push("npc-members");
  if (stats.teamNpc.length !== SEATS) failures.push("team-npc");
  if (stats.wanderStarts !== SEATS) failures.push("wander-start");
  if (alive !== SEATS) failures.push("alive");
  print(`SUMMARY checks=${failures.length === 0 ? "ok" : "fail"} failed=${failures.join(",") || "-"}`);
  if (failures.length > 0) exitCode = 1;
  const trace = {
    task: 520,
    mode: isTeams ? "4v4" : "8npc",
    base: "d95d28c",
    bake: "b130ead (regions radius 0.46, outside-only)",
    tree: "proto",
    startedAt: new Date(STARTED).toISOString(),
    seconds: SECONDS,
    seats: EXPECTED_SEATS,
    npcSeats: SEATS,
    label: LABEL,
    log: logFile ?? null,
    preflight: {
      staticCount: classification.staticCount,
      exceptionCount: classification.exceptionCount,
      props: classification.props,
      lifts: classification.lifts,
      generic: classification.generic,
      unnamed: classification.unnamed,
      staticBoxes: staticBoxes.length,
      coveredFully,
      partial,
      uncovered,
      dagChunks: dag?.chunks.length ?? 0,
      dagTriangles: dagTris,
      dagHash: rawDag?.hash ?? null,
      regionsRadius: localRegions?.radius ?? null,
    },
    dagColl: { perSeat: dagCollLines, total: sum },
    summary: {
      childExit: code,
      seats: stats.seats.size,
      members: stats.members.size,
      npcMembers: stats.npcMembers.size,
      teamNpc: stats.teamNpc,
      wanderStarts: stats.wanderStarts,
      wanderEnds: stats.wanderEnds,
      alive,
      outside,
      minDispM: minDisp,
      collide: stats.collides,
      contact: stats.contacts,
      follower: stats.followers,
      direct: stats.directs,
      graze: stats.grazes,
      stuck: stats.stuck,
      wander: stats.wanderLines,
      npcGoal: stats.npcGoals,
      noTarget: stats.noTarget,
      noPlan: stats.noPlan,
      planStart: stats.planStart,
      planResult: stats.planResult,
      huntsOk: stats.huntsOk,
      huntsFail: stats.huntsFail,
      armOk: stats.armOk,
      armFail: stats.armFail,
      rearmOk: stats.rearmOk,
      rearmFail: stats.rearmFail,
      doorLocked: stats.doorLocked,
      safeStands: stats.safeStands,
      reloadDagPaths: stats.reloadDagPaths,
      armDagPaths: stats.armDagPaths,
      stepAborts: stats.stepAborts,
      wallStarts: stats.wallStarts,
      wallDirect: stats.wallDirect,
      wallGraze: stats.wallGraze,
      wallMaxPen: stats.wallMaxPen,
      walls: [...stats.walls.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8),
      directWalls: [...stats.directWalls.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8),
    },
  };
  writeFileSync(TRACE, `${JSON.stringify(trace, null, 2)}\n`);
  const perRunTrace = `plan/dsh-tasks/logs/520-trace-${isTeams ? "4v4" : "8npc"}-${STAMP}.json`;
  writeFileSync(perRunTrace, `${JSON.stringify(trace, null, 2)}\n`);
  print(`TRACE file=${TRACE} perRun=${perRunTrace}`);
  print("520 DONE");
} catch (err) {
  print(`520 ERROR ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  if (exitCode === 0) exitCode = 1;
} finally {
  try {
    if (child && child.exitCode === null) child.kill();
  } catch {
    // already gone
  }
  try {
    await arenaHost?.close();
  } catch {
    // already closed
  }
  print(`520 closed elapsed=${((Date.now() - STARTED) / 1000).toFixed(1)}s`);
  process.exitCode = exitCode;
}
