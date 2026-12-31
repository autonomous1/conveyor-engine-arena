// Task 158: the per-command, fresh-host suite.
//
// Question: does each of the eleven commands reach its designed result in a
// freshly started live arena, with no hard stall, no plan failure, no building
// penetration and no unexpected issue, reproducibly across three unattended
// passes?
//
// One process: build once, then for each trial spawn its OWN host (the
// operator's own recipe plus a PORT override, detached so this process owns the
// whole group), connect one bot, run the trip, close, kill the group, wait for
// the port, next trial. The trial table is data (`command-suite.trials.json`);
// this file hardcodes no command behaviour beyond the table's fields.
//
// Run:
//   ARENA_AUTH=required ARENA_VERIFY_KEY_FILE="$HOME/.config/ce-arena/ed25519.pub.pem" \
//   CE_TOKEN="$(cat ~/.config/ce-arena/qa-token.pem)" \
//     node --import ./scripts/ts-ext-register.mjs packages/bot-client/probe/command-suite.ts \
//     --port 4175 --passes 3 --negatives --label 158-suite --name s158
//
// Ad-hoc point (task 168): `--goto-at x,y,z` dispatches 167's `gotoAt` for one
// coordinate; `y` is parsed and ignored (the pawn's own floor supplies it), the
// trial table is untouched, and the artifacts are named `168-goto-at-…`.
//
// Iteration: `--only arm-1 --passes 1 --no-build`.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { connectBot, type BotSession } from "../src/connection.ts";
import { openNodeSocket } from "../src/node-socket.ts";
import { loadTeam, memberAt, type TeamFile, type TeamMember } from "../src/team-json.ts";
import { loadSurface, retiredSurface, SURFACE_USAGE, type CommandHost, type CommandResult, type SurfaceModule } from "./surface.ts";
import { resolveBrainChoice, resolveBrainFile } from "../src/brain-json.ts";
import { capsuleOverlapsAabb } from "../../../src/shared/pickups.ts";

// 393: the follower publishes its last internal candidate frame under this
// cross-fork symbol (the probe side must run the proto follower to see it).
const FOLLOWER_TRACE_KEY = Symbol.for("ce.bot.followerTrace");
type FollowerTraceStore = Map<number, string>;
function followerTraceForId(id: number | undefined): string | undefined {
  if (id === undefined) return undefined;
  const holder = globalThis as unknown as Record<symbol, FollowerTraceStore | undefined>;
  return holder[FOLLOWER_TRACE_KEY]?.get(id);
}

// --- argv -----------------------------------------------------------------
const args = new Map<string, string>();
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i]!;
  if (!a.startsWith("--")) continue;
  const next = argv[i + 1];
  if (next === undefined || next.startsWith("--")) args.set(a.slice(2), "1");
  else {
    args.set(a.slice(2), next);
    i += 1;
  }
}
/** 512: one shell seat as a child process (`--seat-worker <index>`), the 506 probe's 8-child shape. */
const SEAT_WORKER = args.has("seat-worker");
const SEAT_WORKER_INDEX = Number(args.get("seat-worker") ?? 0);
/** The parent shell owns every worker; a crash or abort must not leave them seated. */
const activeWorkers = new Set<ChildProcess>();
/** 512: in a seat worker, `record` is an IPC row to the parent, not a console/log write. */
let workerIpc: ((msg: unknown) => void) | undefined;
/** `--goto-at x,y,z`: one ad-hoc coordinate; y is parsed and ignored. */
const GOTO_AT = args.get("goto-at") ?? "";
/** The artifact base names the point by x,z: y is not part of the coordinate. */
const GOTO_AT_BASE = ((): string => {
  const parts = GOTO_AT.split(",");
  const xz = parts.length === 3 ? `${parts[0]}_${parts[2]}` : GOTO_AT;
  return xz.replace(/[^0-9a-z.-]/gi, "_");
})();
const MODE: "list" | "test" | "goto" | "shell" | "suite" | "none" =
  args.has("list") ? "list" : args.has("test") ? "test" : GOTO_AT.length > 0 ? "goto" : args.has("shell") || args.has("teams") ? "shell" : args.has("suite") ? "suite" : "none";
const TEST_ID = args.get("test") ?? "";
/**
 * `--attach ws://…`: use the operator's running host; never spawn or kill one.
 * `--port` also adopts an already-answering listener (see `main`): the operator
 * started it, so the suite uses it and never builds, spawns, or kills it.
 */
let ATTACH = args.get("attach") ?? "";
const PORT = Number(args.get("port") ?? 4175);
/** 507: the 8 host NPC seats as command hosts (the 505 wander; the 486 team player default stays). */
const NPC_MODE = args.has("npc");
/** 507: the default team for the 8 host wander NPCs (the operator's `team npc`). */
const NPC_TEAM = args.get("npc-team") ?? "npc";
/** `--seats n`: shell seats to open on one host (1..16; the npc mode defaults to the 8 host NPCs). */
const SEATS = Number(args.get("seats") ?? (NPC_MODE ? 8 : 1));
/** `--team <file>`: the team JSON whose seat members supply each shell seat's model/brain. */
const TEAM_PATH = args.get("team") ?? "";
/** `--teams a,b`: a two-team match: the seats' members/models/brains from the files, then the match. */
const TEAMS_ARG = args.get("teams") ?? "";
/** `--los-matrix`: sample every seat/pair against the server truth during the match. */
const LOS_MATRIX = args.has("los-matrix");
const MATCH_TEAMS: TeamFile[] = [];
if (TEAMS_ARG.length > 0) {
  try {
    for (const path of TEAMS_ARG.split(",")) {
      if (path.length === 0) continue;
      // 507: `--teams a,b` is the shorthand for the two 486 team files; a path
      // still wins (the 486 default history).
      const resolved = existsSync(path)
        ? path
        : existsSync(`packages/bot-client/teams/team-${path}.json`)
          ? `packages/bot-client/teams/team-${path}.json`
          : path;
      MATCH_TEAMS.push(loadTeam(resolved));
    }
  } catch (err) {
    record(`MATCH teams=${TEAMS_ARG} why=${err instanceof Error ? err.message : String(err)}`);
  }
}
/** Load the team once for the shell (the file is data; the loader validates it). */
function teamForShell(): TeamFile | undefined {
  if (TEAM_PATH.length === 0) return undefined;
  try {
    return loadTeam(TEAM_PATH);
  } catch (err) {
    record(`SHELL team=${TEAM_PATH} why=${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}
/** 514: the command-suite's NPC seats need only the team-file seat/name; the
 * 495/504 npcLaunchSpecs launcher and the server world load are not needed
 * here (and imported the host/engine into every worker, the 514 startup hot
 * path). The production launcher is unchanged. */
type NpcSeatSpec = { seat: number; name: string; teamId: string };
function npcSeatSpecs(seats: number): NpcSeatSpec[] {
  const dir = "packages/bot-client/teams";
  const teams: Array<{ id: string; path: string; members: Array<{ seat: number; name?: string }> }> = [];
  let files: string[] = [];
  try {
    files = readdirSync(dir).filter((name) => /^team-.*\.json$/.test(name)).sort();
  } catch {
    return [];
  }
  for (const name of files) {
    const path = join(dir, name);
    try {
      const raw = JSON.parse(readFileSync(path, "utf8")) as { id?: unknown; members?: unknown };
      if (typeof raw.id !== "string" || !Array.isArray(raw.members)) continue;
      const members = raw.members.flatMap((row) => {
        if (!row || typeof row !== "object" || Array.isArray(row)) return [];
        const rec = row as { seat?: unknown; name?: unknown };
        if (typeof rec.seat !== "number" || !Number.isInteger(rec.seat)) return [];
        return [{ seat: rec.seat, ...(typeof rec.name === "string" ? { name: rec.name } : {}) }];
      });
      teams.push({ id: raw.id, path, members });
    } catch {
      // no NPC roster from a malformed team file
    }
  }
  const out: NpcSeatSpec[] = [];
  for (let seat = 1; seat <= seats; seat += 1) {
    const candidates = teams.filter((team) => team.members.some((member) => member.seat === seat));
    const team = candidates.sort((a, b) => b.members.length - a.members.length || a.path.localeCompare(b.path))[0];
    const member = team?.members.find((row) => row.seat === seat);
    if (!team || !member) continue;
    out.push({ seat, name: member.name && member.name.length > 0 ? member.name : `npc-${seat}`, teamId: team.id });
  }
  return out;
}
const PASSES = Number(args.get("passes") ?? 3);
/** Wall-clock cap for a suite (a full fresh-host run is ~15 min; a stall must not burn hours). */
const MAX_MIN = Number(args.get("max-min") ?? 16);
const NAME = args.get("name") ?? "s158";
// `--shell` NEVER builds: `npm run build:server` compiles the (coder-owned)
// `src/`, and a concurrent coder suite must not race it. `--build 1` is ignored
// in shell mode; `--test`/`--suite` keep their build (they need a fresh dist).
const SHELL_NEVER_BUILDS = MODE === "shell";
let BUILD = SHELL_NEVER_BUILDS
  ? false
  : args.get("build") === "1"
    ? true
    : args.get("build") === "0" || args.has("no-build") || ATTACH.length > 0
      ? false
      : true;
const ROOT = process.cwd();
const TRIALS_FILE = "packages/bot-client/probe/command-suite.trials.json";
const STAMP = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const LOG_DIR = "plan/dsh-tasks/logs";
/** Each mode owns its artifact basename so one test never overwrites another. */
const LABEL = args.get("label");
/**
 * `--surface proto` only: the fork's command module is the one surface (244).
 * The old `probe` copy is retired — it predates the P1 policy and every dispatch
 * threw `brain policy missing`, so it is refused, never silently selected.
 */
const SURFACE_EXPLICIT = args.has("surface");
const SURFACE_NAME = args.get("surface") ?? "proto";
/** The selected command module; `main` assigns it before any trial runs. */
let selectedSurface: SurfaceModule | undefined;
/** The shell's shutdown hook; the process signal handlers route through it. */
let shellShutdown: ((reason: string, code: number) => void) | undefined;
const BASE = LABEL
  ? `${LABEL}-${STAMP}`
  : MODE === "test" ? `158-test-${TEST_ID}-${STAMP}`
  : MODE === "goto" ? `168-goto-at-${GOTO_AT_BASE}-${STAMP}`
  : MODE === "shell" ? `171-shell-${STAMP}`
  : MODE === "list" ? `158-list-${STAMP}` : `158-suite-${STAMP}`;
const LOG = `${LOG_DIR}/${BASE}.log`;
const NDJSON = `${LOG_DIR}/${BASE}.ndjson`;
const TRACE = `${LOG_DIR}/${BASE}.trace.ndjson`;
const SUMMARY = `${LOG_DIR}/${BASE}.summary.md`;
const USAGE =
  `usage: command-suite.ts --list | --test <id> | --goto-at x,y,z | --shell [--seats 1..16] [--npc] [--no-build; never builds] | --suite [--port n] [--no-build] [--surface ${SURFACE_USAGE}]\n` +
  "  one test = one process: one host, one bot, one verdict; --goto-at = one ad-hoc coordinate (y parsed and ignored); --shell = held-open sessions with a bot> prompt and `<seat> <verb>` lines (help/seats/status/abort/q); --suite = 3 passes of the 15 positives + both controls; --surface = the command module (proto, the only surface)";
/** Per-trial host log so one trial never overwrites another's host output. */
const hostLogPath = (tag: string): string => `${LOG_DIR}/${MODE === "goto" ? "168" : "158"}-host-${tag.replace(/[/#]/g, "-")}-${STAMP}.log`;
const SAMPLE_MS = 250;
/** A precondition is a normal dispatch, but the suite cannot spend 180 s on a hang. */
const PRE_TIMEOUT_MS = Number(args.get("pre-timeout") ?? 90_000);
const URL = ATTACH || `ws://127.0.0.1:${PORT}`;
const HTTP = URL.replace(/^ws/, "http");
const TOKEN = (process.env.CE_TOKEN ?? "").trim() ||
  readFileSync(join(homedir(), ".config/ce-arena/qa-token.pem"), "utf8").trim();
const VERIFY_KEY = process.env.ARENA_VERIFY_KEY_FILE ?? "";
/** 507: the bot/NPC token for the 8 host NPC seats (the default team player seats use the QA token). */
const NPC_TOKEN_FILE = (process.env.ARENA_NPC_TOKEN_FILE ?? "").trim()
  || (existsSync(join(homedir(), ".config", "ce-arena", "npc-token.pem")) ? join(homedir(), ".config", "ce-arena", "npc-token.pem") : "")
  || (existsSync(join(process.cwd(), "plan", "dsh-tasks", "logs", "npc-token.pem")) ? join(process.cwd(), "plan", "dsh-tasks", "logs", "npc-token.pem") : "");
const NPC_TOKEN = NPC_TOKEN_FILE.length > 0 ? readFileSync(NPC_TOKEN_FILE, "utf8").trim() : "";

let t0 = Date.now();
const secs = (): number => Math.round((Date.now() - t0) / 100) / 10;
const round2 = (n: number): number => Math.round(n * 100) / 100;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

mkdirSync(LOG_DIR, { recursive: true });
const lines: string[] = [];
/**
 * The shell's prompt hook: `record` is the one console writer, and in `--shell`
 * mode a write can land after the prompt (a command result, a status row, a
 * collision line), leaving the prompt buried. The hook re-prompts once per
 * synchronous burst, so a multi-row status gets one `bot> `, not one per row.
 * Set only while the shell's readline is open; `finish` clears it.
 */
let shellPrint: ((row: string) => void) | undefined;
// 512: the command-suite's 8 command hosts share one event loop. The per-SEND /
// per-record synchronous appendFileSync (and the 512-line buffer) was the
// concurrency series' serial I/O; buffer the file writes and flush on a 512-row
// / 500 ms cadence (the shell's console output stays live).
const logBuf: string[] = [];
function flushLog(): void {
  if (logBuf.length === 0) return;
  const text = logBuf.join("");
  logBuf.length = 0;
  try {
    appendFileSync(LOG, text);
  } catch {
    // the log is best-effort; the run's stdout/console is the evidence
  }
}
setInterval(flushLog, 500).unref?.();
process.on("exit", flushLog);
function record(line: string): void {
  // 512: a seat worker emits rows to the parent, which stamps and prints them.
  if (SEAT_WORKER) {
    if (workerIpc !== undefined) workerIpc({ type: "row", fileOnly: false, line });
    return;
  }
  const row = `t=${secs().toFixed(1)}s ${line}`;
  lines.push(row);
  if (shellPrint !== undefined) shellPrint(row);
  else console.log(row);
  logBuf.push(`${row}\n`);
  if (logBuf.length >= 512) flushLog();
}
/** File-only: the shell's handler chatter (hunt/patrol loops) stays out of the console. */
function recordFile(line: string): void {
  if (SEAT_WORKER) {
    if (workerIpc !== undefined) workerIpc({ type: "row", fileOnly: true, line });
    return;
  }
  const row = `t=${secs().toFixed(1)}s ${line}`;
  lines.push(row);
  logBuf.push(`${row}\n`);
  if (logBuf.length >= 512) flushLog();
}
function writeOut(path: string, body: string): void {
  try {
    writeFileSync(path, body);
  } catch (err) {
    record(`WRITE-FAIL path=${path} ${String(err)}`);
  }
}

// --- trial table ----------------------------------------------------------
type Point = { x: number; z: number };
type Constants = { spawnPad: Point; EAST: Point; KEY: Point; HALL: string; HALL0: string };
type Expect = { ok?: boolean[]; code?: number[]; why?: string[]; whyPrefix?: string[] };
type DesignCheck =
  | { kind: "weaponNot"; value: string }
  | { kind: "keysContains"; value: string }
  | { kind: "place"; place: string }
  | { kind: "dist"; point?: string; at?: Point; max: number }
  | { kind: "dataGte"; field: string; min: number }
  | { kind: "dataContainsAll"; field: string; values: string[] }
  | { kind: "dataHas"; field: string }
  | { kind: "artifactRows"; min: number }
  | { kind: "goneOrHeld"; pickup: string }
  | { kind: "statusTaskNull" };
type TrialDef = {
  id: string;
  title: string;
  name: string;
  args: Record<string, unknown>;
  pre?: Array<{ name: string; args?: Record<string, unknown> }>;
  moving: boolean;
  timeoutMs: number;
  expect: Expect;
  design?: DesignCheck[];
  allowDeath?: boolean;
  requires?: string[];
  negative?: "plan" | "stallOrPen";
  armGate?: boolean;
  progress?: boolean;
  abortAtMs?: number;
  abortWithinMs?: number;
  argsFrom?: "wallBox" | "outsideAmmo";
};
const table = JSON.parse(readFileSync(TRIALS_FILE, "utf8")) as { constants: Constants; trials: TrialDef[] };
const C = table.constants;
const TRIALS = table.trials;
const PASS_TRIALS = TRIALS.filter((t) => !t.negative);
const TRIALS_HASH = createHash("sha256").update(readFileSync(TRIALS_FILE)).digest("hex");

// --- build identity -------------------------------------------------------
type BuildId = { head: string; status: string; dist: string; server: string; bot: string; buildMs?: number; buildOut?: string };
function sh(cmd: string, argv2: string[]): string {
  const r = spawnSync(cmd, argv2, { cwd: ROOT, encoding: "utf8" });
  return (r.stdout ?? "").trim();
}
function sha256File(path: string): string {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return "missing";
  }
}
function buildIdentity(): BuildId {
  const id: BuildId = {
    head: sh("git", ["rev-parse", "HEAD"]),
    status: sh("git", ["status", "--porcelain"]),
    dist: "missing",
    server: sha256File("dist/server/main.js"),
    bot: sha256File("packages/bot-client/dist/ce-bot.mjs"),
  };
  if (SHELL_NEVER_BUILDS) {
    record("BUILD skipped reason=shell-never-builds (dist must be current; run npm run build:server yourself)");
    if (args.get("build") === "1") record("BUILD ignored flag=--build 1 (--shell never builds src/)");
    id.dist = id.server;
  } else if (BUILD) {
    record("BUILD start npm run build:server");
    const at = Date.now();
    const r = spawnSync("npm", ["run", "build:server"], { cwd: ROOT, encoding: "utf8" });
    id.buildMs = Date.now() - at;
    id.buildOut = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.trim().slice(-2000);
    record(`BUILD done status=${r.status} ms=${id.buildMs}`);
    if (r.status !== 0) {
      record(`BUILD FAILED\n${id.buildOut}`);
      abortSuite(2, "build failed");
    }
    id.dist = sha256File("dist/server/main.js");
    id.server = id.dist;
  } else {
    id.dist = id.server;
  }
  return id;
}

// --- host lifecycle -------------------------------------------------------
type HostHandle = {
  child: ChildProcess;
  port: number;
  tag: string;
  ready: Promise<void>;
  stderrTail: string[];
  exited: Promise<number | null>;
};
let currentHost: HostHandle | undefined;
/** The bot's ws, wrapped so a stall can be attributed to the socket. */
type SockTrack = { ws?: { readyState?: number; bufferedAmount?: number }; acks: number; resyncs: number; lastSeq: number; lastFrame: string; close?: { code?: number; reason: string } };
const sock: SockTrack = { acks: 0, resyncs: 0, lastSeq: 0, lastFrame: "" };
function trackSocket(url: string): ReturnType<typeof openNodeSocket> {
  const ws = openNodeSocket(url);
  sock.ws = ws as unknown as SockTrack["ws"];
  sock.acks = 0;
  sock.resyncs = 0;
  sock.lastSeq = 0;
  sock.lastFrame = "";
  sock.close = undefined;
  ws.addEventListener("message", (ev: { data?: unknown }) => {
    const text = typeof ev.data === "string" ? ev.data : "";
    const at = text.indexOf("{");
    if (at < 0) return;
    try {
      const msg = JSON.parse(text.slice(at)) as { type?: string; t?: string; code?: unknown; category?: unknown; reason?: unknown; envelope?: { seq?: number } };
      sock.lastFrame = typeof msg.type === "string" ? msg.type : typeof msg.t === "string" ? msg.t : "";
      if (msg.type === "error" || msg.type === "reject") {
        // The client closes on these without logging them; keep the host's reason.
        record(`SOCKET frame type=${msg.type} code=${String(msg.code ?? "-")} category=${String(msg.category ?? "-")} reason=${String(msg.reason ?? "-")}`);
      }
      if (msg.type === "snapshot" && typeof msg.envelope?.seq === "number") sock.lastSeq = msg.envelope.seq;
    } catch {
      // not JSON: an arena text frame we do not need here
    }
  });
  const raw = (ws as unknown as { send: (data: string) => void }).send.bind(ws);
  (ws as unknown as { send: (data: string) => void }).send = (data: string) => {
    if (typeof data === "string") {
      if (data.includes('"ack"')) sock.acks += 1;
      else if (data.includes('"resync"')) sock.resyncs += 1;
    }
    return raw(data);
  };
  return ws;
}
/** Set by the shared suite session's onLog; read by each trial. */
let sharedConnLost: string | null = null;

function startHost(port: number, tag: string, logPath: string): HostHandle {
  const child = spawn("npm", ["start"], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), ARENA_AUTH: "required", ARENA_VERIFY_KEY_FILE: VERIFY_KEY, ...(NPC_MODE ? { ARENA_NO_NPCS: "1" } : {}) },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stderrTail: string[] = [];
  const hostLine = (stream: string, text: string): void => {
    for (const line of text.split("\n")) {
      if (line.trim().length === 0) continue;
      appendFileSync(logPath, `${new Date().toISOString()} ${tag} ${stream} ${line}\n`);
      if (stream === "err") {
        stderrTail.push(line);
        if (stderrTail.length > 40) stderrTail.shift();
      }
    }
  };
  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  let settled = false;
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    rejectReady(new Error(`host url not printed in 20000ms; stderr=${stderrTail.slice(-5).join(" | ")}`));
  }, 20_000);
  let buf = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    const text = chunk.toString();
    hostLine("out", text);
    buf += text;
    const parts = buf.split("\n");
    buf = parts.pop() ?? "";
    for (const line of parts) {
      const at = line.indexOf("{");
      if (at < 0 || settled) continue;
      try {
        const parsed = JSON.parse(line.slice(at)) as { url?: unknown };
        if (typeof parsed.url === "string" && parsed.url.includes(`:${port}`)) {
          settled = true;
          clearTimeout(timer);
          resolveReady();
        }
      } catch {
        // npm's own prefix lines are noise
      }
    }
  });
  child.stderr?.on("data", (chunk: Buffer) => hostLine("err", chunk.toString()));
  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectReady(new Error(`host exited code=${code} before its url; stderr=${stderrTail.slice(-8).join(" | ")}`));
      }
      resolve(code);
    });
    child.once("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectReady(err instanceof Error ? err : new Error(String(err)));
      }
      resolve(null);
    });
  });
  const handle: HostHandle = { child, port, tag, ready, stderrTail, exited };
  currentHost = handle;
  return handle;
}

