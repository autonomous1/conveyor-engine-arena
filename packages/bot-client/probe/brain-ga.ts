/**
 * Task 241 P3 — the in-process seeded GA harness.
 *
 * One match = a fresh `loadArena()` (the host's wander seed is fixed in
 * `game.ts`), an in-process `createArenaHost`, a `memoryPair()` transport, and one
 * bot session running a fixed-duration `hunt`. The bot's brain is a genome variant
 * of `soldier-default` written under `plan/dsh-tasks/logs/241-genomes/` (never
 * `brains/`).
 *
 * This is a **production probe** by nature (D16): it measures the selected brain
 * through the production command host, so it imports `src/` behaviour on purpose.
 *
 * `connectBot` fetches `/arena.json` over HTTP before it opens the socket, so the
 * harness runs a throwaway 127.0.0.1 server that serves the in-process host's
 * `arenaJson`; the socket itself is the memory pair (no WebSocket, no arena seat,
 * no build, no token).
 *
 * Run: npm run probe -- --tree proto brain-ga.ts --genome brains/soldier-default.json --repeats 3 --seconds 60
 *      npm run probe -- --tree proto brain-ga.ts --sweep --seconds 60
 */
import { createServer, type Server } from "node:http";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { memoryPair, type TransportSocket } from "conveyor-engine-transport-ws";
import { loadArena } from "../../../src/server/world-loader.ts";
import { createArenaHost, type HostConn } from "../../../src/server/arena-host.ts";
import { connectBot, type BotSession } from "../src/connection.ts";
import { createCommandHost } from "../src/commands.ts";
import { loadBrain } from "../src/brain-json.ts";
import type { SocketLike, SocketEvent } from "../src/socket.ts";

const argv = process.argv.slice(2);
const arg = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const SECONDS = Number(arg("seconds") ?? 60);
const REPEATS = Number(arg("repeats") ?? 3);
const GENOME = arg("genome") ?? "brains/soldier-default.json";
const SWEEP = argv.includes("--sweep");
/** Optional ammo-crate pin for the preload (the first scan can be a locked room). */
const PRELOAD_CRATE = arg("crate");
const LOG_DIR = "plan/dsh-tasks/logs";
const GENOME_DIR = `${LOG_DIR}/241-genomes`;
const NDJSON = `${LOG_DIR}/241-sweep.ndjson`;
mkdirSync(GENOME_DIR, { recursive: true });

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The engine's fixed wander seed (`src/server/game.ts`); not a harness option. */
const SEED = 20_260_917;

/** The five genome axes: a JSON path into the brain file and 2 values each. */
const GENES: Array<{ path: string; values: number[] }> = [
  { path: "policy.params.fireS", values: [6, 10] },
  { path: "doctrine.attack.retreatHp", values: [15, 35] },
  { path: "doctrine.executors.defend.radiusM", values: [10, 50] },
  { path: "doctrine.plan.replanMs", values: [2_000, 8_000] },
  { path: "doctrine.attack.fireMinM", values: [8, 16] },
];

// ---- the wire adapters (TransportSocket <-> the bot and the host) ----------
function botSocket(transport: TransportSocket): SocketLike {
  const handlers = new Map<string, Array<(ev: SocketEvent) => void>>();
  const fire = (type: string, ev: SocketEvent): void => {
    for (const handler of handlers.get(type) ?? []) handler(ev);
  };
  let open = true;
  transport.onMessage((text) => fire("message", { data: text }));
  transport.onClose(() => {
    if (!open) return;
    open = false;
    fire("close", { code: 1000, reason: "" });
  });
  return {
    get readyState() {
      return open ? 1 : 3;
    },
    send(data: string) {
      if (open) transport.send(data);
    },
    close() {
      if (!open) return;
      open = false;
      transport.close();
    },
    addEventListener(type: string, handler: (ev: SocketEvent) => void) {
      const list = handlers.get(type) ?? [];
      list.push(handler);
      handlers.set(type, list);
      // The memory pair is already open: fire the bot's "open" on the next tick.
      if (type === "open") setTimeout(() => { if (open) handler({}); }, 0);
    },
  };
}

