// ARCHITECTURE: The Node entry: static files, auth routes, WS upgrade, the
//   arena host lifecycle, and the 495 out-of-process NPC launcher.
// Wiring: imports arena-host.ts, world-loader.ts, and auth/gate.ts; spawns the
//   built packages/bot-client/dist/ce-bot.mjs per host NPC; no other server
//   module imports it.
// Order: auth and static routes are installed before the host attaches; the
//   NPC launcher starts after the host listens and stops before the server closes.
// Invariants: The launcher runs only when requested; a missing token file halts
//   the launcher, not the host; close stops every child and cancels its restart.
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { appendFileSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path, { extname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { authMode, checkHelloAuth, checkQaSnapshotAuth, checkSceneGraphAuth, type AuthMode } from "./auth/gate.js";
import { createRevocationList, loadVerifier, type RevocationList } from "./auth/tokens.js";
import { createArenaHost, npcPatrolPlaces, type HostConn } from "./arena-host.js";
import { nodeGameFiles } from "./game-files-node.js";
import { loadArena, type LoadedArena } from "./world-loader.js";

const webRoot = fileURLToPath(new URL("../../dist/web/", import.meta.url));

const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".webp": "image/webp",
  ".glb": "model/gltf-binary",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".opus": "audio/ogg",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function fileUnderWeb(rel: string): string | undefined {
  const clean = rel.replace(/^\/+/, "");
  if (clean === "" || clean.includes("\0") || clean.split("/").includes("..")) return undefined;
  const file = resolve(webRoot, clean);
  const fromRoot = relative(webRoot, file);
  if (fromRoot.startsWith("..") || fromRoot === "") return undefined;
  if (extname(file) === ".map") return undefined;
  return file;
}

/** Raw PNG uploads. Larger than this is rejected and not written. */
const QA_SNAP_MAX = 4_000_000;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function isPngContentType(value: string | string[] | undefined): boolean {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw) return false;
  return raw.split(";")[0]?.trim().toLowerCase() === "image/png";
}

function isPng(body: Buffer): boolean {
  return body.length >= PNG_SIGNATURE.length && body.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);
}

/** Read at most `max` bytes. Over the limit, or a socket error, returns undefined and keeps no bytes. */
function readLimited(req: IncomingMessage, max: number): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let over = false;
    let done = false;
    const finish = (body: Buffer | undefined) => {
      if (done) return;
      done = true;
      resolve(body);
    };
    req.on("data", (chunk: Buffer | string) => {
      if (done || over) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > max) {
        over = true;
        chunks.length = 0;
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => finish(over ? undefined : Buffer.concat(chunks)));
    req.on("error", () => finish(undefined));
  });
}

/** `<webRoot>/qa-snaps/<uuid>.png`. The id is server-chosen. An existing file gets a new id. */
async function writeQaSnapshot(body: Buffer): Promise<{ id: string; file: string }> {
  await mkdir(join(webRoot, "qa-snaps"), { recursive: true });
  for (let attempt = 0; attempt < 8; attempt++) {
    const id = randomUUID();
    const file = fileUnderWeb(`qa-snaps/${id}.png`);
    if (!file) continue;
    try {
      await writeFile(file, body, { flag: "wx" });
      return { id, file };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw err;
    }
  }
  throw new Error("qa snapshot id");
}

function send(
  res: ServerResponse,
  status: number,
  body: string | Uint8Array,
  contentType: string,
  extra?: Record<string, string>,
): void {
  res.writeHead(status, { "content-type": contentType, "cache-control": "no-store", ...extra });
  res.end(body);
}

function decodeWsData(data: Buffer | ArrayBuffer | Buffer[] | string): string {
  return typeof data === "string" ? data : Buffer.from(data as Buffer).toString("utf8");
}

type AuthGate = {
  mode: AuthMode;
  pub?: CryptoKey;
  revoked: RevocationList;
};

const AUTH_QUEUE_MAX = 8;
const AUTH_VERIFY_MS = 5_000;

