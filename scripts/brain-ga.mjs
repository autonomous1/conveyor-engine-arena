#!/usr/bin/env node
/**
 * The P3 GA harness in its production home (task 242).
 *
 * One match = a fresh in-process host (`loadArena` + `createArenaHost`, the
 * engine's wander seed is fixed in `game.ts`), a `memoryPair()` transport, and
 * one bot session running a fixed-duration `hunt`. `connectBot` fetches
 * `/arena.json` first, so a throwaway 127.0.0.1 server serves the in-process
 * host's arena JSON; the socket is the memory pair (no WebSocket, no seat, no
 * build, no token).
 *
 * The genome is applied in memory through `setGene` (never a written variant
 * file, never `brains/`). Results go to `plan/dsh-tasks/logs/brain-ga-*.ndjson`.
 *
 * Run: npm run brain:ga -- --genome brains/soldier-default.json --seed 20260917 --repeats 3 --seconds 60
 *      npm run brain:ga -- --genome brains/soldier-default.json --seed 20260917 --sweep <file> --seconds 60
 *      npm run brain:ga -- --dry-run --genome brains/soldier-default.json --seed 1
 *
 * Provenance: the task-241 P3 harness is the prototype; this file re-expresses
 * its operations against `src/` with a required seed, a sweep file, a dry-run
 * and no variant writes. The P3 report's caveats (noise, no clock injection, the
 * engine seed is fixed) are documented in brains/README.md.
 */
import { createServer } from "node:http";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { memoryPair } from "conveyor-engine-transport-ws";
import { loadArena } from "../src/server/world-loader.ts";
import { createArenaHost } from "../src/server/arena-host.ts";
import { connectBot } from "../packages/bot-client/src/connection.ts";
import { createCommandHost } from "../packages/bot-client/src/commands.ts";
import { loadBrain } from "../packages/bot-client/src/brain-json.ts";
import { GENE_PATHS, setGene } from "../packages/bot-client/src/brain-genome.ts";

const argv = process.argv.slice(2);
const arg = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const DRY_RUN = argv.includes("--dry-run");
const GENOME = arg("genome") ?? "brains/soldier-default.json";
const SECONDS = Number(arg("seconds") ?? 60);
const REPEATS = Number(arg("repeats") ?? 3);
const SEED_RAW = arg("seed");
const SWEEP_FILE = arg("sweep");
const PRELOAD_CRATE = arg("crate");
const LOG_DIR = "plan/dsh-tasks/logs";
const ENGINE_SEED = 20_260_917; // `splitMix(20260917)` in src/server/game.ts (fixed; F7)
const STAMP = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const NDJSON = `${LOG_DIR}/brain-ga-${STAMP}.ndjson`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fitnessOf = (row) => row.kills - 0.5 * row.deaths;

if (SEED_RAW === undefined || SEED_RAW === "") {
  console.error("brain:ga: --seed is required (the engine's wander seed is fixed at 20260917)");
  process.exit(2);
}
const SEED = Number(SEED_RAW);
if (!Number.isFinite(SEED)) {
  console.error(`brain:ga: bad seed ${SEED_RAW}`);
  process.exit(2);
}
if (SEED !== ENGINE_SEED) console.error(`GA warn seed=${SEED} engine=${ENGINE_SEED} (the engine seed is fixed; F7)`);