function hostConn(transport: TransportSocket): HostConn {
  const texts: Array<(text: string) => void> = [];
  const closes: Array<() => void> = [];
  let open = true;
  transport.onMessage((text) => texts.forEach((h) => h(text)));
  transport.onClose(() => {
    if (!open) return;
    open = false;
    closes.forEach((h) => h());
  });
  return {
    send(text) {
      if (open) transport.send(text);
    },
    close() {
      if (!open) return;
      open = false;
      transport.close();
    },
    onText(handler) {
      texts.push(handler);
    },
    onClose(handler) {
      closes.push(handler);
    },
    isOpen() {
      return open;
    },
  };
}

/** Write a genome variant with one JSON path set, and load it. */
function genomeFile(basePath: string, gene: string, value: number): { path: string; id: string } {
  const base = JSON.parse(readFileSync(basePath, "utf8")) as Record<string, unknown>;
  const parts = gene.split(".");
  let cursor: Record<string, unknown> = base;
  for (const part of parts.slice(0, -1)) {
    const next = cursor[part];
    if (typeof next !== "object" || next === null) throw new Error(`genome ${gene}: no ${part}`);
    cursor = next as Record<string, unknown>;
  }
  const leaf = parts[parts.length - 1]!;
  if (typeof cursor[leaf] !== "number") throw new Error(`genome ${gene}: leaf is not a number`);
  cursor[leaf] = value;
  const tag = gene.replace(/[^a-z0-9]+/gi, "-");
  const path = `${GENOME_DIR}/${tag}=${value}.json`;
  writeFileSync(path, `${JSON.stringify(base, null, 2)}\n`);
  return { path, id: String(base.id ?? "genome") };
}

const reconnectWhy = (r: { ok: boolean; why?: string }): string => (r.ok ? "-" : r.why ?? "?");

type MatchResult = {
  kills: number;
  shots: number;
  deaths: number;
  ok: boolean;
  why: string;
  armMs: number;
  wallMs: number;
};

/**
 * Run one in-process match: fresh host + pair + HTTP shim + one bot hunt.
 * @post The host, the HTTP shim and both transport ends are closed, even on error.
 */