async function portAnswers(port: number, timeoutMs = 800): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/arena.json`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}

async function waitPortFree(port: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!(await portAnswers(port, 400))) return true;
    await sleep(100);
  }
  return !(await portAnswers(port, 400));
}

async function stopHost(h: HostHandle): Promise<{ exit: string; free_ms: number; freed: boolean }> {
  const at = Date.now();
  const pid = h.child.pid;
  if (pid !== undefined && h.child.exitCode === null) {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      // already gone
    }
  }
  let freed = await waitPortFree(h.port, 5_000);
  if (!freed && pid !== undefined) {
    record(`HOST SIGKILL tag=${h.tag} pid=${pid}`);
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // already gone
    }
    freed = await waitPortFree(h.port, 4_000);
  }
  await Promise.race([h.exited, sleep(1_000)]);
  if (currentHost === h) currentHost = undefined;
  const exit = h.child.exitCode !== null ? `code:${h.child.exitCode}` : `sig:${h.child.signalCode ?? "?"}`;
  return { exit, free_ms: Date.now() - at, freed };
}

function killCurrentHostSync(): void {
  for (const worker of activeWorkers) {
    if (worker.exitCode === null) {
      try {
        worker.kill();
      } catch {
        // already gone
      }
    }
  }
  const h = currentHost;
  if (!h || h.child.pid === undefined) return;
  try {
    process.kill(-h.child.pid, "SIGTERM");
  } catch {
    // already gone
  }
}

// --- shapes ---------------------------------------------------------------
type Sample = {
  t: number; x: number; y: number; z: number; place: string; task: string | null;
  hp: number | null; dead: boolean | null; ammo: number; weapon: string; snap: number;
  processed: number; stale: number; pen: Array<{ id: number | null; source: string }>;
  static_s: number; busy: boolean; keys: string[];
  rs?: number; buf?: number; acks?: number; resyncs?: number; last_seq?: number; last_frame?: string;
};
type TrialRow = Record<string, unknown>;

function abortSuite(code: number, why: string): never {
  record(`SUITE ABORT code=${code} why=${why}`);
  writeOut(SUMMARY, `# 158 run aborted\n\n${why}\n\nSee ${LOG} and the per-trial host logs (${LOG_DIR}/158-host-*-${STAMP}.log).\n`);
  killCurrentHostSync();
  process.exit(code);
}

// --- per-trial resolution -------------------------------------------------
function outsideAmmo(world: BotSession["world"]): string | undefined {
  const me = world.self();
  const avail = new Set(world.pickups());
  const rows = world.pickupPlacements()
    .filter((p) => p.kind === "ammo" && avail.has(p.id))
    .map((p) => ({ p, cx: (p.minX + p.maxX) / 2, cz: (p.minZ + p.maxZ) / 2 }))
    .filter(({ p, cx, cz }) => (world.placeOf({ x: cx, y: (p.minY ?? 0) + 0.2, z: cz })?.id ?? "") === "outside")
    .map((r) => ({ ...r, d: me ? Math.hypot(r.cx - me.x, r.cz - me.z) : 0 }))
    .sort((a, b) => a.d - b.d || (a.p.id < b.p.id ? -1 : 1));
  return rows[0]?.p.id;
}

function wallBox(world: BotSession["world"]): { x: number; y: number; z: number; box: Record<string, unknown> } | undefined {
  const me = world.self();
  if (!me) return undefined;
  let best: { b: (typeof world.aabbs)[number]; maxY: number; cx: number; cz: number } | undefined;
  for (const b of world.aabbs) {
    const maxY = b.maxY ?? 0;
    const area = (b.maxX - b.minX) * (b.maxZ - b.minZ);
    if (area < 4) continue;
    const cx = (b.minX + b.maxX) / 2;
    const cz = (b.minZ + b.maxZ) / 2;
    if (Math.hypot(cx - me.x, cz - me.z) > 40) continue;
    if (!best || maxY > best.maxY) best = { b, maxY, cx, cz };
  }
  if (!best) return undefined;
  return {
    x: best.cx,
    y: Math.round(me.y),
    z: best.cz,
    box: { id: (best.b as { id?: number }).id ?? null, source: (best.b as { source?: string }).source ?? "aabb", maxY: best.maxY, minY: best.b.minY ?? 0 },
  };
}

function resolveTrial(def: TrialDef, world: BotSession["world"]): { args: Record<string, unknown>; resolved: Record<string, unknown> } {
  const out: Record<string, unknown> = JSON.parse(JSON.stringify(def.args ?? {}));
  const resolved: Record<string, unknown> = {};
  if (def.argsFrom === "outsideAmmo" || out.pickup === "@outside-ammo") {
    const id = outsideAmmo(world);
    if (id) {
      if (out.pickup === "@outside-ammo") out.pickup = id;
      resolved.pickup = id;
    } else {
      resolved.pickup = null;
    }
  }
  if (def.argsFrom === "wallBox") {
    const wb = wallBox(world);
    if (wb) {
      out.x = round2(wb.x);
      out.y = wb.y;
      out.z = round2(wb.z);
      resolved.wallBox = wb.box;
      resolved.point = { x: round2(wb.x), z: round2(wb.z) };
    }
  }
  return { args: out, resolved };
}

// --- running one trial ----------------------------------------------------
type TrialOutcome = { row: TrialRow; verdict: string; reasons: string[]; fatal: boolean };

function nowMs(): number {
  return Date.now();
}