/** One line. A subject cannot break the log or hide the fact that the key itself is absent. */
function logField(value: string): string {
  return value.replace(/[\r\n]/g, " ");
}

function peerIp(req: IncomingMessage): string {
  const addr = req.socket.remoteAddress;
  return addr && addr.length > 0 ? addr : "unknown";
}

/**
 * Fail fast when auth is required and the verify key cannot be read.
 * @why A missing revocation file revokes nothing. Unset `ARENA_REVOKED_FILE`
 *      uses the CLI default path.
 */
export async function openAuthGate(env: NodeJS.ProcessEnv = process.env): Promise<AuthGate> {
  const mode = authMode(env);
  const keyFile = env.ARENA_VERIFY_KEY_FILE?.trim() ?? "";
  if (mode === "required" && keyFile === "") throw new Error("ARENA_AUTH=required needs ARENA_VERIFY_KEY_FILE");
  // Auth-off still loads a key when one is set, so GET /scene-graph.json can verify a Bearer.
  if (keyFile === "") return { mode, revoked: { has: () => false } };
  let pub: CryptoKey;
  try {
    pub = await loadVerifier(keyFile);
  } catch (err) {
    if (mode === "off") return { mode, revoked: { has: () => false } };
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`ARENA_AUTH=required could not load ARENA_VERIFY_KEY_FILE (${keyFile}): ${detail}`);
  }
  const revokedFile = env.ARENA_REVOKED_FILE?.trim() || path.join(homedir(), ".config", "ce-arena", "revoked.json");
  return { mode, pub, revoked: createRevocationList(revokedFile) };
}

function withAuthRequired(raw: string, required: boolean): string {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  parsed.authRequired = required;
  return JSON.stringify(parsed);
}

function connFromWs(ws: WebSocket, gate: AuthGate, ip: string): HostConn {
  const texts: Array<(text: string) => void> = [];
  const closes: Array<() => void> = [];
  const queued: string[] = [];
  let admitted = gate.mode === "off";
  let closed = false;
  let checking = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const deliver = (text: string) => {
    for (const handler of texts) handler(text);
  };
  const disarm = () => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
  };
  const fail = (code: 4401 | 4403, reason: string) => {
    if (closed) return;
    closed = true;
    disarm();
    console.log(`[auth] reject code=${logField(reason)} ip=${logField(ip)}`);
    try {
      if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(code, reason);
    } catch {
      // The peer already went away.
    }
  };
  const conn: HostConn = {
    send(text) {
      if (ws.readyState === ws.OPEN) ws.send(text);
    },
    close() {
      if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close();
    },
    onText(handler) {
      texts.push(handler);
    },
    onClose(handler) {
      closes.push(handler);
    },
    isOpen() {
      return ws.readyState === ws.OPEN;
    },
  };
  const admit = (claims?: HostConn["claims"]) => {
    if (closed || admitted) return;
    admitted = true;
    disarm();
    if (claims) {
      conn.claims = claims;
      console.log(`[auth] ok sub=${logField(claims.sub)} role=${logField(claims.role)}`);
    }
    const pending = queued.splice(0);
    for (const text of pending) deliver(text);
  };
  const consider = () => {
    if (closed || admitted || checking || queued.length === 0) return;
    // Start at the first frame, not at accept. The browser sends hello from
    // onopen, and that callback can sit behind the first long render.
    if (timer === undefined) timer = setTimeout(() => fail(4401, "timeout"), AUTH_VERIFY_MS);
    checking = true;
    const first = queued[0]!;
    void checkHelloAuth(first, gate).then((result) => {
      checking = false;
      if (closed) return;
      if (!result.ok) {
        fail(result.code, result.reason);
        return;
      }
      admit(result.claims);
    }).catch(() => {
      checking = false;
      fail(4401, "bad-claims");
    });
  };

  ws.on("message", (data: Buffer | ArrayBuffer | Buffer[]) => {
    if (closed) return;
    const text = decodeWsData(data);
    if (admitted) {
      deliver(text);
      return;
    }
    queued.push(text);
    if (queued.length > AUTH_QUEUE_MAX) {
      fail(4401, "timeout");
      return;
    }
    consider();
  });
  ws.on("close", (code: number, reason: Buffer) => {
    closed = true;
    disarm();
    conn.closeEvent = { code, reason: reason.toString() };
    for (const handler of closes) handler();
  });
  return conn;
}