function sweepGenes() {
  if (SWEEP_FILE === undefined) return [];
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(SWEEP_FILE, "utf8"));
  } catch (err) {
    console.error(`brain:ga: --sweep ${SWEEP_FILE}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  const genes = Array.isArray(parsed?.genes) ? parsed.genes : [];
  if (genes.length === 0) {
    console.error(`brain:ga: --sweep ${SWEEP_FILE}: expected {genes:[{path,values}]}`);
    process.exit(1);
  }
  for (const row of genes) {
    if (!(GENE_PATHS.includes(row?.path))) {
      console.error(`brain:ga: --sweep ${SWEEP_FILE}: unknown gene ${String(row?.path)} (known: ${GENE_PATHS.join(", ")})`);
      process.exit(1);
    }
    if (!Array.isArray(row.values) || row.values.length === 0 || row.values.some((v) => typeof v !== "number" || !Number.isFinite(v))) {
      console.error(`brain:ga: --sweep ${SWEEP_FILE}: ${row.path} values must be a non-empty finite-number array`);
      process.exit(1);
    }
  }
  return genes;
}

const BASE = loadBrain(GENOME);
const GENES = sweepGenes();

if (DRY_RUN) {
  console.log(`GA dry-run genome=${BASE.id} path=${GENOME} seed=${SEED} engine=${ENGINE_SEED}`);
  for (const gene of GENES) {
    for (const value of gene.values) {
      const variant = setGene(BASE, gene.path, value);
      console.log(`GA dry-run genome=${variant.id} gene=${gene.path} value=${value}`);
    }
  }
  process.exit(0);
}

// ---- the wire adapters (TransportSocket <-> the bot and the host) ----------
function botSocket(transport) {
  const handlers = new Map();
  const fire = (type, ev) => {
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
    send(data) {
      if (open) transport.send(data);
    },
    close() {
      if (!open) return;
      open = false;
      transport.close();
    },
    addEventListener(type, handler) {
      const list = handlers.get(type) ?? [];
      list.push(handler);
      handlers.set(type, list);
      if (type === "open") setTimeout(() => { if (open) handler({}); }, 0);
    },
  };
}

function hostConn(transport) {
  const texts = [];
  const closes = [];
  let open = true;
  transport.onMessage((text) => texts.forEach((handler) => handler(text)));
  transport.onClose(() => {
    if (!open) return;
    open = false;
    closes.forEach((handler) => handler());
  });
  return {
    send(text) { if (open) transport.send(text); },
    close() { if (!open) return; open = false; transport.close(); },
    onText(handler) { texts.push(handler); },
    onClose(handler) { closes.push(handler); },
    isOpen() { return open; },
  };
}

function record(row) {
  mkdirSync(LOG_DIR, { recursive: true });
  appendFileSync(NDJSON, `${JSON.stringify(row)}\n`);
  console.log(`GA row genome=${String(row.genome)} gene=${String(row.gene)} value=${String(row.value)} seed=${row.seed} fitness=${row.fitness} kills=${row.kills} deaths=${row.deaths} shots=${row.shots} wallMs=${row.wallMs} why=${String(row.why)}`);
}

/**
 * Run one in-process match for a brain, from the genome variant (already loaded).
 * @post The host, the HTTP shim and both transport ends are closed, even on error.
 */
async function match(brain, label) {
  const started = Date.now();
  const consoleLog = console.log;
  console.log = (...args) => console.error(...args); // loadArena's prop spam
  const loaded = loadArena();
  console.log = consoleLog;
  const host = createArenaHost(loaded, { grantSceneGraph: true });
  await host.sceneGraphReady;
  const pair = memoryPair();
  host.attach(hostConn(pair.server));
  const http = createServer((req, res) => {
    if (req.url === "/arena.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(host.arenaJson);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  const port = http.address().port;
  let session;
  const result = { kills: 0, shots: 0, deaths: 0, ok: false, why: "-", wallMs: 0 };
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
    await cmd.dispatch({ id: `${label}-key`, name: "getkey", args: {} });
    const arm = await cmd.dispatch({ id: `${label}-arm`, name: "arm", args: {} });
    if (!arm.ok) {
      result.why = `not-armed:${arm.why}`;
      return result;
    }
    const reload = await cmd.dispatch({ id: `${label}-reload`, name: "reload", args: PRELOAD_CRATE ? { crate: PRELOAD_CRATE } : {} });
    console.error(`${label} preload ok=${reload.ok ? 1 : 0} ammo=${world.ammo()} why=${reload.ok ? "-" : reload.why}`);
    if (world.ammo() <= 0) {
      result.why = `no-ammo:${reload.ok ? "-" : reload.why}`;
      return result;
    }
    const hunt = await cmd.dispatch({ id: `${label}-hunt`, name: "hunt", args: { minutes: SECONDS / 60 } });
    const data = hunt.ok ? hunt.data : undefined;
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

async function runOne(brain, label, gene, value) {
  const r = await match(brain, label);
  const row = {
    genome: brain.id,
    gene: gene ?? "-",
    value: value ?? "-",
    seed: SEED,
    engineSeed: ENGINE_SEED,
    seconds: SECONDS,
    kills: r.kills,
    deaths: r.deaths,
    shots: r.shots,
    fitness: fitnessOf(r),
    wallMs: r.wallMs,
    why: r.why,
  };
  record(row);
  return row;
}

// ---- the sweep: baseline + one match per (gene, value) ---------------------
if (GENES.length > 0) {
  await runOne(BASE, "baseline", "-", "-");
  for (const gene of GENES) {
    const rows = [];
    for (const value of gene.values) {
      const variant = setGene(BASE, gene.path, value);
      rows.push(await runOne(variant, `${gene.path}=${value}`, gene.path, value));
    }
    const fits = rows.map((row) => row.fitness);
    console.log(`GA summary gene=${gene.path} values=${fits.join(",")} spread=${(Math.max(...fits) - Math.min(...fits)).toFixed(2)}`);
  }
  process.exit(0);
}

// ---- repeatability (the default mode) -------------------------------------
const scores = [];
for (let i = 1; i <= REPEATS; i += 1) {
  const row = await runOne(BASE, `repeat-${i}`, "-", "-");
  scores.push(row.fitness);
}
const spread = Math.max(...scores) - Math.min(...scores);
console.log(`GA repeat genome=${BASE.id} seed=${SEED} scores=${scores.join(",")} spread=${spread.toFixed(2)} rows=${NDJSON}`);
process.exit(0);