async function match(genomePath: string, label: string): Promise<MatchResult> {
  const started = Date.now();
  const consoleLog = console.log;
  console.log = (...args: unknown[]) => console.error(...args); // loadArena's prop spam
  const loaded = loadArena();
  console.log = consoleLog;
  const host = createArenaHost(loaded, { grantSceneGraph: true });
  await host.sceneGraphReady;
  const pair = memoryPair();
  host.attach(hostConn(pair.server));
  const http: Server = createServer((req, res) => {
    if (req.url === "/arena.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(host.arenaJson);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const port = (http.address() as { port: number }).port;
  let session: BotSession | undefined;
  const brain = loadBrain(genomePath, (line) => console.error(`${label} ${line}`));
  const result: MatchResult = { kills: 0, shots: 0, deaths: 0, ok: false, why: "-", armMs: 0, wallMs: 0 };
  try {
    session = await connectBot({
      url: `http://127.0.0.1:${port}`,
      token: "",
      name: `ga-${label}`,
      role: undefined,
      openSocket: () => botSocket(pair.client),
      onLog: (line) => console.error(`${label} [conn] ${line}`),
    });
    const world = session.world;
    const joinAt = Date.now();
    while ((!world.self() || !world.sceneGraph()) && Date.now() - joinAt < 15_000) await sleep(50);
    if (!world.self()) {
      result.why = "no-self";
      return result;
    }
    const cmd = createCommandHost({
      session,
      log: (line) => console.error(`${label} ${line}`),
      doctrine: brain.doctrine,
      ...(brain.policy ? { policy: brain.policy } : {}),
    });
    const key = await cmd.dispatch({ id: `${label}-key`, name: "getkey", args: {} });
    const arm = await cmd.dispatch({ id: `${label}-arm`, name: "arm", args: {} });
    result.armMs = Date.now() - started;
    if (!arm.ok) {
      result.why = `not-armed:${arm.why}`;
      return result;
    }
    void key;
    // Load ammo BEFORE the measured window: the bot spawns with 0 and the first
    // reload attempts can take ~40 s (locked rooms), which would eat the match.
    const reload = await cmd.dispatch({ id: `${label}-reload`, name: "reload", args: PRELOAD_CRATE ? { crate: PRELOAD_CRATE } : {} });
    console.error(`${label} preload ok=${reload.ok ? 1 : 0} ammo=${world.ammo()} why=${reload.ok ? "-" : reload.why}`);
    if (world.ammo() <= 0) {
      // The hunt's own deadline is not enforced inside its reload cycle (one
      // match ran 566 s with ammo 0), so a failed preload is a 0-score match,
      // not a 10-minute one.
      result.why = `no-ammo:${reload.ok ? "-" : reconnectWhy(reload)}`;
      return result;
    }
    const hunt = await cmd.dispatch({ id: `${label}-hunt`, name: "hunt", args: { minutes: SECONDS / 60 } });
    const data = (hunt.ok ? hunt.data : undefined) as { kills?: number; shots?: number; hp?: number | null } | undefined;
    result.kills = data?.kills ?? 0;
    result.shots = data?.shots ?? 0;
    result.deaths = world.health?.()?.dead === true || (!hunt.ok && "why" in hunt && hunt.why === "died") ? 1 : 0;
    result.ok = hunt.ok;
    result.why = hunt.ok ? "-" : "why" in hunt ? hunt.why : "?";
  } catch (err) {
    result.why = `error:${err instanceof Error ? err.message : String(err)}`;
  } finally {
    session?.close();
    await sleep(200);
    http.close();
    host.stop();
    result.wallMs = Date.now() - started;
  }
  return result;
}

/** One ndjson row + the human line. */
function record(row: Record<string, unknown>): void {
  appendFileSync(NDJSON, `${JSON.stringify(row)}\n`);
  console.log(`GA row gene=${String(row.gene)} value=${String(row.value)} fitness=${String(row.fitness)} kills=${String(row.kills)} deaths=${String(row.deaths)} shots=${String(row.shots)} wallMs=${String(row.wallMs)}`);
}

const fitnessOf = (r: MatchResult): number => r.kills - 0.5 * r.deaths;

// ---- modes ----------------------------------------------------------------
if (SWEEP) {
  const base = loadBrain(GENOME);
  const baseline = await match(GENOME, "baseline");
  record({ genome: base.id, gene: "-", value: "-", seed: SEED, durationMs: SECONDS * 1000, kills: baseline.kills, deaths: baseline.deaths, shots: baseline.shots, fitness: fitnessOf(baseline), wallMs: baseline.wallMs, why: baseline.why });
  for (const gene of GENES) {
    for (const value of gene.values) {
      const variant = genomeFile(GENOME, gene.path, value);
      const r = await match(variant.path, `${gene.path}=${value}`);
      record({ genome: variant.id, gene: gene.path, value, seed: SEED, durationMs: SECONDS * 1000, kills: r.kills, deaths: r.deaths, shots: r.shots, fitness: fitnessOf(r), wallMs: r.wallMs, why: r.why });
    }
    const rows = readFileSync(NDJSON, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { gene: string; fitness: number });
    const mine = rows.filter((row) => row.gene === gene.path);
    if (mine.length > 0) console.log(`GA summary gene=${gene.path} values=${mine.map((row) => row.fitness).join(",")} spread=${(Math.max(...mine.map((r2) => r2.fitness)) - Math.min(...mine.map((r2) => r2.fitness))).toFixed(2)}`);
  }
  process.exit(0);
}

// repeatability (also the default)
const brain = loadBrain(GENOME);
const scores: number[] = [];
for (let i = 1; i <= REPEATS; i += 1) {
  const r = await match(GENOME, `repeat-${i}`);
  const fitness = fitnessOf(r);
  scores.push(fitness);
  console.log(`GA seed=${SEED} genome=${brain.id} match=${i}`);
  record({ genome: brain.id, gene: "-", value: "-", seed: SEED, durationMs: SECONDS * 1000, kills: r.kills, deaths: r.deaths, shots: r.shots, fitness, wallMs: r.wallMs, why: r.why });
}
const spread = Math.max(...scores) - Math.min(...scores);
console.log(`GA repeat genome=${brain.id} scores=${scores.join(",")} spread=${spread.toFixed(2)} wallMs=${scores.length}`);
process.exit(0);