/**
 * Arena Host type.
 */
export type ArenaHost = {
  port: number;
  url: string;
  close: () => Promise<void>;
  /** PIDs of the running external NPC instances; absent when the launcher was not requested. */
  npcPids?: () => readonly number[];
};

/**
 * Arena Server Options type.
 */
export type ArenaServerOptions = {
  /** Disk arena root. `ARENA_GAME_ROOT` is the fallback. Omit both to load the installed game. */
  gameRoot?: string;
  /** Start the out-of-process NPC instances after the host listens (the 495). */
  npcInstances?: boolean;
  /** The operator-provisioned NPC token file; defaults to ARENA_NPC_TOKEN_FILE. */
  npcTokenFile?: string;
  /** The NPC supervisor's restart delay; defaults to 1 000 ms. */
  npcRestartMs?: number;
};

/** One out-of-process NPC instance: its host seat and the ce-bot argv. */
export type NpcLaunchSpec = {
  seat: number;
  name: string;
  teamId: string;
  teamFile: string;
  ceBot: string;
  cwd: string;
  args: readonly string[];
};

type NpcTeamFile = {
  id: string;
  members: Array<{ seat: number; name?: string }>;
};

/** The 498 ce-bot CLI's `--no-npcs`/`ARENA_NO_NPCS` switch. */
export function npcLauncherRequested(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (argv.includes("--no-npcs")) return false;
  const value = env.ARENA_NO_NPCS?.trim().toLowerCase();
  return value !== "1" && value !== "true";
}

function repoRoot(): string {
  return fileURLToPath(new URL("../..", import.meta.url));
}

function ceBotPath(): string {
  return join(repoRoot(), "packages/bot-client/dist/ce-bot.mjs");
}

/**
 * The external NPC plan: one ce-bot per host NPC, its team from the 4v4 team
 * files, and the team's reachable base places rotated by the seat within the
 * team (the 504: the 4 alpha/4 bravo start at different places).
 * @post The 4v4 team file with the most members at the seat wins; the host
 *       team is the file's id, never its display name; the ce-bot's model is
 *       the `npc-default` sentinel the host ignores, so an NPC keeps its model.
 *       Each seat's `--goal` is the team's `npcPatrolPlaces(loaded, team)`
 *       rotated by its index among the team's seats.
 */