async function oneTrial(pass: number, def: TrialDef, attempt: number, shared?: BotSession): Promise<TrialOutcome> {
  const tag = `p${pass}/${def.id}${attempt > 0 ? `#${attempt + 1}` : ""}`;
  const row: TrialRow = {
    pass, trial: def.id, name: def.name, args: def.args, attempt, resolved: {},
    pre: [], host: {}, join_ms: null, pre_ms: null, ms: null, ok: null, code: null, why: null,
    verdict: "INVALID", reasons: [], policy: { moving: def.moving, timeout_ms: def.timeoutMs },
    stall_hard_s: 0, stall_soft_s: 0, stall_s: 0, replans: 0, pen: [], net_freeze_s: 0,
    before: null, after: null, data: null, trace_rows: 0,
  };
  const reasons: string[] = [];
  const fatal: string[] = [];
  const warn: string[] = [];
  let host: HostHandle | undefined;
  let session: BotSession | undefined = shared;
  const ownsSession = shared === undefined;
  let hostRef: CommandHost | undefined;
  const trialLines: string[] = [];
  let connLost: string | null = sharedConnLost;
  let cmdStartIdx = 0;

  const invalid = (why: string): TrialOutcome => {
    reasons.push(`invalid:${why}`);
    row.verdict = "INVALID";
    row.reasons = reasons;
    return { row, verdict: "INVALID", reasons, fatal: true };
  };
  // A shared host (--attach) cannot be restarted between trials, so an item a
  // previous trial consumed is not a command failure: the trial is SKIPped.
  const skip = (why: string): TrialOutcome => {
    reasons.push(`skip:${why}`);
    row.verdict = "SKIP";
    row.reasons = reasons;
    return { row, verdict: "SKIP", reasons, fatal: false };
  };

  try {
    if (!ATTACH) {
      if (await portAnswers(PORT)) return invalid(`port ${PORT} already answers`);
      record(`HOST spawn pass=${pass} trial=${def.id} port=${PORT}${attempt > 0 ? ` attempt=${attempt + 1}` : ""}`);
      host = startHost(PORT, tag, hostLogPath(def.id));
      const at = nowMs();
      await host.ready;
      row.host = { pid: host.child.pid, ready_ms: nowMs() - at };
      record(`HOST ready pass=${pass} trial=${def.id} ms=${(row.host as { ready_ms: number }).ready_ms}${attempt > 0 ? ` attempt=${attempt + 1}` : ""}`);
    } else {
      row.host = { attached: true, url: URL };
      record(`HOST attach pass=${pass} trial=${def.id} url=${URL}${attempt > 0 ? ` attempt=${attempt + 1}` : ""}`);
    }
    const arenaRes = await fetch(`${HTTP}/arena.json`, { signal: AbortSignal.timeout(5_000) });
    if (!arenaRes.ok) return invalid(`arena.json ${arenaRes.status}`);
    const arena = (await arenaRes.json()) as { authRequired?: boolean; aabbs?: unknown[] };
    if (arena.authRequired !== true) return invalid("authRequired !== true");

    if (!session) {
      session = await connectBot({
        url: URL,
        token: TOKEN,
        name: `${NAME}-p${pass}-${def.id}`,
        role: "qa",
        openSocket: trackSocket,
        onLog: (l) => {
          trialLines.push(`[conn] ${l}`);
          // The 158-patrol finding: a mid-command close must be visible in the
          // artifact, not only in trialLines, and it must be a verdict reason.
          record(`[conn] ${l}`);
          const cm = /^close code=(\S+) reason=(.*?) rs=/.exec(l);
          if (cm) sock.close = { code: cm[1] === "none" ? undefined : Number(cm[1]), reason: cm[2] === "-" ? "" : cm[2] };
          if (l.includes("connection lost") || l.includes("SERVER_FULL") || l.includes("session abort")) connLost = l;
        },
      });
    }
    const world = session.world;
    const joinAt = nowMs();
    while ((!world.self() || !world.sceneGraph()) && nowMs() - joinAt < 15_000) await sleep(50);
    row.join_ms = nowMs() - joinAt;
    const me0 = world.self();
    if (!me0) {
      record(`JOIN-FAIL pass=${pass} trial=${def.id} no self`);
      return invalid("no-self");
    }
    const players = [...world.playerIds()];
    record(
      `JOIN pass=${pass} trial=${def.id} self=${me0.id} place=${world.placeOf(me0)?.id ?? "?"} players=[${players.join(",")}] ` +
      `weapon=${world.weapon() ?? "none"} keys=[${world.keys().join(",")}] graph=${world.sceneGraphHash() ?? "-"} ` +
      `aabbs=${world.aabbs.length} withMaxY=${world.aabbs.filter((b) => b.maxY !== undefined).length}`,
    );
    if (!ATTACH && world.playerIds().size !== 1) return invalid(`seat players=${players.join(",")}`);
    if (ATTACH && players.length === 0) return invalid("no players");
    row.snap_start = session.net.snapshots();
    if (shared) {
      // A shared session that stops receiving snapshots is the 147 stall: fail
      // fast at the next trial instead of running it against a frozen world.
      const s0 = session.net.snapshots();
      await sleep(300);
      if (session.net.snapshots() === s0) abortSuite(2, `world frozen at ${def.id}: snap=${s0} flat for 300 ms`);
    }
    const seatIds = [...world.playerIds()];
    if (!world.sceneGraph()) return invalid("no scene graph");
    // Every trial assumes the pad start. On a shared host the seat is reused at
    // the previous trial's end pose, so a stand/path to an outside point would
    // press a wall from inside the hall (run 19:36 stand). Never score that.
    let startMe = world.self();
    if (startMe) {
      let startD = Math.hypot(startMe.x - C.spawnPad.x, startMe.z - C.spawnPad.z);
      // Operator-authorized (qa token has the teleport scope): only this
      // session's own pawn, only back to the trial table's spawn pad, attach only.
      if (ATTACH && startD > 0.5) {
        const snap0 = session.net.snapshots();
        record(`TELEPORT from=${round2(startMe.x)},${round2(startMe.y)},${round2(startMe.z)} to=${C.spawnPad.x},0,${C.spawnPad.z} snap=${snap0}`);
        session.input.teleport(C.spawnPad.x, 0, C.spawnPad.z, 0);
        const until = nowMs() + 2_000;
        while (nowMs() < until) {
          const m = world.self();
          if (m && Math.hypot(m.x - C.spawnPad.x, m.z - C.spawnPad.z) < 0.5) break;
          await sleep(50);
        }
        startMe = world.self();
        startD = startMe ? Math.hypot(startMe.x - C.spawnPad.x, startMe.z - C.spawnPad.z) : startD;
        const snap1 = session.net.snapshots();
        record(`TELEPORT done at=${startMe ? `${round2(startMe.x)},${round2(startMe.y)},${round2(startMe.z)}` : "?"} d=${round2(startD)} snap=${snap1}`);
        // A teleport that does not land AND a snapshot count that did not move
        // is the 147 publish stall, not a blocked landing: abort, never loop
        // through the remaining trials against a frozen world.
        if (startD > 0.5 && snap1 === snap0) {
          abortSuite(2, `world frozen: snap=${snap1} flat for 2 s at ${startMe ? `${round2(startMe.x)},${round2(startMe.y)},${round2(startMe.z)}` : "?"} (trial ${def.id}); teleport cannot land`);
        }
      }
      row.start_pos = [round2(startMe.x), round2(startMe.y), round2(startMe.z)];
      if (startD > 3) {
        if (ATTACH) return skip(`start-pose:${round2(startD)}m`);
        return invalid(`start-pose:${round2(startD)}m`);
      }
    }
    const held = new Set(world.keys());
    const present = new Set(world.pickups());
    const armed = (world.weapon() ?? "") !== "";
    for (const needed of def.requires ?? []) {
      if (present.has(needed)) continue;
      // The trial needs the *benefit*, not the pickup on the map: a held key or
      // an equipped weapon satisfies a `requires` row (only `arm` itself needs
      // to acquire the weapon, and it is skipped below when already armed).
      if (needed === "key" && held.has("key")) continue;
      if (needed === "alien-weapon-1" && armed) continue;
      if (ATTACH) return skip(held.has(needed) ? `already-held:${needed}` : `consumed:${needed}`);
      return invalid(`map-dirty missing=${needed}`);
    }
    if (def.name === "arm" && armed) return skip("already-armed");

    const { args: cmdArgs, resolved } = resolveTrial(def, world);
    row.args = cmdArgs;
    row.resolved = resolved;
    if (def.name === "getkey" && held.has("key")) return skip("already-held:key");
    if (def.name === "retrieve" && (resolved.pickup == null || !present.has(String(cmdArgs.pickup)))) {
      const id = typeof resolved.pickup === "string" ? resolved.pickup : String(cmdArgs.pickup);
      if (ATTACH) return skip(held.has(id) ? `already-held:${id}` : `consumed:${id}`);
      return invalid("no outside ammo pickup");
    }
    if (def.argsFrom === "wallBox" && resolved.wallBox === undefined) return invalid("no wall box");

    hostRef = selectedSurface!.createCommandHost({
      session,
      log: (line) => {
        trialLines.push(line);
        record(`  ${line}`);
      },
    });

    const snap = (): Record<string, unknown> => {
      const st = hostRef!.status();
      return { place: st.place, hp: st.hp, ammo: st.ammo, weapon: st.weapon, keys: [...world.keys()], pos: st.pos ?? null, dead: st.dead };
    };
    row.before = snap();

    // --- preconditions (before the clock) ---------------------------------
    const preAt = nowMs();
    for (const pre of def.pre ?? []) {
      if (pre.name === "getkey") {
        if (held.has("key")) {
          record(`PRE pass=${pass} trial=${def.id} name=getkey skip=already-held`);
          (row.pre as unknown[]).push({ name: "getkey", ok: true, skipped: "already-held", ms: 0 });
          continue;
        }
        if (!present.has("key")) return skip("consumed:key");
      }
      const at2 = nowMs();
      let ok = false;
      let why: string | null = null;
      try {
        const dispatchP = hostRef.dispatch({ id: `${tag}-pre-${pre.name}`, name: pre.name, args: pre.args ?? {}, }, {
          onLine: (l) => {
            trialLines.push(l);
            record(`  ${l}`);
          },
        });
        dispatchP.catch(() => undefined);
        const settled = await Promise.race([dispatchP.then((r) => ({ kind: "done" as const, r })), sleep(PRE_TIMEOUT_MS).then(() => null)]);
        if (settled === null) {
          hostRef.abort();
          await Promise.race([dispatchP, sleep(5_000)]);
          ok = false;
          why = "timeout";
        } else {
          ok = settled.r.ok;
          why = settled.r.ok ? null : settled.r.why;
        }
      } catch (err) {
        why = `threw:${err instanceof Error ? err.message : String(err)}`;
      }
      const ms = nowMs() - at2;
      (row.pre as unknown[]).push({ name: pre.name, ok, why, ms });
      record(`PRE pass=${pass} trial=${def.id} name=${pre.name} ok=${ok ? 1 : 0} why=${why ?? "-"} ms=${ms}`);
      if (!ok) {
        row.pre_ms = nowMs() - preAt;
        return invalid(`precondition ${pre.name} why=${why ?? "-"}`);
      }
    }
    row.pre_ms = nowMs() - preAt;

    // --- the clock --------------------------------------------------------
    const tCmd = nowMs();
    cmdStartIdx = trialLines.length;
    let brainAction = "";
    let statRun = 0;
    let statMax = 0;
    let pickupRun = 0;
    let pickupMax = 0;
    let netRun = 0;
    let netMax = 0;
    let armedAt: number | null = null;
    let lastPos: { x: number; y: number; z: number } | null = null;
    let lastNet: { snap: number; processed: number } | null = null;
    let traceCount = 0;
    let lastSample: Sample | null = null;
    let sawDead = false;
    // A second player (or a seat collision) mid-trial invalidates the run: the
    // 158 player-join finding — a fresh connection can take over the bot's seat.
    let foreign: number[] | null = null;
    // The press detector (task 158): a point stand that stops closing on its
    // target for 15 s is a hard stall even while the recovery jitter moves the
    // pawn. The freeze rule alone cannot see a pawn pressed into a wall.
    let targetPoint: { x: number; z: number } | null = null;
    const ax = cmdArgs.x;
    const az = cmdArgs.z;
    if (typeof ax === "number" && typeof az === "number") targetPoint = { x: ax, z: az };
    else if (Array.isArray(cmdArgs.points)) {
      const lastPt = cmdArgs.points[cmdArgs.points.length - 1] as { x?: unknown; z?: unknown } | undefined;
      if (lastPt && typeof lastPt.x === "number" && typeof lastPt.z === "number") targetPoint = { x: lastPt.x, z: lastPt.z };
    }
    let bestDist = Infinity;
    let progRun = 0;
    let progMax = 0;
    let penSeen: Array<{ id: number | null; source: string }> = [];
    let penSeenCount = 0;
    // Every building contact (true radius), one log line per episode.
    let contacting = new Set<string>();
    // A closed socket is not a "publish stall": name it, fail the trial, abort.
    let socketClosed = false;
    const collisions: Array<{ t: number; id: number | null; source: string; at: string }> = [];
    let stopped = false;
    let lastSampleAt = 0;

    const onSample = (): void => {
      if (stopped || !session) return;
      const me = world.self();
      if (!me) return;
      if (!socketClosed && sock.ws && sock.ws.readyState === 3) {
        socketClosed = true;
        // `t` is declared further down (TDZ): compute the command-relative time here.
        const tt = (nowMs() - tCmd) / 1000;
        record(`SOCKET closed t=${round2(tt)}s (readyState=3) code=${sock.close?.code ?? "none"} reason=${sock.close?.reason || "-"} — aborting the command`);
        try {
          hostRef?.abort();
        } catch {
          // idle
        }
      }
      const ids = [...world.playerIds()].sort((a, b) => a - b);
      if (ids.length !== seatIds.length && foreign === null) {
        foreign = ids;
        record(`FOREIGN players=[${ids.join(",")}] seat=[${seatIds.join(",")}] — aborting`);
        try {
          hostRef?.abort();
        } catch {
          // idle
        }
      }
      // Real elapsed time, not the nominal interval: a plan compile blocks the
      // event loop, so `setInterval` can miss ticks exactly when a freeze or a
      // press is being measured. Counting 0.25 s per sample would under-report.
      const nowSample = nowMs();
      const dt = lastSampleAt === 0 ? 0 : (nowSample - lastSampleAt) / 1000;
      lastSampleAt = nowSample;
      const t = (nowSample - tCmd) / 1000;
      const busy = hostRef?.busy !== undefined;
      const st = hostRef!.status();
      const net = { snap: session.net.snapshots(), processed: session.net.processedInput(), stale: session.net.stale() };
      const pen: Array<{ id: number | null; source: string }> = [];
      const hits: Array<{ id: number | null; source: string }> = [];
      for (const b of world.aabbs) {
        const maxY = b.maxY ?? 0;
        if (maxY <= me.y + 0.35) continue;
        // A pickup's trigger volume (`<id>-box`) is not an obstacle: the pawn
        // is meant to stand inside it to take the item.
        const source = (b as { source?: string }).source ?? "";
        if (source.endsWith("-box") || source === "aabb") continue;
        const box = { minX: b.minX, maxX: b.maxX, minY: b.minY ?? 0, maxY, minZ: b.minZ, maxZ: b.maxZ };
        const id = (b as { id?: number }).id ?? null;
        const hitPen = capsuleOverlapsAabb(me.x, me.y, me.z, world.pawnRadius - 0.05, world.pawnHeight, box);
        if (hitPen) pen.push({ id, source });
        // Contact at the true radius: every building touch, not just >5 cm.
        if (capsuleOverlapsAabb(me.x, me.y, me.z, world.pawnRadius, world.pawnHeight, box)) hits.push({ id, source });
      }
      const keyOf = (q: { id: number | null; source: string }): string => `${q.id ?? "?"}:${q.source}`;
      for (const h of hits) {
        if (!contacting.has(keyOf(h))) {
          const at = `${round2(me.x)},${round2(me.y)},${round2(me.z)}`;
          collisions.push({ t: round2(t), ...h, at });
          record(`COLLIDE t=${round2(t)}s box=${h.id ?? "?"} src=${h.source} at=${at}`);
        }
      }
      contacting = new Set(hits.map(keyOf));
      if (pen.length > 0) {
        penSeenCount += 1;
        for (const p of pen) if (!penSeen.some((q) => q.id === p.id && q.source === p.source)) penSeen.push(p);
      }
      if (busy && lastPos && Math.hypot(me.x - lastPos.x, me.z - lastPos.z) < 0.05 && Math.abs(me.y - lastPos.y) < 0.05) statRun += dt;
      else statRun = 0;
      if (busy) statMax = Math.max(statMax, statRun);
      if (targetPoint && busy) {
        const d = Math.hypot(me.x - targetPoint.x, me.z - targetPoint.z);
        if (d < bestDist - 0.25) {
          bestDist = d;
          progRun = 0;
        } else progRun += dt;
        progMax = Math.max(progMax, progRun);
      }
      if (busy && brainAction.startsWith("pickup:")) {
        pickupRun += dt;
        pickupMax = Math.max(pickupMax, pickupRun);
      } else {
        pickupRun = 0;
      }
      if (busy && lastNet && net.snap === lastNet.snap && net.processed === lastNet.processed) netRun += dt;
      else netRun = 0;
      netMax = Math.max(netMax, netRun);
      lastPos = { x: me.x, y: me.y, z: me.z };
      lastNet = { snap: net.snap, processed: net.processed };
      if (armedAt === null && (world.weapon() ?? "") !== "") armedAt = t;
      const sample: Sample = {
        t: round2(t), x: round2(me.x), y: round2(me.y), z: round2(me.z),
        place: world.placeOf(me)?.id ?? "?", task: st.task, hp: st.hp, dead: st.dead,
        ammo: st.ammo, weapon: st.weapon, snap: net.snap, processed: net.processed, stale: net.stale,
        pen, static_s: round2(statRun), busy, keys: [...world.keys()],
        rs: sock.ws?.readyState ?? -1, buf: sock.ws?.bufferedAmount ?? -1, acks: sock.acks, resyncs: sock.resyncs, last_seq: sock.lastSeq, last_frame: sock.lastFrame,
      };
      appendFileSync(TRACE, `${JSON.stringify({ pass, trial: def.id, ...sample })}\n`);
      traceCount += 1;
      lastSample = sample;
      if (st.dead === true) sawDead = true;
    };
    const sampler = setInterval(onSample, SAMPLE_MS);

    const p = hostRef.dispatch({ id: `${tag}-cmd`, name: def.name, args: cmdArgs }, {
      onLine: (line) => {
        trialLines.push(line);
        record(`  ${line}`);
        const s = /(?:^|\s)start (\S+)/.exec(line);
        if (s) brainAction = s[1]!;
        const f = /(?:^|\s)finish (\S+)/.exec(line);
        if (f && brainAction === f[1]) brainAction = "";
      },
    });
    p.catch(() => undefined);

    record(`TASK start pass=${pass} trial=${def.id} name=${def.name}`);
    let result: CommandResult | undefined;
    let timedOut = false;
    let abortMs: number | null = null;
    if (def.abortAtMs !== undefined) {
      const first = await Promise.race([p.then((r) => ({ kind: "done" as const, r })), sleep(def.abortAtMs).then(() => null)]);
      if (first === null) {
        const atAbort = nowMs();
        hostRef.abort();
        record(`TASK abort pass=${pass} trial=${def.id} at=${def.abortAtMs}ms`);
        const settled = await Promise.race([p.then((r) => ({ kind: "done" as const, r })), sleep(15_000).then(() => null)]);
        abortMs = nowMs() - atAbort;
        if (settled === null) {
          timedOut = true;
          result = { ok: false, code: 3, why: "abort-unwind-timeout" };
        } else result = settled.r;
      } else {
        result = first.r;
      }
    } else {
      const r = await Promise.race([p.then((r2) => ({ kind: "done" as const, r: r2 })), sleep(def.timeoutMs).then(() => null)]);
      if (r === null) {
        timedOut = true;
        hostRef.abort();
        record(`TASK timeout pass=${pass} trial=${def.id} ms=${def.timeoutMs}`);
        await Promise.race([p, sleep(5_000)]);
        // 390: re-arm the seat after a timeout — clear the host-retained move
        // wish so the next trial cannot inherit a stale attack walk.
        const halted = world.self();
        if (halted) session.input.sendInput({ moveX: 0, moveZ: 0, yaw: halted.yaw });
        record(`TASK re-arm pass=${pass} trial=${def.id} stop=1 busy=${hostRef.busy ? 1 : 0}`);
        result = { ok: false, code: 3, why: "timeout" };
      } else result = r.r;
    }
    const ms = nowMs() - tCmd;
    await sleep(300);
    stopped = true;
    clearInterval(sampler);
    const statusAfterAbort = hostRef.status();
    row.ms = ms;
    row.snap_end = session.net.snapshots();
    row.ok = result.ok;
    row.code = result.ok ? (result.code ?? 0) : result.code;
    row.why = result.ok ? null : result.why;
    row.data = result.ok ? (result.data ?? null) : null;
    row.artifact_rows = result.ok && result.artifact ? ((result.artifact.body as { throws?: unknown[] })?.throws?.length ?? 0) : 0;
    row.trace_rows = traceCount;
    row.stall_s = round2(statMax);
    row.stall_hard_s = statMax >= 15 ? round2(statMax) : 0;
    row.stall_soft_s = statMax >= 3 && statMax < 15 ? round2(statMax) : 0;
    row.pickup_stall_s = round2(pickupMax);
    row.progress_s = round2(progMax);
    row.net_freeze_s = round2(netMax);
    row.armed_at_s = armedAt === null ? null : round2(armedAt);
    row.pen = penSeen.slice(0, 12);
    row.pen_samples = penSeenCount;
    row.socket_closed = socketClosed;
    row.sock_close = sock.close ?? null;
    row.collision_count = collisions.length;
    row.collisions = collisions.slice(0, 20);
    row.abort_ms = abortMs;
    row.status_after_task = statusAfterAbort.task;
    row.after = snap();
    record(`TASK done  pass=${pass} trial=${def.id} name=${def.name} ok=${result.ok ? 1 : 0} code=${row.code} why=${row.why ?? "-"} ms=${ms}`);
    if (lastSample) {
      const last = lastSample as Sample;
      record(`CHECK pass=${pass} trial=${def.id} t=${last.t}s task=${last.task ?? "-"} pos=${last.x},${last.y},${last.z} snap=${last.snap} processed=${last.processed} stale=${last.stale} pen=${last.pen.length}`);
    }

    // --- checks -----------------------------------------------------------
    const cmdLines = trialLines.slice(cmdStartIdx);
    const replans = cmdLines.filter((l) => l.includes("replan stuck")).length;
    row.replans = replans;
    const expect = def.expect;
    const why = result.ok ? "" : result.why;
    if (expect.ok !== undefined && !expect.ok.includes(result.ok)) fatal.push(`result:ok=${result.ok}`);
    if (expect.code !== undefined && !expect.code.includes(row.code as number)) fatal.push(`result:code=${String(row.code)}`);
    if (!result.ok && expect.why !== undefined && !expect.why.includes(why)) fatal.push(`result:why=${why}`);
    if (!result.ok && expect.whyPrefix !== undefined && !expect.whyPrefix.some((pre) => why.startsWith(pre))) fatal.push(`result:why=${why}`);
    if (result.ok) {
      const designReasons = evalDesign(def.design ?? [], {
        world, row, result, resolved, statusTaskNull: statusAfterAbort.task === null,
      });
      for (const r of designReasons) fatal.push(`design:${r}`);
    }
    if (!result.ok && why.startsWith("no-plan:")) fatal.push(`plan-fail:${why}`);
    if (replans >= 5) fatal.push(`replan-stuck:${replans}`);
    else if (replans >= 3) warn.push(`replan-warn:${replans}`);
    if (def.moving && statMax >= 15) fatal.push(`stall-hard:${round2(statMax)}s`);
    else if (def.moving && statMax >= 3) warn.push(`stall-soft:${round2(statMax)}s`);
    if (def.progress && progMax >= 15) fatal.push(`stall-progress:${round2(progMax)}s`);
    if (netMax >= 5) fatal.push(`net-freeze:${round2(netMax)}s`);
    if (penSeen.length > 0) fatal.push(`penetration:${penSeen.slice(0, 3).map((q) => `${q.id ?? "?"}/${q.source}`).join(",")}`);
    if (sawDead && !def.allowDeath) fatal.push("died");
    if (connLost) fatal.push(`conn:${connLost}`);
    if (socketClosed) fatal.push("socket:closed");
    if (timedOut) fatal.push("timeout");
    if (def.abortAtMs !== undefined && (abortMs === null || abortMs > (def.abortWithinMs ?? 5_000))) {
      fatal.push(`abort-late:${abortMs === null ? "never" : `${abortMs}ms`}`);
    }
    if (def.armGate) {
      if (armedAt === null || armedAt > 10) fatal.push(`arm-gate:armed=${armedAt === null ? "never" : `${round2(armedAt)}s`}`);
      if (pickupMax > 2) fatal.push(`arm-gate:pickup-stall=${round2(pickupMax)}s`);
    }

    // negative controls: FAIL is the designed result; the check is that it
    // failed for the intended reason.
    let negativeTripped: boolean | null = null;
    if (def.negative === "plan") {
      negativeTripped = fatal.some((r) => r.startsWith("plan-fail:") || r.startsWith("result:why=no-plan:"));
    } else if (def.negative === "stallOrPen") {
      negativeTripped = fatal.some((r) => r.startsWith("stall-hard:") || r.startsWith("stall-progress:") || r.startsWith("penetration:"));
    }
    row.negative = def.negative ?? null;
    row.negative_tripped = negativeTripped;

    if (fatal.length > 0) reasons.push(...fatal);
    if (warn.length > 0) reasons.push(...warn);
    let verdict = fatal.length > 0 ? "FAIL" : warn.length > 0 ? "WARN" : "PASS";
    if (def.negative) verdict = fatal.length > 0 ? "FAIL" : "PASS";
    if (foreign) {
      verdict = "INVALID";
      reasons.unshift(`players:[${foreign.join(",")}]`);
    }
    row.verdict = verdict;
    row.foreign_players = foreign;
    row.reasons = reasons;
    return { row, verdict, reasons, fatal: fatal.length > 0 };
  } catch (err) {
    const msg = err instanceof Error ? `${err.message}` : String(err);
    record(`TRIAL ERROR pass=${pass} trial=${def.id} ${msg}`);
    reasons.push(`error:${msg}`);
    row.verdict = "INVALID";
    row.reasons = reasons;
    return { row, verdict: "INVALID", reasons, fatal: true };
  } finally {
    if (hostRef && hostRef.busy) {
      try {
        hostRef.abort();
        await sleep(200);
      } catch {
        // best effort
      }
    }
    if (session && ownsSession) {
      try {
        session.close();
      } catch {
        // already closed
      }
      await sleep(400);
    }
    if (host) {
      const kill = await stopHost(host);
      row.host = { ...(row.host as Record<string, unknown>), kill: kill.exit, free_ms: kill.free_ms, freed: kill.freed };
      record(`HOST kill pass=${pass} trial=${def.id} pid=${host.child.pid} exit=${kill.exit} free_ms=${kill.free_ms}${kill.freed ? "" : " NOT-FREE"}`);
    } else if (ATTACH) {
      record(`HOST leave pass=${pass} trial=${def.id} url=${URL} (operator-owned, not touched)`);
    }
  }
}

// --- the design checks ----------------------------------------------------
type DesignCtx = {
  world: BotSession["world"];
  row: TrialRow;
  result: CommandResult;
  resolved: Record<string, unknown>;
  statusTaskNull: boolean;
};
function evalDesignChecks(checks: DesignCheck[], ctx: DesignCtx): string[] {
  const out: string[] = [];
  const after = (ctx.row.after ?? {}) as Record<string, unknown>;
  const data = (ctx.result.ok ? ctx.result.data : undefined) ?? {};
  const artifactRows = (ctx.row.artifact_rows as number | undefined) ?? 0;
  const resolvedPickup = ctx.resolved.pickup as string | undefined;
  const pos = after.pos as [number, number, number] | null | undefined;
  for (const c of checks) {
    switch (c.kind) {
      case "weaponNot":
        if ((after.weapon as string ?? "none") === c.value) out.push(`weapon=${c.value}`);
        break;
      case "keysContains":
        if (!((after.keys as string[] | undefined) ?? []).includes(c.value)) out.push(`keys-missing=${c.value}`);
        break;
      case "place":
        if ((after.place as string | undefined) !== c.place) out.push(`place=${String(after.place)} != ${c.place}`);
        break;
      case "dist": {
        const point = c.at ?? (c.point ? (C as unknown as Record<string, Point>)[c.point] : undefined);
        if (!point || !pos) { out.push(`dist-${c.point ?? "adhoc"}=no-pos`); break; }
        const d = Math.hypot(pos[0] - point.x, pos[2] - point.z);
        if (d > c.max) out.push(`dist-${c.point ?? "adhoc"}=${round2(d)}>${c.max}`);
        break;
      }
      case "dataGte": {
        const v = Number((data as Record<string, unknown>)[c.field]);
        if (!Number.isFinite(v) || v < c.min) out.push(`data.${c.field}=${String((data as Record<string, unknown>)[c.field])}<${c.min}`);
        break;
      }
      case "dataContainsAll": {
        const arr = ((data as Record<string, unknown>)[c.field] as unknown[] | undefined) ?? [];
        const missing = c.values.filter((v) => !arr.includes(v));
        if (missing.length) out.push(`data.${c.field} missing=[${missing.join(",")}] got=[${arr.join(",")}]`);
        break;
      }
      case "dataHas":
        if ((data as Record<string, unknown>)[c.field] === undefined || (data as Record<string, unknown>)[c.field] === null) out.push(`data.${c.field}=null`);
        break;
      case "artifactRows":
        if (artifactRows < c.min) out.push(`artifact.rows=${artifactRows}<${c.min}`);
        break;
      case "goneOrHeld": {
        const id = c.pickup === "@outside-ammo" ? resolvedPickup : c.pickup;
        if (!id) { out.push(`pickup=unresolved`); break; }
        const held = ctx.world.keys().includes(id) || !ctx.world.pickups().includes(id);
        if (!held) out.push(`pickup=${id} still-present`);
        break;
      }
      case "statusTaskNull":
        if (!ctx.statusTaskNull) out.push(`status.task=${String((ctx.row.status_after_task ?? "?"))}`);
        break;
      default:
        out.push(`unknown-check:${(c as { kind: string }).kind}`);
    }
  }
  return out;
}
const evalDesign = evalDesignChecks;