export async function npcLaunchSpecs(opts: {
  loaded: LoadedArena;
  url: string;
  tokenFile: string;
  teamDir?: string;
  timeoutS?: number;
}): Promise<NpcLaunchSpec[]> {
  const teamDir = opts.teamDir ?? join(repoRoot(), "packages/bot-client/teams");
  const names = (await readdir(teamDir)).filter((name) => /^team-.*\.json$/.test(name)).sort();
  const teams: Array<NpcTeamFile & { path: string }> = [];
  for (const name of names) {
    const file = resolve(teamDir, name);
    try {
      const raw = JSON.parse(await readFile(file, "utf8")) as { id?: unknown; members?: unknown };
      if (typeof raw.id !== "string" || !Array.isArray(raw.members)) continue;
      const members = raw.members.flatMap((row) => {
        if (!row || typeof row !== "object" || Array.isArray(row)) return [];
        const rec = row as { seat?: unknown; name?: unknown };
        if (typeof rec.seat !== "number" || !Number.isInteger(rec.seat)) return [];
        return [{ seat: rec.seat, ...(typeof rec.name === "string" ? { name: rec.name } : {}) }];
      });
      teams.push({ id: raw.id, members, path: file });
    } catch {
      // A malformed team file is not an NPC roster; the seat has no team.
    }
  }
  const placesByTeam = new Map<string, string[]>();
  const timeoutS = opts.timeoutS ?? 86_400;
  const ceBot = ceBotPath();
  const cwd = repoRoot();
  const specs: NpcLaunchSpec[] = [];
  for (const agent of opts.loaded.agents) {
    if (agent.role === "player") continue;
    const candidates = teams.filter((team) => team.members.some((member) => member.seat === agent.id));
    const team = candidates.sort((a, b) => b.members.length - a.members.length || a.path.localeCompare(b.path))[0];
    if (!team) continue;
    const member = team.members.find((row) => row.seat === agent.id);
    if (!member) continue;
    const name = member.name && member.name.length > 0 ? member.name : `npc-${agent.id}`;
    let places = placesByTeam.get(team.id);
    if (places === undefined) {
      places = npcPatrolPlaces(opts.loaded, team.id);
      placesByTeam.set(team.id, places);
    }
    const seats = [...team.members].sort((a, b) => a.seat - b.seat);
    const offset = Math.max(0, seats.findIndex((row) => row.seat === agent.id));
    const rotated = places.length === 0 ? [] : places.map((_, index) => places[(index + offset) % places.length]!);
    const goal = `patrol:${rotated.join(",")}`;
    specs.push({
      seat: agent.id,
      name,
      teamId: team.id,
      teamFile: team.path,
      ceBot,
      cwd,
      args: [
        "run",
        "--url", opts.url,
        "--token-file", opts.tokenFile,
        "--name", name,
        "--model", "npc-default",
        "--role", "bot",
        "--seat", String(agent.id),
        "--team", team.path,
        "--goal", goal,
        "--brain", "brains/npc-default.json",
        "--brain-role", "npc",
        "--risk", "medium",
        "--timeout-s", String(timeoutS),
      ],
    });
  }
  return specs;
}

type NpcLauncher = {
  pids(): number[];
  stop(): Promise<void>;
};

const NPC_RESTART_MS = 1_000;
const NPC_STOP_GRACE_MS = 3_000;

/**
 * The supervisor: one child per NPC seat, restarted on exit while the host is
 * open. `stop` is final: no timer survives it.
 * @post A child's exit while running schedules one replacement; stop clears
 *       every timer and waits the grace, then SIGKILLs a straggler.
 */
function startNpcLauncher(specs: readonly NpcLaunchSpec[], restartMs = NPC_RESTART_MS): NpcLauncher {
  const children = new Map<number, ChildProcess>();
  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  let stopping = false;
  const start = (spec: NpcLaunchSpec): void => {
    if (stopping) return;
    const child = spawn(process.execPath, [spec.ceBot, ...spec.args], {
      cwd: spec.cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.set(spec.seat, child);
    const prefix = `[npc:${spec.seat}] `;
    // The 8 ce-bot instances are verbose (plan/patrol/POR lines). Keep the host
    // console for the launcher lifecycle and errors; the child chatter goes to
    // ARENA_NPC_LOG_FILE when set, otherwise the verbose stdout is dropped.
    const chatter = process.env.ARENA_NPC_LOG_FILE;
    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (!chatter) return;
      for (const line of String(chunk).split(/\r?\n/)) if (line.length > 0) appendFileSync(chatter, prefix + line + "\n");
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      for (const line of String(chunk).split(/\r?\n/)) if (line.length > 0) {
        if (chatter) appendFileSync(chatter, prefix + line + "\n");
        console.error(prefix + line);
      }
    });
    child.on("error", (err) => {
      console.error(`${prefix}spawn failed: ${err.message}`);
    });
    child.on("close", (code, signal) => {
      if (children.get(spec.seat) === child) children.delete(spec.seat);
      if (stopping) return;
      console.log(`${prefix}exit code=${code ?? "none"} signal=${signal ?? "none"}; restarting in ${restartMs} ms`);
      const timer = setTimeout(() => {
        timers.delete(spec.seat);
        start(spec);
      }, restartMs);
      timer.unref?.();
      timers.set(spec.seat, timer);
    });
  };
  for (const spec of specs) start(spec);
  return {
    pids() {
      return [...children.values()].map((child) => child.pid).filter((pid): pid is number => typeof pid === "number");
    },
    async stop() {
      stopping = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      const live = [...children.values()];
      for (const child of live) child.kill("SIGTERM");
      const deadline = Date.now() + NPC_STOP_GRACE_MS;
      while (live.some((child) => child.exitCode === null && child.signalCode === null) && Date.now() < deadline) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 25));
      }
      for (const child of live) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      children.clear();
    },
  };
}

/**
 * Start the 495 launcher after the host listens.
 * @post A missing/unreadable token, fewer than two team places (the union of
 *       the teams' reachable bases), a missing bundle or an uncovered NPC seat
 *       halts the launcher (not the host) with one log line; otherwise one
 *       ce-bot per NPC seat runs under the supervisor.
 */
async function launchNpcInstances(
  loaded: LoadedArena,
  url: string,
  opts: ArenaServerOptions,
  gate: AuthGate,
): Promise<NpcLauncher | undefined> {
  const raw = opts.npcTokenFile ?? process.env.ARENA_NPC_TOKEN_FILE;
  if (raw === undefined || raw.trim() === "") {
    console.log(`[npc] launcher halted: ARENA_NPC_TOKEN_FILE is missing${gate.mode === "required" ? " (ARENA_AUTH=required needs an operator token)" : ""}`);
    return undefined;
  }
  const tokenFile = resolve(raw.trim());
  try {
    await readFile(tokenFile);
  } catch {
    console.log(`[npc] launcher halted: ARENA_NPC_TOKEN_FILE is not readable: ${tokenFile}`);
    return undefined;
  }
  const places = npcPatrolPlaces(loaded);
  if (places.length < 2) {
    console.log(`[npc] launcher halted: fewer than two host places (${places.length})`);
    return undefined;
  }
  const ceBot = ceBotPath();
  try {
    await stat(ceBot);
  } catch {
    console.log(`[npc] launcher halted: the ce-bot bundle is missing: ${ceBot}; run npm run build`);
    return undefined;
  }
  let specs: NpcLaunchSpec[];
  try {
    specs = await npcLaunchSpecs({ loaded, url, tokenFile });
  } catch (err) {
    console.log(`[npc] launcher halted: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
  const npcCount = loaded.agents.filter((agent) => agent.role !== "player").length;
  if (specs.length !== npcCount) {
    console.log(`[npc] launcher halted: the team files cover ${specs.length}/${npcCount} NPC seats`);
    return undefined;
  }
  const launcher = startNpcLauncher(specs, opts.npcRestartMs);
  console.log(`[npc] launcher started instances=${specs.length} seats=${specs.map((spec) => spec.seat).join(",")} places=${places.length}`);
  return launcher;
}

/**
 * Starts Arena Server.
 * @invariant With `opts.npcInstances`, one ce-bot child per host NPC is spawned
 *            from the team's reachable places rotated by seat and redirected
 *            seat/team; a missing token file halts the launcher, and close stops
 *            every child
 *            (test: the_launcher_spawns_external_npc_seats).
 */
export async function startArenaServer(
  port = Number(process.env.PORT ?? 4173),
  holdNpcs = false,
  opts?: ArenaServerOptions,
): Promise<ArenaHost> {
  const gate = await openAuthGate();
  const gameRoot = opts?.gameRoot || process.env.ARENA_GAME_ROOT || undefined;
  const loaded = gameRoot ? loadArena(nodeGameFiles(gameRoot)) : loadArena();
  const host = createArenaHost(loaded, { holdNpcs });
  await host.sceneGraphReady;
  const arenaJson = withAuthRequired(host.arenaJson, gate.mode === "required");

  const httpServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/arena.json") {
      send(res, 200, arenaJson, "application/json");
      return;
    }
    if (url.pathname === "/scene-graph.json") {
      const header = req.headers.authorization;
      const result = await checkSceneGraphAuth(Array.isArray(header) ? header[0] : header, gate);
      if (!result.ok) {
        send(res, result.status, result.status === 401 ? "unauthorized" : "forbidden", "text/plain; charset=utf-8");
        return;
      }
      const body = host.sceneGraphJson;
      const hash = host.sceneGraphHash;
      if (!body || !hash) {
        send(res, 404, "not found", "text/plain; charset=utf-8");
        return;
      }
      send(res, 200, body, "application/json", { etag: `"${hash}"` });
      return;
    }
    if (url.pathname === "/regions.json") {
      const header = req.headers.authorization;
      const result = await checkSceneGraphAuth(Array.isArray(header) ? header[0] : header, gate);
      if (!result.ok) {
        send(res, result.status, result.status === 401 ? "unauthorized" : "forbidden", "text/plain; charset=utf-8");
        return;
      }
      const body = host.regionsJson;
      const hash = host.regionsHash;
      if (!body || !hash) {
        send(res, 404, "not found", "text/plain; charset=utf-8");
        return;
      }
      send(res, 200, body, "application/json", { etag: `"${hash}"` });
      return;
    }
    if (req.method === "POST" && url.pathname === "/qa/snapshots") {
      try {
        const header = req.headers.authorization;
        const auth = await checkQaSnapshotAuth(Array.isArray(header) ? header[0] : header, gate);
        const uploaded = await readLimited(req, QA_SNAP_MAX);
        if (!auth.ok) {
          send(res, auth.status, auth.status === 401 ? "unauthorized" : "forbidden", "text/plain; charset=utf-8");
          return;
        }
        if (!isPngContentType(req.headers["content-type"]) || !uploaded || !isPng(uploaded)) {
          send(res, 400, "invalid", "text/plain; charset=utf-8");
          return;
        }
        const saved = await writeQaSnapshot(uploaded);
        send(res, 200, JSON.stringify({ ok: true, id: saved.id, url: `/qa-snaps/${saved.id}.png` }), "application/json");
      } catch {
        if (!res.headersSent) send(res, 500, "unavailable", "text/plain; charset=utf-8");
      }
      return;
    }
    const rel = url.pathname === "/" ? "index.html" : url.pathname === "/play" ? "landing-page.html" : url.pathname;
    const file = fileUnderWeb(rel);
    if (!file) {
      send(res, 404, "not found", "text/plain; charset=utf-8");
      return;
    }
    try {
      const info = await stat(file);
      if (!info.isFile()) {
        send(res, 404, "not found", "text/plain; charset=utf-8");
        return;
      }
      const bytes = await readFile(file);
      send(res, 200, bytes, types[extname(file)] ?? "application/octet-stream");
    } catch {
      send(res, 404, "not found", "text/plain; charset=utf-8");
    }
  });

  const wss = new WebSocketServer({ server: httpServer });
  wss.on("connection", (ws, req) => {
    host.attach(connFromWs(ws, gate, peerIp(req)));
  });

  await new Promise<void>((resolveListen, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, "127.0.0.1", () => resolveListen());
  });
  const address = httpServer.address();
  const bound = typeof address === "object" && address ? address.port : port;

  const url = `http://127.0.0.1:${bound}`;
  let launcher: NpcLauncher | undefined;
  if (opts?.npcInstances === true) {
    launcher = await launchNpcInstances(loaded, url, opts, gate);
  }
  return {
    port: bound,
    url,
    ...(opts?.npcInstances === true ? { npcPids: () => launcher?.pids() ?? [] } : {}),
    close: async () => {
      host.stop();
      await launcher?.stop();
      wss.close();
      await new Promise<void>((resolveClose, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolveClose()));
      });
    },
  };
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
//TODO: remove - profiling
/*
  process.once('SIGINT', () => {
  console.log('\nStopping; writing CPU profile...');
  process.exit(130);
});
*/
  const host = await startArenaServer(undefined, true, {
    npcInstances: npcLauncherRequested(process.argv, process.env),
  });
  console.log(JSON.stringify({ url: host.url, ws: host.url.replace(/^http/, "ws") }));
}