// --- shell text parsing ---------------------------------------------------
const SHELL_HELP = [
  "<seat> arm",
  "<seat> goto <place>",
  "<seat> stand <x,y,z[,yaw]>",
  "<seat> path <x,y,z[,yaw]>",
  "<seat> goto-at <x,y,z>            (y parsed, ignored)",
  "<seat> walk <x,z> [<x,z> ...]",
  "<seat> reload [crate]",
  "<seat> hunt [minutes]",
  "<seat> patrol <place,place,...> [minutes]",
  "<seat> wander [minutes]            (npc mode only; the 505 wander mission, default 1440 min)",
  "<seat> retrieve <pickup|@outside-ammo> [@place]",
  "<seat> getkey",
  "<seat> projectile [bands] [throws] [seconds]",
  "<seat> seek-health <crate>         (combat)",
  "<seat> take-cover                  (combat)",
  "<seat> return-fire <pawnId>        (combat)",
  "<seat> retreat <place>             (combat)",
  "<seat> reload                      (combat rearm; legacy: legacy reload)",
  "<seat> survive | defend            (combat goals; defend takes [minutes] [radius] as a posture)",
  "<seat> regroup <place>            (anchor at 45, not forced)",
  "<seat> assault <pawnId>            (combat goal)",
  "team <id> <verb> [args]          (the probe seats whose pawn is on the host roster's team; needs --tree proto)",
  "help | seats | status [seat] | abort|stop <seat|all> | q/quit/exit | Ctrl-C | Ctrl-D",
];

type ShellAction =
  | { kind: "dispatch"; name: string; args: Record<string, unknown>; combat?: boolean; legacy?: boolean }
  | { kind: "builtin"; name: "help" | "status" | "abort" | "quit" }
  | { kind: "unknown" }
  | { kind: "error"; name: string; why: string };

/**
 * The combat vocabulary, checked before the legacy switch: the one place the
 * override lives (184). A verb maps to the surface name and its args; `null`
 * means bad args (the surface still validates).
 */
const COMBAT_VERBS: Record<string, { surface: string; args: (tokens: string[]) => Record<string, unknown> | null }> = {
  "seek-health": { surface: "seekHealth", args: (tokens) => (tokens[1] ? { crate: tokens[1] } : null) },
  "take-cover": { surface: "takeCover", args: () => ({}) },
  "return-fire": {
    surface: "returnFire",
    args: (tokens) => {
      const pawnId = Number(tokens[1]);
      return Number.isInteger(pawnId) && pawnId > 0 ? { pawnId } : null;
    },
  },
  retreat: { surface: "retreat", args: (tokens) => (tokens[1] ? { place: tokens[1] } : null) },
  reload: { surface: "rearm", args: () => ({}) },
  survive: { surface: "survive", args: () => ({}) },
  defend: { surface: "defend", args: (tokens) => ({ minutes: tokens[1] ? Number(tokens[1]) : undefined, radius: tokens[2] ? Number(tokens[2]) : undefined }) },
  assault: {
    surface: "assault",
    args: (tokens) => {
      const pawnId = Number(tokens[1]);
      return Number.isInteger(pawnId) && pawnId > 0 ? { pawnId } : null;
    },
  },
};

/** Map one text line to a command request; the handler does the validation. */
function parseShellLine(line: string, world: BotSession["world"], skipCombat = false): ShellAction {
  const tokens = line.trim().split(/\s+/);
  const verb = (tokens[0] ?? "").toLowerCase();
  const nums = (spec: string | undefined): number[] => (spec ?? "").split(",").map((part) => Number(part));
  // `legacy <verb>` reaches the shadowed legacy command through the same switch,
  // with the combat table skipped (else `reload` maps straight back to `rearm`).
  if (verb === "legacy") {
    const inner = parseShellLine(tokens.slice(1).join(" "), world, true);
    return inner.kind === "dispatch" ? { ...inner, legacy: true } : inner;
  }
  const combat = skipCombat ? undefined : COMBAT_VERBS[verb];
  if (combat) {
    const args = combat.args(tokens);
    return args === null
      ? { kind: "error", name: combat.surface, why: "bad-args" }
      : { kind: "dispatch", name: combat.surface, args, combat: true };
  }
  switch (verb) {
    case "help":
      return { kind: "builtin", name: "help" };
    case "status":
      return { kind: "builtin", name: "status" };
    case "abort":
      return { kind: "builtin", name: "abort" };
    case "q":
    case "quit":
    case "exit":
      return { kind: "builtin", name: "quit" };
    case "arm":
      // 310: an optional pinned crate id (`arm <id>`) — the match assigns each
      // seat a distinct crate so seven seats do not race for the same one.
      return { kind: "dispatch", name: "arm", args: tokens[1] ? { crate: tokens[1] } : {} };
    case "getkey":
      return { kind: "dispatch", name: "getkey", args: {} };
    case "goto":
      return { kind: "dispatch", name: "goto", args: { place: tokens[1] ?? "" } };
    case "regroup":
      // 200: an anchor order at 45 (not forced); the place must be a graph id.
      return { kind: "dispatch", name: "regroup", args: { place: tokens[1] ?? "" } };
    case "stand":
    case "path": {
      const [x, y, z, yaw] = nums(tokens[1]);
      return { kind: "dispatch", name: verb, args: { x, y, z, ...(Number.isFinite(yaw) ? { yaw } : {}) } };
    }
    case "goto-at": {
      const [x, , z] = nums(tokens[1]);
      return { kind: "dispatch", name: "gotoAt", args: { x, z } };
    }
    case "walk": {
      const points = tokens.slice(1).map((point) => {
        const [x, z] = nums(point);
        return { x, z };
      });
      return { kind: "dispatch", name: "walk", args: { points } };
    }
    case "reload":
      return { kind: "dispatch", name: "reload", args: tokens[1] ? { crate: tokens[1] } : {} };
    case "hunt":
      return { kind: "dispatch", name: "hunt", args: { minutes: tokens[1] ? Number(tokens[1]) : 2, weapon: "laser", ...(tokens[2] === "foes" ? { foes: true } : {}) } };
    case "brain": {
      // 294: `brain <path> [--force]` uploads a resolved brain into the seat.
      const path = tokens.slice(1).filter((t) => t !== "--force").join(" ").trim();
      const force = tokens.includes("--force");
      return path.length === 0
        ? { kind: "error", name: "brain", why: "bad-args" }
        : { kind: "dispatch", name: "brain", args: { path, force } };
    }
    case "patrol": {
      const places = (tokens[1] ?? "").split(",").filter((place) => place.length > 0);
      return { kind: "dispatch", name: "patrol", args: { places, minutes: tokens[2] ? Number(tokens[2]) : 3 } };
    }
    case "wander": {
      if (!NPC_MODE) return { kind: "error", name: "wander", why: "not-npc" };
      const minutes = tokens[1] === undefined ? undefined : Number(tokens[1]);
      if (minutes !== undefined && (!Number.isFinite(minutes) || minutes < 0.5 || minutes > 24 * 60)) {
        return { kind: "error", name: "wander", why: "bad-args" };
      }
      return { kind: "dispatch", name: "wander", args: { ...(minutes !== undefined ? { minutes } : {}) } };
    }
    case "retrieve": {
      let pickup = tokens[1] ?? "";
      if (pickup === "@outside-ammo") {
        const id = outsideAmmo(world);
        if (!id) return { kind: "error", name: "retrieve", why: "no-outside-ammo" };
        pickup = id;
      }
      const place = tokens[2]?.replace(/^@/, "");
      return { kind: "dispatch", name: "retrieve", args: { pickup, ...(place ? { place } : {}) } };
    }
    case "projectile": {
      const args: Record<string, unknown> = {};
      if (tokens[1]) args.bands = tokens[1].split(",").map(Number);
      if (tokens[2]) args.throws = Number(tokens[2]);
      if (tokens[3]) args.seconds = Number(tokens[3]);
      return { kind: "dispatch", name: "projectile", args };
    }
    default:
      return { kind: "unknown" };
  }
}

// --- modes ----------------------------------------------------------------
function printMenu(): void {
  record(`MENU question tests=${TRIALS.length} suite=1`);
  for (const t of TRIALS) {
    record(`MENU test id=${t.id} title="${t.title}" timeout=${Math.round(t.timeoutMs / 1000)}s${t.negative ? ` negative=${t.negative}` : ""}`);
  }
  record(`MENU suite id=suite title="the whole suite: ${PASSES} passes of the ${PASS_TRIALS.length} positives + both controls" hosts=${PASS_TRIALS.length * PASSES + TRIALS.filter((t) => t.negative).length}`);
}

// --- suite ----------------------------------------------------------------
async function main(): Promise<void> {
  if (MODE === "none") {
    console.error(USAGE);
    process.exit(2);
  }
  mkdirSync(LOG_DIR, { recursive: true });
  // Validate the surface name before `--list` too: a retired or bad flag never
  // gets to print a menu, start a host, or open a seat.
  if (SURFACE_NAME !== "proto") {
    console.error(USAGE);
    abortSuite(2, retiredSurface(SURFACE_NAME) ?? `unknown surface: ${SURFACE_NAME} (${SURFACE_USAGE})`);
  }
  if (!Number.isInteger(SEATS) || SEATS < 1 || SEATS > 16) {
    console.error(USAGE);
    abortSuite(2, `--seats must be an integer 1..16 (got ${args.get("seats") ?? "?"})`);
  }
  if (NPC_MODE && NPC_TOKEN.length === 0) {
    abortSuite(2, "--npc needs the bot token: ARENA_NPC_TOKEN_FILE or ~/.config/ce-arena/npc-token.pem / plan/dsh-tasks/logs/npc-token.pem");
  }
  if (MODE === "list") {
    printMenu();
    process.exit(0);
  }
  if (MODE === "test" && !TEST_ID) abortSuite(2, "--test needs a test id");
  if (MODE === "test" && !TRIALS.some((t) => t.id === TEST_ID)) abortSuite(2, `unknown test id: ${TEST_ID} (see --list)`);
  // `--goto-at` is one ad-hoc trial: it owns no table row and no menu entry.
  // The guard tests GOTO_AT itself, not MODE: `--test` outranks `--goto-at` in
  // the mode order, so a MODE === "goto" check would miss the conflict.
  const gotoConflict = GOTO_AT.length > 0 && (args.has("test") || args.has("suite") || args.has("shell"));
  if (gotoConflict) {
    console.error(USAGE);
    abortSuite(2, "--goto-at is one trial; it conflicts with --test/--suite/--shell");
  }
  if (args.has("shell") && (args.has("test") || args.has("suite"))) {
    console.error(USAGE);
    abortSuite(2, "--shell is one session; it conflicts with --test/--suite");
  }
  let gx = Number.NaN;
  let gy = Number.NaN;
  let gz = Number.NaN;
  if (MODE === "goto") {
    const parts = GOTO_AT.split(",");
    if (parts.length !== 3 || parts.some((p) => p.trim() === "")) {
      console.error(USAGE);
      abortSuite(2, "--goto-at needs x,y,z (three numbers; y is ignored)");
    }
    [gx, gy, gz] = parts.map(Number) as [number, number, number];
    if (![gx, gy, gz].every(Number.isFinite)) {
      console.error(USAGE);
      abortSuite(2, "--goto-at needs x,y,z (three numbers; y is ignored)");
    }
  }
  if (!existsSync("package.json") || !existsSync(TRIALS_FILE)) abortSuite(2, "not the repo root");
  // Load the selected command module lazily; the menu never needs it and the
  // module is a flag choice, independent of the plumbing tree.
  const { path: surfacePath, mod: surfaceMod } = await loadSurface(SURFACE_NAME);
  selectedSurface = surfaceMod;
  if (!existsSync(surfacePath)) abortSuite(2, `surface missing: ${surfacePath}`);
  // Surface guard (D16): the harness must never import src/commands.ts.
  const surfaceHash = sha256File(surfacePath);
  const ownSrc = readFileSync("packages/bot-client/probe/command-suite.ts", "utf8");
  if (/from\s+["']\.\.\/src\/commands\.ts["']/.test(ownSrc)) abortSuite(2, "surface guard: this harness imports src/commands.ts");
  if (MODE === "goto") {
    record(`MENU choice=goto-at mode=goto x=${gx} y=${gy} z=${gz} y_ignored=1 command="${process.argv.slice(2).join(" ")}"`);
  } else {
    record(`MENU choice=${MODE === "test" ? TEST_ID : MODE === "shell" ? "shell" : "suite"} mode=${MODE} command="${process.argv.slice(2).join(" ")}"`);
  }
  record(`SURFACE file=${surfacePath} sha256=${surfaceHash} surface=${SURFACE_NAME}`);
  if (!ATTACH) {
    if (await portAnswers(PORT)) {
      // The operator runs this host: adopt it, never build, spawn, or kill it.
      ATTACH = URL;
      BUILD = false;
      record(`HOST adopt port=${PORT} url=${URL} (already answering; not spawned or killed)`);
    } else {
      if (process.env.ARENA_AUTH !== "required") abortSuite(2, "ARENA_AUTH !== required");
      if (!VERIFY_KEY || !existsSync(VERIFY_KEY.replace(/^~\//, `${homedir()}/`))) abortSuite(2, `ARENA_VERIFY_KEY_FILE missing: ${VERIFY_KEY}`);
    }
  }
  record(ATTACH ? `HOST attach url=${ATTACH} owner=operator (suite does not spawn or kill it)` : `HOST mode=spawn port=${PORT}`);
  record(`SUITE trials=${TRIALS.length} hash=${TRIALS_HASH.slice(0, 12)} node=${process.version}`);

  const id = buildIdentity();
  if (!ATTACH && !existsSync("dist/server/main.js")) abortSuite(2, "no dist/server/main.js after the build");
  record(`BUILD head=${id.head.slice(0, 12)} dist=${id.dist} server=${id.server} dirty=[${id.status.split("\n").filter(Boolean).join(" | ")}]`);
  const buildBlock = [
    `# ${LABEL ?? (MODE === "goto" ? "168" : "158")} ${MODE} run ${STAMP}`,
    "",
    `- head: \`${id.head}\``,
    `- dirty: \`${id.status.split("\n").filter(Boolean).join("; ") || "clean"}\``,
    `- dist/server/main.js: \`${id.dist}\``,
    `- bot bundle: \`${id.bot}\``,
    `- trials: \`${TRIALS_FILE}\` sha256 \`${TRIALS_HASH}\``,
    `- surface: \`${surfacePath}\` sha256 \`${surfaceHash}\` surface \`${SURFACE_NAME}\``,
    `- mode: ${MODE}${MODE === "test" ? ` test: ${TEST_ID}` : MODE === "goto" ? ` goto-at: ${GOTO_AT}` : ` passes: ${PASSES}`}; host: ${ATTACH ? `attached ${ATTACH}` : `spawned port ${PORT}`}; auth: required; token role: qa; samples: ${SAMPLE_MS}ms`,
    "",
  ].join("\n");

  // --- shell: held-open seats, one host, one prompt -------------------------
  if (MODE === "shell") {
    const tree = process.env.BOT_CLIENT_TREE === "proto" ? "proto" : "src";
    const shownPort = ATTACH ? new globalThis.URL(URL).port || String(PORT) : String(PORT);
    let host: HostHandle | undefined;
    if (!ATTACH) {
      record(`HOST spawn shell port=${PORT}`);
      host = startHost(PORT, "shell", `${LOG_DIR}/171-host-shell-${STAMP}.log`);
      const spawnAt = Date.now();
      await host.ready;
      record(`HOST ready shell ms=${Date.now() - spawnAt}`);
    } else {
      record(`HOST attach url=${URL} owner=operator (suite does not spawn or kill it)`);
    }
    const TEAM = teamForShell();
    if (TEAM_PATH.length > 0 && TEAM === undefined) {
      await finish("bad-team", 2);
      return;
    }
    const MATCH_MEMBERS: TeamMember[] = [];
    const MATCH_MEMBER_TEAMS: TeamFile[] = [];
    for (const team of MATCH_TEAMS) for (const member of team.members) { MATCH_MEMBERS.push(member); MATCH_MEMBER_TEAMS.push(team); }
    const MATCH_TOTAL = MATCH_MEMBERS.length;
    const MATCH_CAP = MATCH_TEAMS.length > 0 ? Math.max(1, Math.min(Number(args.get("match-seats") ?? 0) || MATCH_TOTAL, MATCH_TOTAL)) : 0;
    // 507: --npc alone is the 8-NPC control; --teams a,b alone is the 486
    // 8-soldier control; --npc --teams a,b is the combined 16-seat shell.
    const NPC_SEATS = NPC_MODE ? SEATS : 0;
    const SOLDIER_SEATS = NPC_MODE
      ? (MATCH_TEAMS.length > 0 ? MATCH_CAP : TEAM !== undefined ? TEAM.members.length : 0)
      : 0;
    const SEATS_OPEN = NPC_MODE
      ? NPC_SEATS + SOLDIER_SEATS
      : (MATCH_TEAMS.length > 0 ? MATCH_CAP : SEATS);
    record(`SHELL start host=${ATTACH ? "attach" : "spawn"} port=${shownPort} seats=${SEATS_OPEN} surface=${SURFACE_NAME} tree=${tree}${TEAM ? ` team=${TEAM.id}` : ""}${MATCH_TEAMS.length > 0 ? ` match=${MATCH_TEAMS.map((t) => t.id).join(",")}` : ""}${NPC_MODE ? ` npc=${NPC_SEATS} soldier=${SOLDIER_SEATS}` : ""}`);
    const NPC_SPECS = NPC_MODE ? npcSeatSpecs(NPC_SEATS) : [];
    if (NPC_MODE) record(`SHELL npc-specs=${NPC_SPECS.length} expected=${NPC_SEATS} soldier=${SOLDIER_SEATS} token=${NPC_TOKEN_FILE}`);
    if (!SURFACE_EXPLICIT) record(`SHELL surface=${SURFACE_NAME} (default and only surface; the probe copy is retired, 244)`);
    // 512: the 8 command hosts are 8 child processes (the 506 probe's 8-child
    // shape). A worker owns one seat's socket, world, command host and samplers;
    // the parent shell multiplexes its rows and state. This takes the 8 hosts'
    // synchronous nav/DAG/plan work off the single parent event loop.
    type WorkerBrainSpec = { file?: string; role?: string; risk?: string };
    type WorkerCrate = {
      id: string;
      kind: string;
      place?: string;
      minX: number;
      maxX: number;
      minY?: number;
      minZ: number;
      maxZ: number;
    };
    type WorkerOutside = { minX: number; maxX: number; minZ: number; maxZ: number };
    type WorkerState = {
      selfId?: number;
      self?: { id: number; x: number; y: number; z: number; yaw: number };
      place: string;
      hp: number;
      dead: boolean;
      team?: string;
      hasTeamOf: boolean;
      weapon: string;
      ammo: number;
      players: number[];
      others: Array<{ id: number; x: number; y: number; z: number }>;
      busyName?: string;
      wish: { x: number; z: number; yaw: number };
      seq: number;
      follow: string;
      collisions: number;
      pens: number;
      phases: string;
      crates: WorkerCrate[];
      outside?: WorkerOutside;
    };
    type WorkerConfig = {
      index: number;
      url: string;
      token: string;
      name: string;
      role: "bot" | "qa";
      seat?: number;
      team?: string;
      model?: string;
      npcSeat: boolean;
      npcMode: boolean;
      observe: boolean;
      brain?: WorkerBrainSpec;
      altBrains: Record<string, WorkerBrainSpec>;
      fileTeam?: string;
      memberRow?: string;
      t0: number;
    };
    type WorkerRow = { type: "row"; fileOnly?: boolean; line: string };
    type WorkerResult = { type: "result"; id: string; state?: Partial<WorkerState> };
    type WorkerMessage =
      | WorkerRow
      | WorkerResult
      | { type: "state"; state: Partial<WorkerState> }
      | { type: "hello"; state: WorkerState; crates: WorkerCrate[]; outside?: WorkerOutside }
      | { type: "failed"; why?: string }
      | { type: "closed" };
    type Seat = {
      index: number;
      worker: ChildProcess;
      state: WorkerState;
      world: BotSession["world"];
      name: string;
      closed: boolean;
      wish: { x: number; z: number; yaw: number };
      /** 407: per-seat count of every sendInput wrapper call (the probe's seq). */
      sendSeq: number;
      ready: Promise<void>;
    };
    const seats = new Map<number, Seat>();
    const emptyState = (): WorkerState => ({
      selfId: undefined,
      self: undefined,
      place: "",
      hp: 0,
      dead: false,
      team: undefined,
      hasTeamOf: false,
      weapon: "",
      ammo: 0,
      players: [],
      others: [],
      busyName: undefined,
      wish: { x: 0, z: 0, yaw: 0 },
      seq: 0,
      follow: "-",
      collisions: 0,
      pens: 0,
      phases: "-",
      crates: [],
      outside: undefined,
    });
    /** The parent-side read view over a worker's last state (the shell's world reads). */
    const mirrorWorld = (seat: Seat): BotSession["world"] => {
      const s = seat.state;
      const w: Record<string, unknown> = {
        self: () => s.self,
        others: () => s.others,
        healthOf: (id: number) => (s.selfId !== undefined && id === s.selfId ? { hp: s.hp, dead: s.dead } : undefined),
        weapon: () => s.weapon,
        ammo: () => s.ammo,
        playerIds: () => s.players,
        placeOf: () => (s.place.length > 0 ? { id: s.place, kind: "place" } : undefined),
        pickupPlacements: () => s.crates,
        sceneGraph: () => ({ placeById: new Map([["outside", { bounds: s.outside }]]) }),
      };
      // 512: the mirror is built once, before the worker's hello state arrives;
      // teamOf must exist up front and read the live state (the old conditional
      // left it undefined forever because emptyState.hasTeamOf starts false).
      w.teamOf = (id: number) => (s.hasTeamOf && s.selfId !== undefined && id === s.selfId ? s.team : undefined);
      return w as unknown as BotSession["world"];
    };
    const pending = new Set<Promise<unknown>>();
    /** Parent-side dispatch ids, resolved by the worker's `result` message. */
    const pendingDispatch = new Map<string, () => void>();
    const sendWorker = (seat: Seat, msg: unknown): void => {
      try {
        if (seat.worker.connected) seat.worker.send(msg as Parameters<ChildProcess["send"]>[0]);
      } catch {
        // the worker exited; its close handler resolves the pending rows
      }
    };
    /** Abort the seat's running command and stop its pawn where it stands. */
    const haltSeat = (seat: Seat): void => {
      sendWorker(seat, { type: "abort" });
    };
    const logCollisionCounts = (): void => {
      for (const seat of seats.values()) {
        const s = seat.state;
        record(`SHELL collisions seat=${seat.index} count=${s.collisions} pen=${s.pens} phases=${s.phases || "-"}`);
      }
    };
    let done = false;
    let closing = false;
    let rl: ReturnType<typeof createInterface> | undefined;
    const finish = async (reason: string, code: number, drain = false): Promise<void> => {
      if (done || closing) return;
      closing = true;
      // q/eof drain in-flight commands so a scripted pass prints its results;
      // ctrl-c, a closed seat and host death abort immediately.
      if (drain && pending.size > 0) {
        await Promise.race([Promise.allSettled([...pending]), sleep(15_000)]);
      }
      done = true;
      shellPrint = undefined;
      shellShutdown = undefined;
      record(`SHELL exit reason=${reason} code=${code}`);
      logCollisionCounts();
      for (const seat of seats.values()) haltSeat(seat);
      try {
        rl?.close();
      } catch {
        // already closed
      }
      for (const seat of seats.values()) {
        record(`SESSION close seat=${seat.index}`);
        sendWorker(seat, { type: "shutdown" });
      }
      // profiling-only worker shutdown grace (the 514 helper sets this)
      await sleep(Number(process.env.CE_WORKER_SHUTDOWN_MS ?? 400));
      for (const worker of [...activeWorkers]) {
        if (worker.exitCode === null) {
          try {
            worker.kill();
          } catch {
            // already gone
          }
        }
      }
      await sleep(50);
      if (host) {
        const kill = await stopHost(host);
        record(`HOST kill pid=${host.child.pid} exit=${kill.exit} free_ms=${kill.free_ms}${kill.freed ? "" : " NOT-FREE"}`);
      } else {
        record(`HOST leave url=${URL} (operator-owned, not touched)`);
      }
      process.exit(code);
    };
    shellShutdown = (reason, code) => {
      void finish(reason, code);
    };
    let seatClosed: (index: number) => void = () => {};
    seatClosed = (index: number) => {
      if (done || closing) return;
      const seat = seats.get(index);
      if (!seat || seat.closed) return;
      seat.closed = true;
      record(`SHELL seat ${index} closed`);
      seats.delete(index);
      try {
        seat.worker.kill();
      } catch {
        // already gone
      }
      if (seats.size === 0 && !done) void finish("session-closed", 1);
    };
    const workerBrainSpec = (member: TeamMember): WorkerBrainSpec => ({
      ...(member.brain.path !== undefined ? { file: member.brain.path } : {}),
      ...(member.brain.role !== undefined ? { role: member.brain.role } : {}),
      ...(member.brain.risk !== undefined ? { risk: member.brain.risk } : {}),
    });
    const spawnSeatWorker = (index: number, config: WorkerConfig): Seat => {
      const child = spawn(process.execPath, [
        "--import", "./scripts/probe-register.mjs",
        fileURLToPath(import.meta.url),
        "--seat-worker", String(index),
        ...(NPC_MODE ? ["--npc"] : []),
        ...(SURFACE_EXPLICIT ? ["--surface", SURFACE_NAME] : []),
      ], {
        cwd: process.cwd(),
        env: { ...process.env, BOT_CLIENT_TREE: process.env.BOT_CLIENT_TREE ?? "src" },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
      activeWorkers.add(child);
      let resolveReady!: () => void;
      let rejectReady!: (err: Error) => void;
      const ready = new Promise<void>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
      });
      const seat: Seat = {
        index,
        worker: child,
        state: emptyState(),
        world: undefined as unknown as BotSession["world"],
        name: config.name,
        closed: false,
        wish: { x: 0, z: 0, yaw: 0 },
        sendSeq: 0,
        ready,
      };
      seat.world = mirrorWorld(seat);
      let readyResolved = false;
      const applyState = (partial: Partial<WorkerState>): void => {
        Object.assign(seat.state, partial);
        if (partial.wish !== undefined) seat.wish = partial.wish;
        if (partial.seq !== undefined) seat.sendSeq = partial.seq;
      };
      const resolvePending = (): void => {
        for (const [id, resolve] of [...pendingDispatch]) {
          if (id.startsWith(`p-${index}-`)) {
            pendingDispatch.delete(id);
            resolve();
          }
        }
      };
      child.on("message", (raw: unknown) => {
        const msg = raw as WorkerMessage;
        if (msg.type === "row") {
          if (msg.fileOnly === true) recordFile(msg.line);
          else record(msg.line);
          return;
        }
        if (msg.type === "state") { applyState(msg.state); return; }
        if (msg.type === "hello") {
          applyState(msg.state);
          seat.state.crates = msg.crates;
          seat.state.outside = msg.outside;
          readyResolved = true;
          resolveReady();
          return;
        }
        if (msg.type === "result") {
          if (msg.state !== undefined) applyState(msg.state);
          const resolve = pendingDispatch.get(msg.id);
          if (resolve !== undefined) {
            pendingDispatch.delete(msg.id);
            resolve();
          }
          return;
        }
        if (msg.type === "failed") {
          if (!readyResolved) rejectReady(new Error(msg.why ?? "worker failed"));
          return;
        }
        if (msg.type === "closed") {
          if (!done && !closing) seatClosed(index);
        }
      });
      child.on("error", (err) => {
        if (!readyResolved) rejectReady(err);
        record(`WORKER seat=${index} error=${err.message}`);
      });
      child.on("close", (code) => {
        activeWorkers.delete(child);
        resolvePending();
        if (!readyResolved) rejectReady(new Error(`worker exit=${code ?? "-"}`));
        else if (!seat.closed && !done && !closing) {
          seat.closed = true;
          record(`WORKER seat=${index} exit=${code ?? "-"}`);
          seatClosed(index);
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8").trim();
        if (text.length > 0 && !/ExperimentalWarning|trace-warnings/.test(text)) record(`WORKER seat=${index} stderr ${text}`);
      });
      child.stdout?.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8").trim();
        if (text.length > 0) record(`WORKER seat=${index} stdout ${text}`);
      });
      child.send({ type: "init", config });
      return seat;
    };
    const launching: Seat[] = [];
    for (let i = 1; i <= SEATS_OPEN; i += 1) {
      try {
        // 507: seats 1..NPC_SEATS are the 8 wander NPCs (team npc, npc brain,
        // bot token); the following seats are the 4v4 soldiers (486 teams,
        // team/soldier brains, QA token).
        const npcSeat = NPC_MODE && i <= NPC_SEATS;
        const soldierIndex = NPC_MODE ? i - NPC_SEATS : i;
        const member = npcSeat
          ? undefined
          : MATCH_TEAMS.length > 0
            ? MATCH_MEMBERS[soldierIndex - 1]
            : TEAM === undefined ? undefined : memberAt(TEAM, soldierIndex);
        const npcSpec = npcSeat ? NPC_SPECS.find((spec) => spec.seat === i) : undefined;
        if (npcSeat && npcSpec === undefined) {
          record(`SHELL seat ${i} skipped why=no-npc-spec`);
          continue;
        }
        if (!npcSeat && TEAM !== undefined && member === undefined) {
          record(`SHELL seat ${i} skipped why=no-team-member`);
          continue;
        }
        const memberTeam = npcSeat
          ? undefined
          : MATCH_TEAMS.length > 0
            ? MATCH_MEMBER_TEAMS[soldierIndex - 1]!.id
            : TEAM?.id;
        const memberRow = npcSeat
          ? `SHELL member seat=${i} name=npc:${npcSpec?.name ?? ""} model=npc-default brain=brains/npc-default.json team=${NPC_TEAM}`
          : member === undefined ? undefined
            : `SHELL member seat=${i} name=${member.name} model=${member.model} brain=${member.brain.path !== undefined ? member.brain.path : `role:${String(member.brain.role)}`} team=${memberTeam}`;
        const altBrains: Record<string, WorkerBrainSpec> = {};
        if (!npcSeat && MATCH_TEAMS.length > 0) {
          for (const team of MATCH_TEAMS) {
            const altMember = team.members[0];
            if (altMember !== undefined) altBrains[team.id] = workerBrainSpec(altMember);
          }
        }
        const config: WorkerConfig = {
          index: i,
          url: URL,
          token: npcSeat ? NPC_TOKEN : TOKEN,
          name: npcSeat ? `npc:${npcSpec?.name ?? i}` : (member?.name ?? `${NAME}-${i}`),
          role: npcSeat ? "bot" : "qa",
          ...(npcSeat
            ? { seat: i, team: NPC_TEAM, model: "npc-default" }
            : member !== undefined ? { model: member.model } : {}),
          npcSeat,
          npcMode: NPC_MODE,
          observe: NPC_MODE,
          ...(npcSeat || member === undefined ? {} : { brain: workerBrainSpec(member) }),
          altBrains,
          ...(memberTeam !== undefined ? { fileTeam: memberTeam } : {}),
          ...(memberRow !== undefined ? { memberRow } : {}),
          t0,
        };
        launching.push(spawnSeatWorker(i, config));
      } catch (err) {
        record(`SHELL seat ${i} failed why=${err instanceof Error ? err.message : String(err)}`);
      }
    }
    for (const seat of launching) {
      try {
        await seat.ready;
        seats.set(seat.index, seat);
      } catch (err) {
        record(`SHELL seat ${seat.index} failed why=${err instanceof Error ? err.message : String(err)}`);
        try {
          seat.worker.kill();
        } catch {
          // already gone
        }
      }
    }
    if (seats.size === 0) {
      await finish("no-seats", 2);
      return;
    }
    const first = [...seats.values()][0]!;
    const selfs = [...seats.values()].map((seat) => seat.state.selfId ?? "?");
    const playerIds = first.state.players;
    const operatorId = playerIds.find((id) => !selfs.includes(id));
    record(`SHELL seats=[${[...seats.keys()].join(",")}] selfs=[${selfs.join(",")}] players=[${playerIds.join(",")}] operator=${operatorId ?? "-"}`);
    for (const seat of seats.values()) {
      record(`SHELL team-seat=${seat.index} self=${seat.state.selfId ?? "?"} team=${seat.state.team ?? "-"}`);
    }
    const terminal = process.stdin.isTTY === true;
    rl = createInterface({ input: process.stdin, output: process.stdout, terminal });
    if (terminal) rl.setPrompt("bot> ");
    // One console write can land long after the prompt (a result, a status row);
    // the record hook re-prompts on the next tick, coalesced per burst. Only on a
    // TTY: a piped stdin run keeps its console clean (no `> ` from readline).
    if (terminal) {
      // Async rows must not garble a command being typed (the operator's
      // "team b stop" -> "m b stoptea"): clear the line, print, redraw the
      // prompt AND the in-progress buffer. Paused around the write so keys
      // typed during it are not spliced into the row.
      shellPrint = (row: string): void => {
        if (done || closing || rl === undefined) {
          process.stdout.write(`${row}\n`);
          return;
        }
        const partial = rl.line.length > 0;
        if (partial) rl.pause();
        process.stdout.write(`\r\x1b[2K${row}\n`);
        rl.prompt(partial);
        if (partial) rl.resume();
      };
    }
    let cmdNo = 0;
    /** The `goto-at x,y,z` target of a team line, for the 4 Hz `TEAM` sampler. */
    const teamTarget = (text: string): { x: number; z: number } | undefined => {
      const parts = text.split(/\s+/);
      const verb = (parts[0] ?? "").toLowerCase();
      if (verb !== "goto-at" && verb !== "gotoat") return undefined;
      const pair = (parts[1] ?? "").split(",");
      const x = Number(pair[0]);
      // 227: the order is `x,y,z` (the shell and the handler take z from the
      // third slot; y is ignored). A two-number `x,z` still works. The old
      // x,pair[1] read measured every TEAM row to z=0, not the goal (225/17:41
      // d=33.0/10.3 were distances to (-6.15,0), not (-6.15,9.36)).
      const z = Number(pair.length >= 3 ? pair[2] : pair[1]);
      return Number.isFinite(x) && Number.isFinite(z) ? { x, z } : undefined;
    };
    /**
     * The one numeric-seat dispatch path: parse the verb+args and run it on one
     * seat. The numeric branch and `team` both call it, so a team line produces
     * exactly the per-seat records a hand-typed `<seat> <verb>` does.
     * @post `shown` is the command text for the unknown-verb record (numeric
     *       keeps its full `1 foo` line).
     */
    const dispatchTo = (seat: Seat, text: string, shown = text, opts?: { claim?: "goal" | "advisory"; operatorId?: number }): Promise<void> | undefined => {
      if (seat.closed) return;
      const id = `p-${seat.index}-${++cmdNo}`;
      const promise = new Promise<void>((resolve) => {
        pendingDispatch.set(id, resolve);
        sendWorker(seat, { type: "dispatch", id, text, shown, opts: { ...opts, operatorId } });
      });
      pending.add(promise);
      void promise.finally(() => pending.delete(promise));
      return promise;
    };
    // 407: 10 Hz arm-window trace for the b team (all eight for context), from
    // the `team b arm` order through 5 s after the arm finish, then 1 Hz until
    // the team-b reload order or 30 s. The b seats also record other pawns within
    // 2 m (the host/crowd class check); every sendInput is traced separately by
    // the seat wrapper above. Telemetry only.
    let armTraceTimer: NodeJS.Timeout | undefined;
    let armTraceTicks = 0;
    const stopArmTrace = (): void => {
      if (armTraceTimer === undefined) return;
      clearInterval(armTraceTimer);
      armTraceTimer = undefined;
      recordFile("ARMTRACE end");
    };
    const startArmTrace = (members: Seat[]): void => {
      if (armTraceTimer !== undefined) return;
      const bSeats = new Set(members.map((seat) => seat.index));
      armTraceTicks = 0;
      const sample = (phase: string): void => {
        const rows = [...seats.values()].map((seat) => {
          const me = seat.state.self;
          if (!me) return `seat=${seat.index} self=?`;
          const others = bSeats.has(seat.index)
            ? seat.state.others
              .filter((row) => Math.hypot(row.x - me.x, row.z - me.z) <= 2)
              .map((row) => `${row.id}@${row.x.toFixed(2)},${row.z.toFixed(2)}`)
              .join("|")
            : "";
          return `seat=${seat.index} self=${me.id} team=${seat.state.team ?? "-"} pos=${me.x.toFixed(2)},${me.y.toFixed(2)},${me.z.toFixed(2)} yaw=${me.yaw.toFixed(2)} wish=${seat.wish.x.toFixed(2)},${seat.wish.z.toFixed(2)} seq=${seat.sendSeq} task=${seat.state.busyName ?? "-"} follow=${seat.state.follow ?? "-"}${others.length > 0 ? ` others=${others}` : ""}`;
        });
        recordFile(`ARMTRACE phase=${phase} ${rows.join(" | ")}`);
      };
      sample("10hz");
      armTraceTimer = setInterval(() => {
        armTraceTicks += 1;
        const elapsed = armTraceTicks * 0.1;
        if (elapsed > 30) {
          stopArmTrace();
          return;
        }
        if (elapsed <= 16) sample("10hz");
        else if (armTraceTicks % 10 === 0) sample("1hz");
      }, 100);
      armTraceTimer.unref?.();
    };
    const handle = (raw: string): void => {
      if (done || closing) return;
      const line = raw.trim();
      if (line.length === 0) {
        // No record row, so no queued reprompt: a blank Enter must not eat the prompt.
        if (terminal) rl?.prompt();
        return;
      }
      const tokens = line.split(/\s+/);
      const verb = (tokens[0] ?? "").toLowerCase();
      const numeric = /^\d+$/.test(tokens[0] ?? "");
      const seatIndex = numeric ? Number(tokens[0]) : null;
      if (!numeric) {
        record(`SHELL line="${line}" seat=-`);
        if (verb === "q" || verb === "quit" || verb === "exit") {
          void finish("q", 0, true);
          return;
        }
        if (verb === "help") {
          for (const row of SHELL_HELP.filter((line) => NPC_MODE || !line.includes("wander"))) record(`SHELL help ${row}`);
          record("SHELL help shadowed: reload (legacy: legacy reload)");
          return;
        }
        if (verb === "seats") {
          const now = [...seats.values()].map((seat) => seat.world.self()?.id ?? "?");
          record(`SHELL seats=[${[...seats.keys()].join(",")}] selfs=[${now.join(",")}] players=[${[...first.world.playerIds()].join(",")}]`);
          return;
        }
        if (verb === "team") {
          const teamId = tokens[1] ?? "";
          const rest = tokens.slice(2).join(" ");
          if (teamId.length === 0 || rest.length === 0) {
            record("SHELL rejected team why=usage");
            record("SHELL team usage: team <id> <verb> [args]");
            return;
          }
          const teamOf = (seat: Seat): string | undefined =>
            (seat.world as { teamOf?: (id: number) => string | undefined }).teamOf?.(seat.world.self()?.id ?? -1);
          if (![...seats.values()].some((seat) => seat.state.hasTeamOf)) {
            record(`SHELL team=${teamId} why=no-teamof tree=${tree}`);
            return;
          }
          const members = [...seats.values()].filter((seat) => teamOf(seat) === teamId);
          record(`SHELL team=${teamId} seats=[${members.map((seat) => seat.index).join(",")}] count=${members.length}`);
          if (members.length === 0) {
            record(`SHELL rejected team=${teamId} why=no-seat`);
            return;
          }
          const memberVerb = (rest.split(/\s+/)[0] ?? "").toLowerCase();
          if (memberVerb === "help" || memberVerb === "seats" || memberVerb === "q" || memberVerb === "quit" || memberVerb === "exit") {
            record(`SHELL rejected team=${teamId} why=builtin`);
            return;
          }
          if (teamId === "b" && memberVerb === "arm") startArmTrace(members);
          if (teamId === "b" && memberVerb === "reload") stopArmTrace();
          // A team order is advisory (D10): each member acquires and acts; no
          // member waits for another member's goal claim.
          const advisory = { claim: "advisory" as const };
          const promises: Promise<void>[] = [];
          for (const seat of members) {
            const p = dispatchTo(seat, rest, `team ${teamId} ${rest}`, advisory);
            if (p) promises.push(p);
          }
          const target = teamTarget(rest);
          if (target && promises.length > 0) {
            const started = Date.now();
            const timer = setInterval(() => {
              const rows = members
                .map((seat) => {
                  const me = seat.world.self();
                  const d = me ? Math.hypot(me.x - target.x, me.z - target.z) : Infinity;
                  return `seat=${seat.index} d=${Number.isFinite(d) ? d.toFixed(1) : "?"}`;
                })
                .join(" ");
              // File-only: the 4 Hz team sampler spammed the shell console.
              recordFile(`TEAM t=${((Date.now() - started) / 1000).toFixed(1)}s ${rows}`);
            }, 250);
            timer.unref?.();
            void Promise.allSettled(promises).then(() => clearInterval(timer));
          }
          return;
        }
        if (verb === "status") {
          const wanted = tokens[1] !== undefined ? Number(tokens[1]) : undefined;
          void (async () => {
            // Direct race (not a helper) so this continuation is queued ahead of
            // the q/eof finish on the same pending set.
            if (pending.size > 0) await Promise.race([Promise.allSettled([...pending]), sleep(10_000)]);
            if (done) return;
            for (const seat of seats.values()) {
              if (wanted !== undefined && seat.index !== wanted) continue;
              sendWorker(seat, { type: "status" });
            }
            logCollisionCounts();
          })();
          return;
        }
        if (verb === "abort" || verb === "stop") {
          const arg = (tokens[1] ?? "").toLowerCase();
          if (arg === "all") {
            for (const seat of seats.values()) haltSeat(seat);
            record(`SHELL ${verb} seat=all`);
          } else {
            const index = Number(arg);
            const seat = seats.get(index);
            if (seat) {
              haltSeat(seat);
              record(`SHELL ${verb} seat=${index}`);
            } else {
              record(`SHELL unknown cmd="${line}"`);
            }
          }
          return;
        }
        record(`SHELL rejected seat=- why=no-seat`);
        record(`SHELL unknown cmd="${line}" (commands need a seat id: ${[...seats.keys()].join(",")})`);
        return;
      }
      record(`SHELL line="${line}" seat=${seatIndex}`);
      const target = seats.get(seatIndex!);
      if (!target) {
        record(`SHELL rejected seat=${seatIndex} why=no-seat`);
        record(`SHELL unknown seat=${seatIndex} cmd="${line}" (seats ${[...seats.keys()].join(",")})`);
        return;
      }
      const sub = (tokens[1] ?? "").toLowerCase();
      if (sub === "abort" || sub === "stop") {
        haltSeat(target);
        record(`SHELL ${sub} seat=${seatIndex}`);
        return;
      }
      dispatchTo(target, tokens.slice(1).join(" "), line);
    };
    // 304: the two-team match. The seats are open with the members' models/brains;
    // the prologue arms every seat, the 302 hunt runs the match, and the winner is
    // the team still standing at the elimination or the timer cap.
    // 507: --npc --teams a,b is the combined shell where the operator issues
    // `team npc wander` and the 486 `team a arm`/`team a hunt`; the 486 auto
    // match is the --teams control without --npc. The npc shell must not run the
    // auto match (it was arming/hunting the 8 NPCs and reading no shell input).
    if (MATCH_TEAMS.length === 2 && !NPC_MODE) {
      void (async () => {
        const ta = MATCH_TEAMS[0]!;
        const tb = MATCH_TEAMS[1]!;
        // The host roster is the truth for a seat's team: a 7-seat match on 3 a-pads
        // + 4 b-pads seats the 4th file member on a b pad, so file order alone
        // mislabels the result rows (304-form2: seat 4 file=a roster=b).
        const rosterTeamOf = (seat: Seat): string | undefined => {
          const self = seat.world.self();
          return self ? (seat.world as { teamOf?: (id: number) => string | undefined }).teamOf?.(self.id) : undefined;
        };
        const teamOfSeat = (index: number): TeamFile => {
          const fileTeam = MATCH_MEMBER_TEAMS[index - 1] ?? (index <= ta.members.length ? ta : tb);
          const seat = seats.get(index);
          const roster = seat === undefined ? undefined : rosterTeamOf(seat);
          return [ta, tb].find((team) => team.id === roster) ?? fileTeam;
        };
        const aliveOf = (team: TeamFile): number => [...seats.values()]
          .filter((seat) => teamOfSeat(seat.index) === team && seat.world.healthOf(seat.world.self()?.id ?? -1)?.dead !== true).length;
        const started = Date.now();
        const seated = [...seats.values()];
        record(`MATCH start teams=${ta.id},${tb.id} a=${seated.filter((seat) => teamOfSeat(seat.index) === ta).length} b=${seated.filter((seat) => teamOfSeat(seat.index) === tb).length} seats=${seats.size} cap=${MATCH_CAP}/${MATCH_TOTAL}`);
        const mapMismatch = seated
          .map((seat) => ({ index: seat.index, file: MATCH_MEMBER_TEAMS[seat.index - 1]?.id, roster: rosterTeamOf(seat) }))
          .filter((row) => row.roster !== undefined && row.file !== row.roster);
        if (mapMismatch.length > 0) {
          record(`MATCH team-map ${mapMismatch.map((row) => `seat=${row.index} file=${row.file} roster=${row.roster}`).join(" ")} (the roster wins the rows)`);
        }
        // 304: per-seat arm→reload pairs, staggered, so a seat's reload is issued as
        // soon as its own arm ends (the earlier two-global-phases order waited for
        // every arm behind the door queue before any reload was dispatched).
        // 307: each seat walks to its staging slot as soon as its own arm+reload
        // finishes — the team-wide barrier left the lead idling in a hall corner
        // for ~39 s while the slowest seat armed (307-match6), and the door only
        // opened after that.
        const LINEUP: Record<string, { x: number; z: number }> = {
          a: { x: -15.94, z: 29.54 },
          b: { x: 42.35, z: -19.57 },
        };
        record(`MATCH lineup a=${LINEUP.a!.x.toFixed(2)},${LINEUP.a!.z.toFixed(2)} b=${LINEUP.b!.x.toFixed(2)},${LINEUP.b!.z.toFixed(2)}`);
        const slots = new Map<number, { x: number; z: number }>();
        const slotFor = (seat: Seat): { x: number; z: number } => {
          const team = teamOfSeat(seat.index);
          const mates = [...seats.values()].filter((row) => teamOfSeat(row.index) === team);
          const indexInTeam = mates.findIndex((row) => row.index === seat.index);
          const line = LINEUP[team.id] ?? { x: 0.9, z: 0.9 };
          return { x: line.x, z: line.z + (indexInTeam - (mates.length - 1) / 2) * 1.6 };
        };
        // 310: pin a DISTINCT crate per seat. Seven seats racing for the same two
        // hall crates ended `not-armed(...code0)` and aborted the match (310-detector);
        // the round-robin gives each seat its own id, and the handler tries the pin
        // first before falling back to the free pool.
        // 314: the weapon id is opaque — only the location matters (the operator).
        // Every weapon placement is a crate; no id-shape filtering at all.
        // 512: the workers publish the crate list with each crate's place (the
        // parent no longer reads the host's pickup placements itself).
        const crates0 = first.state.crates;
        const weaponCrates = crates0.filter((row) => row.kind === "weapon").map((row) => row.id);
        const ammoCrates = crates0.filter((row) => row.kind === "ammo").map((row) => row.id);
        const pinnedArm = new Map<number, string>();
        const pinnedAmmo = new Map<number, string>();
        const cratePlace = new Map(crates0.map((row) => [row.id, row.place ?? ""]));
        // Hall-aware round-robin: a seat's pin must be in its own hall or the
        // prologue walks it into the other building (the stray-seat class).
        const usedArm = new Set<string>();
        const usedAmmo = new Set<string>();
        for (const seat of [...seats.values()].sort((l, r) => l.index - r.index)) {
          const me = seat.world.self();
          const here = me === undefined ? undefined : seat.world.placeOf(me)?.id;
          const pick = (ids: string[], used: Set<string>): string | undefined => {
            if (ids.length === 0) return undefined;
            const local = here === undefined ? [] : ids.filter((id) => cratePlace.get(id) === here);
            // 312: a hall with fewer crates than its seats must not duplicate a pin
            // (312-cover2: seat 4 shared seat 1's `…-1-2` and both seat 3/4 ended
            // weaponless). Prefer a free local, then a free crate anywhere, and
            // duplicate only when the whole supply is allocated.
            // 314: hall-locked pins — a seat never gets a crate from the other
            // building (team a ran to team b to steal weapons). If the hall has
            // no free crate, no pin; the arm handler arms from the hall or fails.
            const free = local.find((id) => !used.has(id)) ?? local[0];
            if (free === undefined) return undefined;
            used.add(free);
            return free;
          };
          const weapon = pick(weaponCrates, usedArm);
          const ammo = pick(ammoCrates, usedAmmo);
          if (weapon !== undefined) pinnedArm.set(seat.index, weapon);
          if (ammo !== undefined) pinnedAmmo.set(seat.index, ammo);
        }
        record(`MATCH crates weapon=${weaponCrates.length} ammo=${ammoCrates.length} pins=${[...pinnedArm.entries()].map(([i, id]) => `${i}:${id}`).join(",") || "-"}`);
        const prologue: Promise<void>[] = [];
        for (const seat of [...seats.values()].sort((l, r) => l.index - r.index)) {
          const pair = (async (): Promise<void> => {
            // 307: the match prologue is a team order — advisory claims acquire
            // without waiting on the shared goal claim (seven seats queued on it
            // for 100 s and still ended weaponless, 307-match8).
            // 320: NO pins. The shell proves the unpinned `arm` works — the handler
            // ranks availableProps by route and takes the first crate that plans.
            // The pin handed a seat a crate whose exact pickup cell the planner
            // rejects (code2) while the reachable one was pinned to another seat.
            await dispatchTo(seat, "arm", `match arm seat=${seat.index}`, { claim: "advisory" });
            await sleep(200);
            await dispatchTo(seat, "reload", `match reload seat=${seat.index}`, { claim: "advisory" });
            // 307: staging is per seat — the lead leaves the hall at once and
            // 314: staging happens after the arm-check/retry (below), when every
            // seat is idle — a retry mid-walk was rejected `busy`.
          })();
          prologue.push(pair);
          await sleep(400);
        }
        // A prologue stuck on a door queue or a gone crate must abort early.
        await Promise.race([Promise.allSettled(prologue), sleep(180_000)]);
        const armRows = [...seats.values()].map((seat) => `seat=${seat.index} team=${teamOfSeat(seat.index).id} weapon=${seat.world.weapon() ?? "-"} ammo=${seat.world.ammo()}`);
        record(`MATCH arm-check ${armRows.join(" ")}`);
        let unloaded = [...seats.values()].filter((seat) => (seat.world.weapon() ?? "") === "" || seat.world.ammo() <= 0);
        if (unloaded.length > 0) {
          // 314: one retry pass — a transient gone/claimed crate must not abort the
          // match (complement the per-crate bound + blacklist in the arm handler).
          record(`MATCH arm-retry seats=${unloaded.map((seat) => seat.index).join(",")}`);
          // The seat is mid-staging (`busy`) — halt it, arm, then re-stage its slot.
          for (const seat of unloaded) haltSeat(seat);
          await Promise.allSettled(unloaded.map((seat) => dispatchTo(seat, "arm", `match arm-retry seat=${seat.index}`, { claim: "advisory" })));
          unloaded = [...seats.values()].filter((seat) => (seat.world.weapon() ?? "") === "" || seat.world.ammo() <= 0);
        }
        record(`MATCH prologue ms=${Date.now() - started} a_armed=${[...seats.values()].filter((s) => teamOfSeat(s.index) === ta && (s.world.weapon() ?? "") !== "").length}/${ta.members.length} b_armed=${[...seats.values()].filter((s) => teamOfSeat(s.index) === tb && (s.world.weapon() ?? "") !== "").length}/${tb.members.length} unloaded=${unloaded.length}`);
        if (unloaded.length > 0) {
          const weaponless = unloaded.filter((seat) => (seat.world.weapon() ?? "") === "");
          const dry = unloaded.filter((seat) => (seat.world.weapon() ?? "") !== "" && seat.world.ammo() <= 0);
          record(`MATCH abort why=no-gear seats=${unloaded.map((seat) => seat.index).join(",")} weaponless=${weaponless.map((seat) => seat.index).join(",") || "-"} dry=${dry.map((seat) => seat.index).join(",") || "-"}`);
          for (const seat of seats.values()) haltSeat(seat);
          await finish("match-abort", 1);
          return;
        }
        // 323: the FILE march as a MOVING COLUMN — the lead steps off first and
        // exits; each member steps off 4 s behind it in rank order, so the team
        // walks out in file (the lead never waits at the door while the rest mill
        // in the hall). The claim queue still serialises the actual crossing.
        // 326b: 0 dispatches the whole file at once — the operator's `team goto-at`
        // shape, where the rank 2/3 step-up is crowded (default keeps the 4 s column).
        const staggerArg = Number(args.get("march-stagger") ?? 4_000);
        const MARCH_STAGGER_MS = Number.isFinite(staggerArg) ? Math.max(0, staggerArg) : 4_000;
        // 390: the line-up monitor must run DURING the staggered dispatch. The
        // 388's rank-0 seats arrived at 27/34 s while the later ranks were still
        // being dispatched, so a monitor started after the dispatch loop missed
        // them and the line-up read 6/8 while 8/8 were physically on their slots.
        const arrived = new Map<number, number>();
        const noteMatchArrival = (): void => {
          for (const seat of seats.values()) {
            if (arrived.has(seat.index)) continue;
            const me = seat.world.self();
            const slot = slots.get(seat.index);
            if (me !== undefined && slot !== undefined && Math.hypot(me.x - slot.x, me.z - slot.z) <= 1.5) {
              arrived.set(seat.index, Date.now() - started);
              haltSeat(seat);
              record(`MATCH hold seat=${seat.index} t=${((Date.now() - started) / 1000).toFixed(1)}`);
            }
          }
        };
        const matchArrivalTimer = setInterval(noteMatchArrival, 250);
        const byTeam = [ta, tb].map((team) => [...seats.values()]
          .filter((seat) => teamOfSeat(seat.index) === team)
          .sort((l, r) => l.index - r.index));
        await Promise.all(byTeam.map(async (group) => {
          for (let i = 0; i < group.length; i += 1) {
            if (i > 0) await sleep(MARCH_STAGGER_MS);
            const seat = group[i]!;
            const slot = slotFor(seat);
            slots.set(seat.index, slot);
            dispatchTo(seat, `goto-at ${slot.x.toFixed(2)},0,${slot.z.toFixed(2)}`, `match march seat=${seat.index} slot=${slot.x.toFixed(2)},${slot.z.toFixed(2)}`, { claim: "advisory" });
            record(`MATCH march-step seat=${seat.index} rank=${i} at=${slot.x.toFixed(2)},${slot.z.toFixed(2)}`);
          }
        }));
        // 304: the formation — line up at the team's hall door, the rank-0 lead
        // CLOSES it if it is open (a use), then the team crosses the closed door in
        // rank order (the 285 queue + the 297 press); the march to the arena centre
        // follows. The centre is the OUTSIDE place's bounds centre — the teams'
        // midpoint can land inside a building and plan unsatisfiable.
        const seatedNow = [...seats.values()];
        const placeOfSeat = (seat: Seat): string => {
          const me = seat.world.self();
          return me ? seat.world.placeOf(me)?.id ?? "" : "";
        };
        const graph0 = first.world.sceneGraph();
        const outsidePlace = graph0?.placeById?.get("outside") as { bounds?: { minX: number; maxX: number; minZ: number; maxZ: number } } | undefined;
        const b0 = outsidePlace?.bounds;
        const center = b0 ? { x: (b0.minX + b0.maxX) / 2, z: (b0.minZ + b0.maxZ) / 2 } : { x: 0, z: 0 };
        record(`MATCH center x=${center.x.toFixed(1)} z=${center.z.toFixed(1)} bounds=${b0 ? "outside" : "fallback"}`);
        // 307: no door formation. The lead-closes / rank-queue / press crossing is
        // what failed to assemble (307-match4/5: team b spent minutes on the exit
        // retries, team a stuck behind its lead). Each seat now walks from wherever
        // the prologue left it straight to its staging slot; the plan handles its
        // own door and the march's arrival check is the assembly.
        record(`MATCH assemble seats=${seatedNow.length} direct=1`);
        record(`MATCH slots ${[...slots.entries()].map(([i, s]) => `${i}:${s.x.toFixed(2)},${s.z.toFixed(2)}`).join(" ")}`);
        const marchStart = Date.now();
        // 305: the host keeps the last walk input after a mission ends (280), so a
        // seat that arrives drifts off its slot — the line-up dissolved and
        // `march-done` read 0/7 while every `goto-at` had returned ok. Halt a seat
        // the moment it is within 1.5 m of its slot; the line then holds.
        // 390: `noteMatchArrival` has been running with the dispatch interval above;
        // this loop only waits for the remaining seats.
        while (Date.now() - marchStart < 90_000) {
          noteMatchArrival();
          if (arrived.size === seatedNow.length) break;
          await sleep(250);
        }
        clearInterval(matchArrivalTimer);
        record(`MATCH march-done=${arrived.size}/${seatedNow.length} ms=${Date.now() - marchStart}`);
        // 306: the line-up metric — match start to the LAST seat on its slot (not
        // to the end of a wait that a straggler stretched).
        const lastArrival = arrived.size > 0 ? Math.max(...arrived.values()) : Date.now() - started;
        record(`MATCH line-up ms=${lastArrival} seats=${arrived.size}/${seatedNow.length}`);
        // 304: the march's gotoAt missions are still running at the poll's threshold;
        // halt the seats so the hunt dispatch is not refused `busy` (the run at
        // 304-form dispatched into busy seats and no hunt ever started).
        for (const seat of seatedNow) haltSeat(seat);
        await sleep(300);
        record(`MATCH halt-done busy=${seatedNow.filter((seat) => seat.state.busyName !== undefined).length}/${seatedNow.length}`);
        const minutes = Math.max(0.5, Math.min(10, Number(args.get("match-min") ?? 2)));
        // 306: `--match-until destroy` runs the hunt until one team is wiped (every
        // member has died once — the host revives), not just the timer.
        const untilDestroy = (args.get("match-until") ?? "timer") === "destroy";
        const capMs = (untilDestroy ? Math.max(minutes, 5) : minutes) * 60_000;
        // 305: the host revives a dead pawn, so an end-of-match health read
        // under-counts the match (the brawl killed 13/15/11 and the timer row
        // still said killed=0). Latch every death the hunt poll sees.
        const deadSeats = new Set<number>();
        const sampleDeaths = (): void => {
          for (const seat of seats.values()) {
            const me = seat.world.self();
            if (me !== undefined && seat.world.healthOf(me.id)?.dead === true) deadSeats.add(seat.index);
          }
        };
        const huntStart = Date.now();
        // A match hunt is foes-only: the wander NPCs are scenery, not prey.
        const huntMinutes = Math.round(capMs / 60_000);
        const hunts = [...seats.values()].map((seat) => dispatchTo(seat, `hunt ${huntMinutes} foes`, `match hunt seat=${seat.index}`));
        // 512: the parent has no BotSession after the worker split, so the
        // in-process LOS truth sampler cannot run here; say so instead of
        // silently skipping a requested flag. The per-seat session stays in the
        // worker (the 377/486 los-matrix lane is separate).
        const losMatrix = undefined;
        if (LOS_MATRIX) record(`MATCH los-matrix disabled reason=worker-seats (512: the parent has no session)`);
        let winner: string | undefined;
        let reason = "timer";
        while (Date.now() - huntStart < capMs + 5_000) {
          sampleDeaths();
          const a = aliveOf(ta);
          const b = aliveOf(tb);
          if (a === 0 || b === 0) {
            winner = a === 0 ? tb.id : ta.id;
            reason = "elimination";
            break;
          }
          if (untilDestroy) {
            const wiped = (team: TeamFile): boolean => {
              const members = [...seats.values()].filter((seat) => teamOfSeat(seat.index) === team);
              return members.length > 0 && members.every((seat) => deadSeats.has(seat.index));
            };
            if (wiped(ta) || wiped(tb)) {
              const lost = wiped(ta) ? ta : tb;
              winner = lost === ta ? tb.id : ta.id;
              reason = "elimination";
              const lostSeats = [...seats.values()].filter((seat) => teamOfSeat(seat.index) === lost).map((seat) => seat.index);
              record(`MATCH wipe team=${lost.id} deaths=${lostSeats.join(",")}`);
              break;
            }
          }
          await sleep(500);
        }
        sampleDeaths();
        for (const seat of seats.values()) haltSeat(seat);
        // A halt only queues a `stop` behind the running hunt (one dispatch at a
        // time), so awaiting the hunts after a wipe hangs up to their full window
        // (306-aggr2: wipe at 157 s, still waiting at 286 s). Give the halt a
        // short grace, then finish; the session close ends the hunts.
        await Promise.race([Promise.allSettled(hunts), sleep(5_000)]);
        const rows = [ta, tb].map((team) => {
          const members = [...seats.values()].filter((seat) => teamOfSeat(seat.index) === team);
          const killed = members.filter((seat) => deadSeats.has(seat.index)).length;
          return { team: team.id, members: members.length, alive: members.length - killed, killed };
        });
        record(`MATCH deaths ${rows.map((r) => `${r.team}=${r.killed}`).join(" ")} (latched; the host revives)`);
        record(`MATCH end winner=${winner ?? "draw"} reason=${reason} ${rows.map((r) => `${r.team}=${r.alive}/${r.members}`).join(" ")} ms=${Date.now() - started}`);
        record(`MATCH RESULT ${JSON.stringify({ schema: "team-match-v1", winner: winner ?? "draw", reason, minutes, elapsedMs: Date.now() - started, teams: rows })}`);
        if (losMatrix !== undefined) clearInterval(losMatrix);
        await finish(winner ? `match-${winner}` : "match-draw", 0);
      })();
      return;
    }
    rl.on("line", (line) => {
      handle(line);
    });
    rl.on("SIGINT", () => {
      void finish("ctrl-c", 130);
    });
    rl.on("close", () => {
      if (!done) void finish("eof", 0, true);
    });
    if (terminal) rl.prompt();
    return;
  }

  // A suite on a shared host keeps ONE session: closing per trial makes the
  // host forget the pawn's kit (arena-host close → kit.forget), so reload/hunt/
  // abort could never run. One seat, teleported to the pad before each trial.
  let shared: BotSession | undefined;
  if (ATTACH && MODE === "suite") {
    record(`SESSION shared connect name=${NAME}`);
    shared = await connectBot({
      url: URL,
      token: TOKEN,
      name: NAME,
      role: "qa",
      openSocket: trackSocket,
      onLog: (l) => {
        record(`[conn] ${l}`);
        if (l.startsWith("close code=")) {
          const cm = /^close code=(\S+) reason=(.*?) rs=/.exec(l);
          if (cm) sock.close = { code: cm[1] === "none" ? undefined : Number(cm[1]), reason: cm[2] === "-" ? "" : cm[2] };
        }
        if (l.includes("connection lost") || l.includes("SERVER_FULL") || l.includes("session abort")) sharedConnLost = l;
      },
    });
    const w = shared.world;
    const waitAt = nowMs();
    while ((!w.self() || !w.sceneGraph()) && nowMs() - waitAt < 15_000) await sleep(50);
    record(`SESSION shared self=${w.self()?.id ?? "?"} players=[${[...w.playerIds()].join(",")}] weapon=${w.weapon() ?? "none"} keys=[${w.keys().join(",")}]`);
    if (!w.self()) abortSuite(2, "shared session has no pawn");
    if (sharedConnLost) abortSuite(2, `shared session closed: ${sharedConnLost}`);
  }

  const suiteTimer = MODE === "suite"
    ? setTimeout(() => abortSuite(2, `suite exceeded ${MAX_MIN} min — aborting (stuck or too slow)`), MAX_MIN * 60_000)
    : undefined;

  const allRows: TrialRow[] = [];
  const runs: Array<Record<string, unknown>> = [];
  const startedAll = Date.now();

  // --- one ad-hoc coordinate: one host, one bot, one verdict ---------------
  if (MODE === "goto") {
    const adhoc: TrialDef = {
      id: "goto-at",
      title: `goto an ad-hoc x,z point (${gx},${gz}; y ${gy} ignored)`,
      name: "gotoAt",
      args: { x: gx, z: gz },
      moving: true,
      timeoutMs: 120_000,
      expect: { ok: [true] },
      design: [{ kind: "dist", at: { x: gx, z: gz }, max: 0.75 }],
      progress: true,
    };
    let outcome = await oneTrial(1, adhoc, 0);
    if (outcome.verdict === "INVALID") {
      record(`RETRY trial=${adhoc.id} reason=${outcome.reasons.join(";")}`);
      const retry = await oneTrial(1, adhoc, 1);
      allRows.push(outcome.row);
      appendFileSync(NDJSON, `${JSON.stringify(outcome.row)}\n`);
      outcome = retry;
    }
    allRows.push(outcome.row);
    appendFileSync(NDJSON, `${JSON.stringify(outcome.row)}\n`);
    record(`VERDICT trial=${adhoc.id} ${outcome.verdict} reasons=[${outcome.reasons.join(",")}]`);
    const skipped = outcome.verdict === "SKIP";
    const passed = !skipped && (outcome.verdict === "PASS" || outcome.verdict === "WARN");
    const code = skipped ? 2 : passed ? 0 : 1;
    const tally = {
      positives: 1,
      pPass: outcome.verdict === "PASS" ? 1 : 0,
      pFail: outcome.verdict === "FAIL" ? 1 : 0,
      pWarn: outcome.verdict === "WARN" ? 1 : 0,
      pInvalid: outcome.verdict === "INVALID" ? 1 : 0,
      skips: skipped ? 1 : 0,
      controls: 0,
      controlsTripped: 0,
      code,
    };
    runs.push({ pass: 1, start: new Date(startedAll).toISOString(), elapsed_s: round2((Date.now() - startedAll) / 1000), trials: skipped ? 0 : 1, pass_n: tally.pPass, fail: tally.pFail, warn: tally.pWarn, invalid: tally.pInvalid, skip: tally.skips });
    writeOut(SUMMARY, buildBlock + "\n" + summaryMarkdown(id, allRows, runs, tally));
    record(`SUITE mode=goto trial=goto-at x=${gx} z=${gz} y_ignored=1 exit=${code}`);
    record(`SUITE elapsed=${round2((Date.now() - startedAll) / 1000)}s summary=${SUMMARY}`);
    process.exit(code);
  }

  // --- one named test: one host, one bot, one verdict ----------------------
  if (MODE === "test") {
    const def = TRIALS.find((t) => t.id === TEST_ID)!;
    let outcome = await oneTrial(1, def, 0);
    if (outcome.verdict === "INVALID") {
      record(`RETRY trial=${def.id} reason=${outcome.reasons.join(";")}`);
      const retry = await oneTrial(1, def, 1);
      allRows.push(outcome.row);
      appendFileSync(NDJSON, `${JSON.stringify(outcome.row)}\n`);
      outcome = retry;
    }
    allRows.push(outcome.row);
    appendFileSync(NDJSON, `${JSON.stringify(outcome.row)}\n`);
    const tripped = def.negative ? outcome.row.negative_tripped === true : null;
    if (def.negative) record(`CONTROL ${def.id} ${tripped ? "FAILED-AS-EXPECTED" : "PASSED"} reasons=[${outcome.reasons.join(",")}]`);
    record(`VERDICT trial=${def.id} ${outcome.verdict} reasons=[${outcome.reasons.join(",")}]`);
    // A negative control PASSes when the command fails for the expected reason.
    const skipped = outcome.verdict === "SKIP";
    const passed = !skipped && (def.negative ? tripped === true : outcome.verdict === "PASS" || outcome.verdict === "WARN");
    const code = skipped ? 2 : passed ? 0 : 1;
    const tally = def.negative
      ? { positives: 0, pPass: 0, pFail: passed ? 0 : 1, pWarn: 0, pInvalid: 0, controls: 1, controlsTripped: tripped ? 1 : 0, code }
      : {
          positives: 1,
          pPass: outcome.verdict === "PASS" ? 1 : 0,
          pFail: outcome.verdict === "FAIL" ? 1 : 0,
          pWarn: outcome.verdict === "WARN" ? 1 : 0,
          pInvalid: outcome.verdict === "INVALID" ? 1 : 0,
          skips: skipped ? 1 : 0,
          controls: 0,
          controlsTripped: 0,
          code,
        };
    runs.push({ pass: 1, start: new Date(startedAll).toISOString(), elapsed_s: round2((Date.now() - startedAll) / 1000), trials: skipped ? 0 : 1, pass_n: tally.pPass, fail: tally.pFail, warn: tally.pWarn, invalid: tally.pInvalid, skip: tally.skips });
    writeOut(SUMMARY, buildBlock + "\n" + summaryMarkdown(id, allRows, runs, tally));
    record(`SUITE mode=test test=${def.id} verdict=${outcome.verdict} exit=${code}`);
    record(`SUITE elapsed=${round2((Date.now() - startedAll) / 1000)}s summary=${SUMMARY}`);
    process.exit(code);
  }

  // --- the whole suite: PASSES passes of the positives, then the controls --
  for (let pass = 1; pass <= PASSES; pass += 1) {
    const passAt = Date.now();
    let pPass = 0;
    let pFail = 0;
    let pWarn = 0;
    let pInvalid = 0;
    let pSkip = 0;
    let n = 0;
    record(`SUITE pass=${pass} start trials=${PASS_TRIALS.length}`);
    for (const def of PASS_TRIALS) {
      n += 1;
      let outcome = await oneTrial(pass, def, 0, shared);
      if (outcome.verdict === "INVALID") {
        record(`RETRY pass=${pass} trial=${def.id} reason=${outcome.reasons.join(";")}`);
        const retry = await oneTrial(pass, def, 1, shared);
        allRows.push(outcome.row);
        appendFileSync(NDJSON, `${JSON.stringify(outcome.row)}\n`);
        outcome = retry;
      }
      allRows.push(outcome.row);
      appendFileSync(NDJSON, `${JSON.stringify(outcome.row)}\n`);
      if (outcome.verdict === "PASS") pPass += 1;
      else if (outcome.verdict === "WARN") pWarn += 1;
      else if (outcome.verdict === "SKIP") pSkip += 1;
      else if (outcome.verdict === "INVALID") pInvalid += 1;
      else pFail += 1;
      record(`VERDICT pass=${pass} trial=${def.id} ${outcome.verdict} reasons=[${outcome.reasons.join(",")}]`);
    }
    runs.push({ pass, start: new Date(passAt).toISOString(), elapsed_s: round2((Date.now() - passAt) / 1000), trials: n, pass_n: pPass, fail: pFail, warn: pWarn, invalid: pInvalid, skip: pSkip });
    record(`SUITE pass=${pass} trials=${n} pass=${pPass} fail=${pFail} invalid=${pInvalid} warn=${pWarn} skip=${pSkip}`);
  }

  record("SUITE negatives start");
  for (const def of TRIALS.filter((t) => t.negative)) {
    let outcome = await oneTrial(0, def, 0, shared);
    if (outcome.verdict === "INVALID") {
      record(`RETRY trial=${def.id} reason=${outcome.reasons.join(";")}`);
      const retry = await oneTrial(0, def, 1, shared);
      allRows.push(outcome.row);
      appendFileSync(NDJSON, `${JSON.stringify(outcome.row)}\n`);
      outcome = retry;
    }
    allRows.push(outcome.row);
    appendFileSync(NDJSON, `${JSON.stringify(outcome.row)}\n`);
    const tripped = outcome.row.negative_tripped === true;
    record(`CONTROL ${def.id} ${tripped ? "FAILED-AS-EXPECTED" : "PASSED"} reasons=[${outcome.reasons.join(",")}]`);
    record(`VERDICT pass=0 trial=${def.id} ${outcome.verdict} reasons=[${outcome.reasons.join(",")}]`);
  }

  // --- verdict tally ------------------------------------------------------
  let positives = 0;
  let pPass = 0;
  let pFail = 0;
  let pWarn = 0;
  let pInvalid = 0;
  let controls = 0;
  let controlsTripped = 0;
  let pSkip = 0;
  for (const r of allRows) {
    if (r.negative) {
      controls += 1;
      if (r.negative_tripped === true) controlsTripped += 1;
      continue;
    }
    if (r.verdict === "SKIP") {
      pSkip += 1;
      continue;
    }
    positives += 1;
    if (r.verdict === "PASS") pPass += 1;
    else if (r.verdict === "WARN") pWarn += 1;
    else if (r.verdict === "INVALID") pInvalid += 1;
    else pFail += 1;
  }
  const controlsOk = controlsTripped === controls && controls > 0;
  const code = pFail === 0 && pInvalid === 0 && controlsOk ? 0 : 1;
  const summary = summaryMarkdown(id, allRows, runs, { positives, pPass, pFail, pWarn, pInvalid, skips: pSkip, controls, controlsTripped, code });
  writeOut(SUMMARY, buildBlock + "\n" + summary);
  record(`SUITE mode=suite pass=${PASSES} trials=${positives} pass=${pPass} fail=${pFail} invalid=${pInvalid} warn=${pWarn} skip=${pSkip} controls=${controlsTripped}/${controls} exit=${code}`);
  if (suiteTimer) clearTimeout(suiteTimer);
  record(`SUITE elapsed=${round2((Date.now() - startedAll) / 1000)}s summary=${SUMMARY}`);
  try {
    shared?.close();
    await sleep(400);
  } catch {
    // already closed
  }
  process.exit(code);
}

// ---------------------------------------------------------------------------
// 512: the seat worker. One child process = one bot seat: its socket, world,
// command host and samplers own their own event loop (the 506 probe's 8-child
// shape). The parent shell only forwards commands and multiplexes rows/state.
// ---------------------------------------------------------------------------
type SeatWorkerInit = {
  index: number;
  url: string;
  token: string;
  name: string;
  role: "bot" | "qa";
  seat?: number;
  team?: string;
  model?: string;
  npcSeat: boolean;
  npcMode: boolean;
  observe: boolean;
  brain?: { file?: string; role?: string; risk?: string };
  altBrains: Record<string, { file?: string; role?: string; risk?: string }>;
  fileTeam?: string;
  memberRow?: string;
  t0: number;
};

async function seatWorkerMain(): Promise<void> {
  workerIpc = (msg) => {
    try {
      process.send?.(msg);
    } catch {
      // the parent is gone; the IPC close ends the worker
    }
  };
  const init = await new Promise<SeatWorkerInit>((resolve) => {
    const onInit = (raw: unknown): void => {
      const msg = raw as { type?: string; config?: SeatWorkerInit };
      if (msg.type === "init" && msg.config !== undefined) {
        process.off("message", onInit);
        resolve(msg.config);
      }
    };
    process.on("message", onInit);
  });
  const index = init.index;
  t0 = init.t0;
  try {
    const { mod: surface } = await loadSurface(SURFACE_NAME);
    const session = await connectBot({
      url: init.url,
      token: init.token,
      name: init.name,
      role: init.role,
      ...(init.seat !== undefined ? { seat: init.seat } : {}),
      ...(init.team !== undefined ? { team: init.team } : {}),
      ...(init.model !== undefined ? { model: init.model } : {}),
      // 514: the shell worker does not use the one-shot sock tracker; the
      // tracker parsed every host frame a second time (the connection already
      // parses it). The parent suite/test/goto keep trackSocket.
      openSocket: openNodeSocket,
      onLog: (line) => {
        record(`[conn] seat=${index} ${line}`);
        if (line.startsWith("close code=") || line.includes("connection lost") || line.includes("session abort")) {
          try {
            process.send?.({ type: "closed" });
          } catch {
            // parent gone
          }
        }
      },
    });
    const world = session.world;
    const joinAt = Date.now();
    while ((!world.self() || !world.sceneGraph()) && Date.now() - joinAt < 15_000) await sleep(50);
    const me = world.self();
    if (!me || !world.sceneGraph()) throw new Error("no self or scene graph");
    // 306: the team brain follows the ROSTER team, not the file order.
    const teamOf = (world as { teamOf?: (id: number) => string | undefined }).teamOf;
    const rosterTeam = teamOf?.(me.id);
    let hostBrain: { doctrine: ReturnType<typeof resolveBrainFile>["brain"]["doctrine"]; policy?: ReturnType<typeof resolveBrainFile>["brain"]["policy"] } | undefined;
    let altSpec: { file?: string; role?: string; risk?: string } | undefined;
    if (init.npcSeat) {
      const brain = resolveBrainFile("brains/npc-default.json").brain;
      hostBrain = { doctrine: brain.doctrine, ...(brain.policy !== undefined ? { policy: brain.policy } : {}) };
    } else {
      altSpec = rosterTeam !== undefined && rosterTeam !== init.fileTeam ? init.altBrains[rosterTeam] : undefined;
      const spec = altSpec ?? init.brain;
      if (spec !== undefined) {
        const choice = resolveBrainChoice({
          ...(spec.file !== undefined ? { file: spec.file } : {}),
          ...(spec.role !== undefined ? { role: spec.role } : {}),
          ...(spec.risk !== undefined ? { risk: spec.risk } : {}),
        });
        if (choice === undefined) throw new Error(`team member ${index}: no brain for role ${String(spec.role)}`);
        hostBrain = {
          doctrine: choice.file.doctrine,
          ...(choice.file.policy !== undefined ? { policy: choice.file.policy } : {}),
        };
        if (altSpec !== undefined) {
          record(`SHELL brain-by-roster seat=${index} self=${me.id} file=${init.fileTeam ?? "?"} roster=${rosterTeam ?? "?"} brain=${altSpec.file ?? `role:${String(altSpec.role)}`}`);
        }
      }
    }
    if (hostBrain !== undefined) {
      record(`SHELL brain seat=${index} fireMinM=${hostBrain.doctrine.attack.fireMinM} fireMaxM=${hostBrain.doctrine.attack.fireMaxM} retreatHp=${hostBrain.doctrine.attack.retreatHp} retreatThreats=${hostBrain.doctrine.attack.retreatThreats}`);
    }
    // 281: the seat's last movement wish (slam vs slide) + the 407 seq.
    const wish = { x: 0, z: 0, yaw: 0 };
    const timing = { lastNonzeroAt: 0, boundaryAt: Date.now(), boundary: "join" };
    let sendSeq = 0;
    let cmdHost: CommandHost | undefined;
    let seatPhase = "-";
    let seatPlan = "-";
    const sendWish = session.input.sendInput.bind(session.input);
    session.input.sendInput = (cmd) => {
      wish.x = cmd.moveX;
      wish.z = cmd.moveZ;
      wish.yaw = cmd.yaw;
      if (Math.abs(cmd.moveX) + Math.abs(cmd.moveZ) > 1e-6) timing.lastNonzeroAt = Date.now();
      sendSeq += 1;
      // 514: the per-SEND file row is diagnostic; sample 1 in 10 by default
      // (the 512 concurrency/behaviour does not depend on the log row).
      if (sendSeq % 10 === 1) recordFile(`SEND seat=${index} self=${me.id} seq=${sendSeq} moveX=${cmd.moveX.toFixed(3)} moveZ=${cmd.moveZ.toFixed(3)} yaw=${cmd.yaw.toFixed(3)} task=${cmdHost?.busy?.name ?? "-"}`);
      sendWish(cmd);
    };
    // The 485/509/510 wall-contact sampler, now per worker (250 ms, one seat).
    let collisions = 0;
    let pens = 0;
    const phaseCounts = new Map<string, number>();
    const contactPhase = new Map<string, string>();
    let lastPose: { x: number; z: number; at: number } | undefined;
    const sampleCollisions = (): void => {
      const self = world.self();
      if (self === undefined) return;
      const nowSample = Date.now();
      const last = lastPose;
      const dx = last ? self.x - last.x : 0;
      const dz = last ? self.z - last.z : 0;
      const dtMs = last ? Math.max(1, nowSample - last.at) : 0;
      const speed = last && dtMs > 0 ? Math.hypot(dx, dz) / (dtMs / 1000) : 0;
      const forward = dx * Math.sin(self.yaw) + dz * Math.cos(self.yaw);
      const ratio = speed > 0.15 ? forward / Math.hypot(dx, dz) : 0;
      const move = !last || speed < 0.15 ? "still" : ratio > 0.5 ? "forward" : ratio < -0.5 ? "back" : "side";
      const hits: Array<{ id: number | null; source: string }> = [];
      let pen = 0;
      for (const b of world.aabbs) {
        const maxY = b.maxY ?? 0;
        if (maxY <= self.y + 0.35) continue;
        const source = (b as { source?: string }).source ?? "";
        if (source.endsWith("-box") || source === "aabb") continue;
        const box = { minX: b.minX, maxX: b.maxX, minY: b.minY ?? 0, maxY, minZ: b.minZ, maxZ: b.maxZ };
        if (capsuleOverlapsAabb(self.x, self.y, self.z, world.pawnRadius - 0.05, world.pawnHeight, box)) pen += 1;
        if (capsuleOverlapsAabb(self.x, self.y, self.z, world.pawnRadius, world.pawnHeight, box)) {
          hits.push({ id: (b as { id?: number }).id ?? null, source });
        }
      }
      const seen = new Set<string>();
      let traceThisSample = false;
      const lastWish = timing.lastNonzeroAt > 0 ? `${((timing.lastNonzeroAt - t0) / 1000).toFixed(2)}s` : "-";
      const sinceWish = timing.lastNonzeroAt > 0 ? `${((nowSample - timing.lastNonzeroAt) / 1000).toFixed(2)}s` : "-";
      const boundaryAt = `${((timing.boundaryAt - t0) / 1000).toFixed(2)}s`;
      const sinceBoundary = `${((nowSample - timing.boundaryAt) / 1000).toFixed(2)}s`;
      const task = cmdHost?.busy?.name ?? "-";
      for (const h of hits) {
        const key = `${h.id ?? "?"}:${h.source}`;
        seen.add(key);
        const prev = contactPhase.get(key);
        const at = `${self.x.toFixed(2)},${self.y.toFixed(2)},${self.z.toFixed(2)}`;
        if (prev === seatPhase) continue;
        contactPhase.set(key, seatPhase);
        if (prev === undefined) {
          traceThisSample = true;
          collisions += 1;
          phaseCounts.set(seatPhase, (phaseCounts.get(seatPhase) ?? 0) + 1);
          record(`COLLIDE seat=${index} t=${secs().toFixed(1)}s box=${h.id ?? "?"} src=${h.source} at=${at} phase=${seatPhase} move=${move} speed=${speed.toFixed(1)} dt=${dtMs}ms wish=${wish.x.toFixed(2)},${wish.z.toFixed(2)} yaw=${wish.yaw.toFixed(2)} lastWish=${lastWish} sinceWish=${sinceWish} boundary=${timing.boundary} boundaryAt=${boundaryAt} sinceBoundary=${sinceBoundary} task=${task} plan=${seatPlan}`);
        } else {
          record(`CONTACT seat=${index} t=${secs().toFixed(1)}s box=${h.id ?? "?"} src=${h.source} at=${at} from=${prev} to=${seatPhase} move=${move} speed=${speed.toFixed(1)} wish=${wish.x.toFixed(2)},${wish.z.toFixed(2)} yaw=${wish.yaw.toFixed(2)}`);
        }
      }
      if (traceThisSample) {
        const trace = followerTraceForId(self.id);
        if (trace) recordFile(`FOLLOWER seat=${index} t=${secs().toFixed(1)}s ${trace}`);
      }
      for (const key of [...contactPhase.keys()]) if (!seen.has(key)) contactPhase.delete(key);
      lastPose = { x: self.x, z: self.z, at: nowSample };
      if (pen > 0) pens += 1;
    };
    // 507: the command host's chatter is the POC evidence in npc mode; the
    // team-player mode keeps it file-only. The attack phase/plan feed COLLIDE.
    cmdHost = surface.createCommandHost({
      session,
      ...(hostBrain ? { doctrine: hostBrain.doctrine } : {}),
      ...(hostBrain?.policy !== undefined ? { policy: hostBrain.policy } : {}),
      log: (line) => {
        // 514: keep the operator-visible mission milestones; the detailed
        // plan/walk/crate chatter stays in the shared file log.
        const keep = init.npcMode
          && /^(wander (start|end|reached|leg-fail|no target|timeout|abort|escape|evade|fightback)|wander: (no target|reached|leg-fail|timeout|goal-time|escape|evade|fightback|abort)|no plan:|npc: (dead|revived)|NPCGOAL |STUCK )/.test(line);
        if (keep) record(`  shell[${index}] ${line}`);
        else recordFile(`  shell[${index}] ${line}`);
        const m = /attack: ([a-z-]+)/.exec(line);
        if (m) seatPhase = m[1]!;
        const plan = /ATTACK seat=\d+.* plan=(\d+)/.exec(line);
        if (plan) seatPlan = plan[1]!;
      },
    });
    record(`SHELL seat ${index} self=${me.id} client=unknown place=${world.placeOf(me)?.id ?? "?"} players=[${[...world.playerIds()].join(",")}] weapon=${world.weapon() ?? "none"} keys=[${world.keys().join(",")}]`);
    if (init.memberRow !== undefined) record(init.memberRow);
    const crates = world.pickupPlacements().map((row) => ({
      id: row.id,
      kind: row.kind,
      minX: row.minX,
      maxX: row.maxX,
      ...(row.minY !== undefined ? { minY: row.minY } : {}),
      minZ: row.minZ,
      maxZ: row.maxZ,
      place: world.placeOf({ x: (row.minX + row.maxX) / 2, y: (row.minY ?? 0) + 0.2, z: (row.minZ + row.maxZ) / 2 })?.id,
    }));
    const outside = (world.sceneGraph()?.placeById?.get("outside") as { bounds?: { minX: number; maxX: number; minZ: number; maxZ: number } } | undefined)?.bounds;
    const snapshot = (): Record<string, unknown> => {
      const self = world.self();
      const selfHealth = self === undefined ? undefined : world.healthOf?.(self.id);
      return {
        selfId: self?.id,
        self: self === undefined ? undefined : { id: self.id, x: self.x, y: self.y, z: self.z, yaw: self.yaw },
        place: self ? world.placeOf(self)?.id ?? "" : "",
        hp: selfHealth?.hp ?? 0,
        dead: selfHealth?.dead === true,
        team: self === undefined ? undefined : teamOf?.(self.id),
        hasTeamOf: typeof teamOf === "function",
        weapon: world.weapon() ?? "",
        ammo: world.ammo() ?? 0,
        players: [...world.playerIds()],
        others: world.others().map((row) => ({ id: row.id, x: row.x, y: row.y, z: row.z })),
        busyName: cmdHost?.busy?.name,
        wish: { ...wish },
        seq: sendSeq,
        follow: self === undefined ? "-" : followerTraceForId(self.id) ?? "-",
        collisions,
        pens,
        phases: phaseCounts.size > 0 ? [...phaseCounts.entries()].map(([phase, n]) => `${phase}:${n}`).join(",") : "-",
      };
    };
    const haltLocal = (): void => {
      try {
        cmdHost?.abort();
      } catch {
        // idle
      }
      timing.boundaryAt = Date.now();
      timing.boundary = "hold";
      const self = world.self();
      if (self) session.input.sendInput({ moveX: 0, moveZ: 0, yaw: self.yaw });
    };
    let cmdNo = 0;
    const dispatchText = (text: string, shown: string, opts?: { claim?: "goal" | "advisory"; operatorId?: number }): Promise<void> => {
      const tokens = text.trim().split(/\s+/);
      const sub = (tokens[0] ?? "").toLowerCase();
      if (sub === "abort" || sub === "stop") {
        haltLocal();
        record(`SHELL ${sub} seat=${index}`);
        return Promise.resolve();
      }
      const action = parseShellLine(text, world);
      if (action.kind !== "dispatch") {
        if (action.kind === "builtin" && action.name === "status") {
          record(`SHELL status seat=${index} ${JSON.stringify(cmdHost?.status() ?? {})}`);
        } else if (action.kind === "error") {
          record(`SHELL rejected seat=${index} name=${action.name} why=${action.why}`);
          record(`SHELL result seat=${index} name=${action.name} ok=0 code=1 why=${action.why} ms=0`);
        } else {
          record(`SHELL rejected seat=${index} why=unknown-verb`);
          record(`SHELL unknown cmd="${shown}"`);
        }
        return Promise.resolve();
      }
      if (action.legacy) record(`SHELL legacy ${action.name}`);
      if (cmdHost?.busy) {
        record(`SHELL rejected seat=${index} name=${action.name} why=busy`);
        record(`SHELL result seat=${index} name=${action.name} ok=0 code=1 why=busy ms=0`);
        return Promise.resolve();
      }
      record(`SHELL accepted seat=${index} name=${action.name} args=${JSON.stringify(action.args)}`);
      const at = Date.now();
      const promise = cmdHost!.dispatch(
        { id: `shell-${index}-${++cmdNo}`, name: action.name, args: action.args },
        opts ?? {},
      ).then((result) => {
        timing.boundaryAt = Date.now();
        timing.boundary = action.name;
        record(`SHELL result seat=${index} name=${action.name} ok=${result.ok ? 1 : 0} code=${result.ok ? (result.code ?? 0) : result.code} why=${result.ok ? "-" : result.why} ms=${Date.now() - at}`);
      }).catch((err: unknown) => {
        record(`SHELL result seat=${index} name=${action.name} ok=0 code=1 why=error:${err instanceof Error ? err.message : String(err)} ms=${Date.now() - at}`);
      });
      return promise;
    };
    process.on("message", (raw: unknown) => {
      const msg = raw as {
        type?: string;
        id?: string;
        text?: string;
        shown?: string;
        opts?: { claim?: "goal" | "advisory"; operatorId?: number };
      };
      if (msg.type === "dispatch" && typeof msg.id === "string" && typeof msg.text === "string") {
        try {
          const promise = dispatchText(msg.text, msg.shown ?? msg.text, msg.opts);
          void promise.finally(() => {
            try {
              process.send?.({ type: "result", id: msg.id, state: snapshot() });
            } catch {
              // parent gone
            }
          });
        } catch (err) {
          record(`SHELL result seat=${index} name=dispatch ok=0 code=1 why=error:${err instanceof Error ? err.message : String(err)} ms=0`);
          try {
            process.send?.({ type: "result", id: msg.id, state: snapshot() });
          } catch {
            // parent gone
          }
        }
        return;
      }
      if (msg.type === "abort") {
        haltLocal();
        return;
      }
      if (msg.type === "status") {
        record(`SHELL status seat=${index} ${JSON.stringify(cmdHost?.status() ?? {})}`);
        return;
      }
      if (msg.type === "shutdown") {
        try {
          cmdHost?.abort();
        } catch {
          // idle
        }
        try {
          session.close();
        } catch {
          // already closed
        }
        setTimeout(() => process.exit(0), 50);
      }
    });
    workerIpc({ type: "hello", state: snapshot(), crates, outside });
    setInterval(() => workerIpc?.({ type: "state", state: snapshot() }), 100).unref?.();
    setInterval(sampleCollisions, 250).unref?.();
    if (init.observe) {
      setInterval(() => {
        const self = world.self();
        if (self === undefined) return;
        record(`OBS t=${secs()}s seat=${index} at=${self.x.toFixed(2)},${self.z.toFixed(2)} place=${world.placeOf(self)?.id ?? "-"} hp=${world.healthOf?.(self.id)?.hp ?? "?"} task=${cmdHost?.busy?.name ?? "-"}`);
      }, 15_000).unref?.();
    }
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    try {
      process.send?.({ type: "failed", why });
    } catch {
      // parent gone
    }
    await sleep(50);
    process.exit(1);
  }
}

function summaryMarkdown(
  id: BuildId,
  rows: TrialRow[],
  runs: Array<Record<string, unknown>>,
  t: { positives: number; pPass: number; pFail: number; pWarn: number; pInvalid: number; skips?: number; controls: number; controlsTripped: number; code: number },
): string {
  const cols = [...new Set(rows.map((r) => r.pass as number))].sort((a, b) => a - b);
  const order = TRIALS.map((d) => d.id).filter((id2) => rows.some((r) => r.trial === id2));
  const out: string[] = [];
  out.push(`# 158 command suite — ${STAMP}`, "");
  out.push(`- head \`${id.head}\`; dist \`${id.dist}\``);
  out.push(`- trials \`${TRIALS_FILE}\` sha256 \`${TRIALS_HASH}\``);
  out.push(`- ${t.positives} positive rows: ${t.pPass} PASS, ${t.pWarn} WARN, ${t.pFail} FAIL, ${t.pInvalid} INVALID, ${t.skips ?? 0} SKIP; controls ${t.controlsTripped}/${t.controls}; exit ${t.code}`, "");
  out.push("## Runs", "", "| pass | trials | PASS | FAIL | INVALID | WARN | elapsed |", "|---|---|---|---|---|---|---|");
  for (const r of runs) out.push(`| ${r.pass} | ${r.trials ?? rows.length} | ${r.pass_n} | ${r.fail} | ${r.invalid} | ${r.warn} | ${r.elapsed_s}s |`);
  out.push("", "## Trial × pass", "");
  out.push(`| trial | ${cols.map((c) => (c === 0 ? "control" : `pass${c}`)).join(" | ")} |`);
  out.push(`|---|${cols.map(() => "---").join("|")}|`);
  for (const trial of order) {
    const cells = cols.map((c) => {
      const r = rows.find((q) => q.trial === trial && q.pass === c);
      return r ? `${r.verdict}${r.negative ? (r.negative_tripped ? "*" : "!") : ""}` : "-";
    });
    out.push(`| ${trial} | ${cells.join(" | ")} |`);
  }
  out.push("", "`*` = control failed as expected; `!` = control passed (suite failure).", "");
  out.push("## Per-trial counters", "", "| trial | pass | verdict | ms | stall s | replans | pen | net-freeze s | before place/hp | after place/hp | why |", "|---|---|---|---|---|---|---|---|---|---|---|");
  for (const r of rows) {
    const b = (r.before ?? {}) as Record<string, unknown>;
    const a = (r.after ?? {}) as Record<string, unknown>;
    out.push(`| ${r.trial} | ${r.pass} | ${r.verdict} | ${r.ms ?? "-"} | ${r.stall_s ?? 0} | ${r.replans ?? 0} | ${((r.pen as unknown[]) ?? []).length} | ${r.net_freeze_s ?? 0} | ${b.place ?? "-"}/${b.hp ?? "-"} | ${a.place ?? "-"}/${a.hp ?? "-"} | ${r.why ?? "-"} |`);
  }
  out.push("", `Host logs: \`${LOG_DIR}/158-host-<trial>-${STAMP}.log\`. Human log: \`${LOG}\`. Rows: \`${NDJSON}\`. Trace: \`${TRACE}\`.`, "");
  return out.join("\n");
}

process.on("SIGINT", () => {
  if (shellShutdown) {
    shellShutdown("ctrl-c", 130);
    return;
  }
  killCurrentHostSync();
  process.exit(130);
});
process.on("SIGTERM", () => {
  if (shellShutdown) {
    shellShutdown("sigterm", 143);
    return;
  }
  killCurrentHostSync();
  process.exit(143);
});
process.on("exit", killCurrentHostSync);
process.on("uncaughtException", (err) => {
  record(`UNCAUGHT ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  killCurrentHostSync();
  process.exit(1);
});

if (SEAT_WORKER) await seatWorkerMain();
else await main();
