#!/usr/bin/env node
/**
 * The P3 GA harness in its production home (task 242) + the G0 match-v2
 * telemetry (task 290).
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
 * G0 (290): the row is match-v2. The host's `telemetry.snapshot()` carries the
 * fire/hit/wound/death rows (damage dealt/taken, hp transitions); the command
 * host's log carries `stuck`, `no plan:`, `DOORSTEP … failed`, the `plan done
 * <ms>` timings and the `HUNT` lines. `--screen` is a 20 s screening match.
 *
 * Run: npm run brain:ga -- --genome brains/soldier-default.json --seed 20260917 --repeats 3 --seconds 60
 *      npm run brain:ga -- --genome brains/soldier-default.json --seed 20260917 --screen --repeats 3
 *      npm run brain:ga -- --genome brains/soldier-default.json --seed 20260917 --sweep <file> --seconds 60
 *      npm run brain:ga -- --dry-run --genome brains/soldier-default.json --seed 1
 *
 * Provenance: the task-241 P3 harness is the prototype; this file re-expresses
 * its operations against `src/` with a required seed, a sweep file, a dry-run
 * and no variant writes. The P3 report's caveats (noise, no clock injection, the
 * engine seed is fixed) are documented in brains/README.md.
 */
import { createServer } from "node:http";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { memoryPair } from "conveyor-engine-transport-ws";
import { loadArena } from "../src/server/world-loader.ts";
import { createArenaHost } from "../src/server/arena-host.ts";
import { connectBot } from "../packages/bot-client/src/connection.ts";
import { createCommandHost } from "../packages/bot-client/src/commands.ts";
import { loadBrain, canonicalJson } from "../packages/bot-client/src/brain-json.ts";
import { GENE_PATHS, GENE_SPECS, getGene, setGene } from "../packages/bot-client/src/brain-genome.ts";
import { CAMPAIGN_WEIGHTS, ROBUST_LAMBDA, rankCampaign, rankingTable, robustScore, rowFitness, successiveHalving } from "./ga-score.mjs";
import { runSearch } from "./ga-search.mjs";

const LOG_DIR = "plan/dsh-tasks/logs";
const ENGINE_SEED = 20_260_917; // `splitMix(20260917)` in src/server/game.ts (fixed; F7)
const STAMP = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const NDJSON = `${LOG_DIR}/brain-ga-${STAMP}.ndjson`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** The host clock the command host runs on (291's `now` hook); the GA default is wall time. */
const clock = () => Date.now();
const fitnessOf = (row) => row.kills - 0.5 * row.deaths;
const hashOf = (brain) => createHash("sha256").update(canonicalJson(brain)).digest("hex");

/** Nearest-rank percentile; `null` for an empty sample. */
export function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const at = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[at];
}

/**
 * The bot-derived counters from the command host's log (already timestamped).
 * @post `firstKillT` is the `HUNT result … kills=1` line (the first kill), not the
 *       first target seen; `planMs` is every `plan done <ms>` sample.
 */
export function deriveBotCounters(lines) {
  const planMs = [];
  let stuck = 0;
  let noPlan = 0;
  let doorFails = 0;
  let shots = 0;
  let firstKillT;
  let huntElapsedS;
  for (const { t, line } of lines) {
    if (line.includes("stuck: ")) stuck += 1;
    if (line.includes("no plan: ")) noPlan += 1;
    if (/DOORSTEP .*phase=failed/.test(line)) doorFails += 1;
    const plan = /plan done (\d+)ms/.exec(line);
    if (plan) planMs.push(Number(plan[1]));
    if (line.includes("attack: fire")) shots += 1;
    if (firstKillT === undefined && /HUNT result .*kills=1\b/.test(line)) firstKillT = t;
    const elapsed = /HUNT end .* elapsed=([\d.]+)s/.exec(line);
    if (elapsed) huntElapsedS = Number(elapsed[1]);
  }
  return { stuck, noPlan, doorFails, planMs, shots, firstKillT, huntElapsedS };
}

/** The arm's genome: the incumbent's values, the champion's genome, or the probe regime. */
export function armGenome(arm, start, champion) {
  if (arm === "incumbent") return { ...start };
  if (arm === "champion") return { ...champion };
  if (arm === "retreat-threats-99") {
    // The 298 probe's setting: no retreat at 2 threats, and the wider fire band.
    return { ...start, "doctrine.attack.retreatThreats": 99, "doctrine.attack.fireMaxM": 40 };
  }
  throw new Error(`unknown arm ${arm}`);
}

/** A `no-self`/`not-armed`/`no-ammo`/`error` result is invalid; a death is not. */
function invalidOf(why) {
  if (why === "bad-args") return "bad-args:command-rejected";
  if (why === "no-self" || why.startsWith("no-self:")) return "no-self";
  if (why.startsWith("not-armed")) return why;
  if (why.startsWith("no-ammo")) return why;
  if (why.startsWith("error:")) return why;
  return null;
}

/**
 * Build one match-v2 row (research §3.1) from the host telemetry, the hunt result
 * and the bot-derived counters.
 * @post Every field is present; an invalid run keeps its rows and names the
 *       reason instead of being dropped; `snapshot` rows are not mutated.
 */
export function buildMatchRow(input) {
  const {
    brain, resolvedHash, genome, seed, durationS, mode, opponents, matchId, self,
    result, telemetry, counters, huntStart,
  } = input;
  const damage = telemetry?.damage ?? [];
  const health = telemetry?.health ?? [];
  const selfRows = self === undefined ? [] : health.filter((row) => row.entity === self);
  const hpStart = selfRows.length > 0 ? selfRows[0].hp : (result.hp ?? 100);
  const hpEnd = self === undefined ? (result.hp ?? hpStart) : (selfRows.at(-1)?.hp ?? result.hp ?? hpStart);
  const hpMin = selfRows.reduce((min, row) => Math.min(min, row.hp), hpStart);
  const damageDealt = damage.filter((row) => row.shooter === self).reduce((sum, row) => sum + row.amount, 0);
  const damageTaken = damage.filter((row) => row.target === self).reduce((sum, row) => sum + row.amount, 0);
  const invalid = invalidOf(result.why);
  const kills = result.kills;
  const deaths = result.deaths;
  const elapsedS = counters.huntElapsedS ?? result.wallMs / 1000;
  const firstKillS = counters.firstKillT === undefined || huntStart === undefined
    ? null
    : Number(((counters.firstKillT - huntStart) / 1000).toFixed(2));
  return {
    v: 2,
    brain,
    resolvedHash,
    genome,
    seed,
    durationS,
    mode,
    opponents,
    matchId,
    kills,
    deaths,
    shots: result.shots,
    hits: telemetry?.hits ?? 0,
    damageDealt,
    damageTaken,
    hpStart,
    hpMin,
    hpEnd,
    reloads: result.reloads ?? 0,
    heals: result.heals ?? 0,
    firstKillS,
    killsPerMin: elapsedS > 0 ? Number((kills / (elapsedS / 60)).toFixed(2)) : 0,
    ammoUsed: result.shots,
    stuck: counters.stuck,
    noPlan: counters.noPlan,
    doorFails: counters.doorFails,
    planMsP50: percentile(counters.planMs, 50),
    planMsP95: percentile(counters.planMs, 95),
    win: invalid === null && kills > 0 && deaths === 0,
    invalid,
    wallMs: result.wallMs,
    why: result.why,
  };
}

function record(row) {
  mkdirSync(LOG_DIR, { recursive: true });
  appendFileSync(NDJSON, `${JSON.stringify(row)}\n`);
  console.log(
    `GA row v2 brain=${row.brain} mode=${row.mode} seed=${row.seed} kills=${row.kills} deaths=${row.deaths} hits=${row.hits}/${row.shots} dmg=${row.damageDealt}/${row.damageTaken} hp=${row.hpStart}/${row.hpMin}/${row.hpEnd} stuck=${row.stuck} noPlan=${row.noPlan} doorFails=${row.doorFails} planP50=${row.planMsP50} planP95=${row.planMsP95} firstKillS=${String(row.firstKillS)} fitness=${fitnessOf(row)} invalid=${String(row.invalid)} wallMs=${row.wallMs}`,
  );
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

/**
 * Run one in-process match for a brain, from the genome variant (already loaded).
 * @post The host, the HTTP shim and both transport ends are closed, even on error;
 *       the telemetry snapshot and the bot log are captured before `host.stop()`.
 */
async function match(brain, label, seconds, preloadCrate, seed) {
  const started = Date.now();
  const consoleLog = console.log;
  console.log = (...args) => console.error(...args); // loadArena's prop spam
  const loaded = loadArena();
  console.log = consoleLog;
  // 298: the per-match seed is real, and the host grants the ammo the crate
  // preload used to route-luck (the prologue can no longer void a match).
  const host = createArenaHost(loaded, { grantSceneGraph: true, seed, preloadAmmo: 30 });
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
  const lines = [];
  const result = { kills: 0, shots: 0, deaths: 0, reloads: 0, heals: 0, hp: null, ok: false, why: "-", wallMs: 0 };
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
      now: clock,
      log: (line) => {
        lines.push({ t: Date.now(), line });
        console.error(`${label} ${line}`);
      },
      doctrine: brain.doctrine,
      ...(brain.policy ? { policy: brain.policy } : {}),
    });
    await cmd.dispatch({ id: `${label}-key`, name: "getkey", args: {} });
    const arm = await cmd.dispatch({ id: `${label}-arm`, name: "arm", args: {} });
    if (!arm.ok) {
      result.why = `not-armed:${arm.why}`;
      return result;
    }
    if (world.ammo() <= 0) {
      const reload = await cmd.dispatch({ id: `${label}-reload`, name: "reload", args: preloadCrate ? { crate: preloadCrate } : {} });
      console.error(`${label} preload ok=${reload.ok ? 1 : 0} ammo=${world.ammo()} why=${reload.ok ? "-" : reload.why}`);
      if (world.ammo() <= 0) {
        result.why = `no-ammo:${reload.ok ? "-" : reload.why}`;
        return result;
      }
    } else {
      console.error(`${label} preload ammo=${world.ammo()} (host grant)`);
    }
    result.self = world.self()?.id;
    const huntStart = Date.now();
    const hunt = await cmd.dispatch({ id: `${label}-hunt`, name: "hunt", args: { minutes: seconds / 60 } });
    const data = hunt.ok ? hunt.data : undefined;
    result.kills = data?.kills ?? 0;
    result.shots = data?.shots ?? 0;
    result.reloads = data?.reloads ?? 0;
    result.heals = data?.heals ?? 0;
    result.hp = data?.hp ?? null;
    result.deaths = world.health?.()?.dead === true || (!hunt.ok && "why" in hunt && hunt.why === "died") ? 1 : 0;
    result.ok = hunt.ok;
    result.why = hunt.ok ? "-" : "why" in hunt ? hunt.why : "?";
    result.huntStart = huntStart;
  } catch (err) {
    result.why = `error:${err instanceof Error ? err.message : String(err)}`;
  } finally {
    result.telemetry = host.telemetry.snapshot();
    result.counters = deriveBotCounters(lines);
    session?.close();
    await sleep(200);
    http.close();
    host.stop();
    result.wallMs = Date.now() - started;
  }
  return result;
}

async function runOne(brain, label, gene, value, opts) {
  const r = await match(brain, label, opts.seconds, opts.crate, opts.seed);
  const row = buildMatchRow({
    brain: brain.id,
    resolvedHash: hashOf(brain),
    genome: gene === undefined ? {} : { [gene]: value },
    seed: opts.seed,
    durationS: opts.seconds,
    mode: opts.mode,
    opponents: "npc-hunt",
    matchId: `${STAMP}-${label}`,
    self: r.self,
    result: r,
    telemetry: r.telemetry,
    counters: r.counters,
    huntStart: r.huntStart,
  });
  record(row);
  return row;
}

async function main() {
  const argv = process.argv.slice(2);
  const arg = (name) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const DRY_RUN = argv.includes("--dry-run");
  const SCREEN = argv.includes("--screen");
  // The hunt handler rejects minutes < 0.5, so a screening match is 30 s, not 20:
  // a true 20 s screen needs a `commands.ts` change (outside this task).
  const SCREEN_SECONDS = 30;
  const GENOME = arg("genome") ?? "brains/soldier-default.json";
  let SECONDS = Number(arg("seconds") ?? (SCREEN ? SCREEN_SECONDS : 60));
  if (SCREEN && SECONDS < SCREEN_SECONDS) {
    console.error(`brain:ga: --screen ${SECONDS}s is below the hunt's 0.5-minute floor; using ${SCREEN_SECONDS}s`);
    SECONDS = SCREEN_SECONDS;
  }
  const REPEATS = Number(arg("repeats") ?? 3);
  const SEED_RAW = arg("seed");
  const SWEEP_FILE = arg("sweep");
  const PRELOAD_CRATE = arg("crate");
  const SEEDS_RAW = arg("seeds");
  const HALVING = argv.includes("--halving");
  const CAMPAIGN = argv.includes("--campaign");
  const CHAMPION_ONLY = argv.includes("--champion-only");
  const ARMS_RAW = arg("arms");
  const mode = SCREEN ? "screen" : "match";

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
  // The campaign seed labels: a comma list, or a count that derives `SEED + i`
  // (the engine seed is fixed until G0b's clock injection lands in `src/`).
  const SEEDS = (() => {
    if (SEEDS_RAW === undefined) return [SEED];
    const parts = SEEDS_RAW.split(",").map((part) => Number(part.trim())).filter((value) => Number.isFinite(value));
    if (parts.length === 0) {
      console.error("brain:ga: --seeds expects a comma list of seeds or a count");
      process.exit(2);
    }
    if (parts.length === 1 && Number.isInteger(parts[0]) && parts[0] > 0 && parts[0] <= 64) {
      return Array.from({ length: parts[0] }, (_, index) => SEED + index);
    }
    return parts;
  })();

  const sweepGenes = () => {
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
      if (!GENE_PATHS.includes(row?.path)) {
        console.error(`brain:ga: --sweep ${SWEEP_FILE}: unknown gene ${String(row?.path)} (known: ${GENE_PATHS.join(", ")})`);
        process.exit(1);
      }
      if (!Array.isArray(row.values) || row.values.length === 0 || row.values.some((v) => typeof v !== "number" || !Number.isFinite(v))) {
        console.error(`brain:ga: --sweep ${SWEEP_FILE}: ${row.path} values must be a non-empty finite-number array`);
        process.exit(1);
      }
    }
    return genes;
  };

  const BASE = loadBrain(GENOME);
  const GENES = sweepGenes();
  const opts = { seconds: SECONDS, mode, seed: SEED, crate: PRELOAD_CRATE };

  if (DRY_RUN) {
    console.log(`GA dry-run genome=${BASE.id} path=${GENOME} seed=${SEED} engine=${ENGINE_SEED} mode=${mode} seconds=${SECONDS}`);
    for (const gene of GENES) {
      for (const value of gene.values) {
        const variant = setGene(BASE, gene.path, value);
        console.log(`GA dry-run genome=${variant.id} gene=${gene.path} value=${value}`);
      }
    }
    process.exit(0);
  }

  // ---- the 8-seed campaign: the arms on one fixed, paired seed list --------
  if (ARMS_RAW !== undefined) {
    const arms = ARMS_RAW.split(",").map((part) => part.trim()).filter(Boolean);
    const championPath = arg("champion") ?? `${LOG_DIR}/300-champion.json`;
    const champion = JSON.parse(readFileSync(championPath, "utf8"));
    const startGenome = {};
    for (const gene of GENE_SPECS) startGenome[gene.path] = getGene(BASE, gene.path);
    const applyGenome = (genome) => {
      let brain = BASE;
      for (const gene of GENE_SPECS) {
        const value = genome[gene.path];
        if (value !== undefined) brain = setGene(brain, gene.path, value);
      }
      return brain;
    };
    const evalBrain = async (brain, seeds, tag, genomeTag) => {
      const rows = [];
      for (const seed of seeds) {
        const r = await match(brain, `${tag}-${seed}`, SECONDS, PRELOAD_CRATE, seed);
        const row = buildMatchRow({
          brain: brain.id,
          resolvedHash: hashOf(brain),
          genome: genomeTag,
          seed,
          durationS: SECONDS,
          mode,
          opponents: "npc-hunt",
          matchId: `${STAMP}-${tag}-${seed}`,
          self: r.self,
          result: r,
          telemetry: r.telemetry,
          counters: r.counters,
          huntStart: r.huntStart,
        });
        record(row);
        rows.push(row);
      }
      return rows;
    };
    // The probe regime is a setting outside the search's gene bounds, so it is
    // applied directly instead of through setGene (which enforces the bounds).
    const brainFor = (arm) => {
      if (arm === "retreat-threats-99") {
        const brain = structuredClone(applyGenome(startGenome));
        brain.doctrine.attack.retreatThreats = 99;
        brain.doctrine.attack.fireMaxM = 40;
        return brain;
      }
      return applyGenome(armGenome(arm, startGenome, champion));
    };
    console.log(`GA arms seeds=${SEEDS.join(",")} arms=${arms.join(",")} champion=${championPath} genes=${GENE_SPECS.length}`);
    const tagged = [];
    for (const arm of arms) {
      const rows = await evalBrain(brainFor(arm), SEEDS, `arm-${arm}`, arm === "incumbent" ? {} : { [arm]: 1 });
      tagged.push(...rows);
    }
    const ranked = rankCampaign(tagged);
    console.log(`GA arms ranking rows=${tagged.length}`);
    console.log(rankingTable(ranked));
    for (const row of ranked) {
      if (row.candidate === "baseline") continue;
      console.log(`GA arm candidate=${row.candidate} valid=${row.valid} robust=${row.robust === null ? "-" : row.robust.toFixed(2)} delta=${row.delta === null ? "-" : row.delta.toFixed(2)} ci=[${row.ci.lo === null ? "-" : row.ci.lo.toFixed(2)}, ${row.ci.hi === null ? "-" : row.ci.hi.toFixed(2)}] promote=${row.promote}`);
    }
    process.exit(0);
  }

  // ---- the G2 search: a (μ+λ) ES over the bounded gene set ----------------
  if (CAMPAIGN) {
    const cfg = JSON.parse(readFileSync("brains/brain-search.json", "utf8"));
    const genes = cfg.genes;
    const GENERATIONS = Number(arg("generations") ?? cfg.generations ?? 10);
    const POPULATION = Number(arg("population") ?? cfg.population ?? 4);
    const SIGMA = Number(arg("sigma") ?? cfg.sigma ?? 0.25);
    const CONFIRM_RAW = arg("confirm");
    const CONFIRM = CONFIRM_RAW === undefined
      ? [SEED + 100, SEED + 101]
      : CONFIRM_RAW.split(",").map((part) => Number(part.trim())).filter((value) => Number.isFinite(value));
    const startGenome = {};
    for (const gene of GENE_SPECS) startGenome[gene.path] = getGene(BASE, gene.path);
    const championPath = arg("champion-out") ?? `${LOG_DIR}/300-champion.json`;
    const applyGenome = (genome) => {
      let brain = BASE;
      for (const gene of GENE_SPECS) {
        const value = genome[gene.path];
        if (value !== undefined) brain = setGene(brain, gene.path, value);
      }
      return brain;
    };
    const evalSeeds = async (genome, seeds, tag) => {
      const brain = applyGenome(genome);
      const rows = [];
      for (const seed of seeds) {
        const r = await match(brain, `${tag}-${seed}`, SECONDS, PRELOAD_CRATE, seed);
        rows.push(buildMatchRow({
          brain: brain.id,
          resolvedHash: hashOf(brain),
          genome: { ...genome },
          seed,
          durationS: SECONDS,
          mode,
          opponents: "npc-hunt",
          matchId: `${STAMP}-${tag}-${seed}`,
          self: r.self,
          result: r,
          telemetry: r.telemetry,
          counters: r.counters,
          huntStart: r.huntStart,
        }));
      }
      return rows;
    };
    const scoreRows = (rows) => {
      const fits = rows.filter((row) => row.invalid === null).map((row) => rowFitness(row));
      const robust = robustScore(fits);
      return robust === null ? Number.NEGATIVE_INFINITY : robust;
    };
    console.log(`GA campaign-search generations=${GENERATIONS} population=${POPULATION} sigma=${SIGMA} seeds=${SEEDS.join(",")} genes=${genes.length} confirm=${CONFIRM.join(",")}`);
    const result = await runSearch({
      genes,
      start: startGenome,
      population: POPULATION,
      generations: GENERATIONS,
      sigma: SIGMA,
      rngSeed: SEED,
      evaluate: async (genome) => scoreRows(await evalSeeds(genome, SEEDS, "search")),
      onGeneration: (row) => console.log(`GA gen=${row.generation} best=${row.best.toFixed(2)} mean=${row.mean === null ? "-" : row.mean.toFixed(2)} sigma=${row.sigma.toFixed(3)} evals=${row.evaluations}`),
    });
    for (const [cell, row] of [...result.archive].sort()) console.log(`GA archive cell=${cell} score=${row.score.toFixed(2)}`);
    // The champion must survive the run: print it and persist the genome.
    const championJson = canonicalJson(result.incumbent.genome);
    mkdirSync(LOG_DIR, { recursive: true });
    writeFileSync(championPath, `${championJson}\n`);
    console.log(`GA champion genome=${championJson}`);
    console.log(`GA champion file=${championPath} robust=${result.incumbent.score.toFixed(2)}`);
    if (CHAMPION_ONLY) process.exit(0);
    const championRows = await evalSeeds(result.incumbent.genome, CONFIRM, "confirm-champion");
    const baseRows = await evalSeeds(startGenome, CONFIRM, "confirm-base");
    const ranked = rankCampaign([
      ...baseRows.map((row) => ({ ...row, genome: {} })),
      ...championRows.map((row) => ({ ...row, genome: { champion: 1 } })),
    ]);
    console.log(`GA confirm seeds=${CONFIRM.join(",")}`);
    console.log(rankingTable(ranked));
    const champion = ranked.find((row) => row.candidate === "champion=1");
    console.log(`GA confirm champion_robust=${champion?.robust?.toFixed(2) ?? "-"} delta=${champion?.delta?.toFixed(2) ?? "-"} ci=[${champion?.ci.lo?.toFixed(2) ?? "-"}, ${champion?.ci.hi?.toFixed(2) ?? "-"}] promote=${champion?.promote ?? false}`);
    process.exit(0);
  }

  // ---- the campaign: every candidate on the same seeds, in the same order --
  if (GENES.length > 0) {
    const candidates = GENES.reduce((sum, gene) => sum + gene.values.length, 0);
    console.log(`GA campaign candidates=${candidates + 1} seeds=${SEEDS.join(",")} mode=${mode} seconds=${SECONDS} weights=${JSON.stringify(CAMPAIGN_WEIGHTS)} lambda=${ROBUST_LAMBDA}`);
    const rows = [];
    for (const seed of SEEDS) {
      rows.push(await runOne(BASE, `seed-${seed}-baseline`, undefined, undefined, { ...opts, seed }));
      for (const gene of GENES) {
        for (const value of gene.values) {
          const variant = setGene(BASE, gene.path, value);
          rows.push(await runOne(variant, `seed-${seed}-${gene.path}=${value}`, gene.path, value, { ...opts, seed }));
        }
      }
    }
    const ranked = rankCampaign(rows);
    console.log(`GA ranking weights=${JSON.stringify(CAMPAIGN_WEIGHTS)} lambda=${ROBUST_LAMBDA} rows=${rows.length}`);
    console.log(rankingTable(ranked));
    if (HALVING) {
      for (const round of successiveHalving(ranked)) {
        console.log(`GA halving seeds=${round.seeds} pool=${round.pool} keep=${round.keep.join(",")}`);
      }
    }
    process.exit(0);
  }

  // ---- repeatability (the default mode) -----------------------------------
  const scores = [];
  for (let i = 1; i <= REPEATS; i += 1) {
    const row = await runOne(BASE, `repeat-${i}`, undefined, undefined, opts);
    // An invalid run is written with its reason and excluded from the aggregate.
    if (row.invalid !== null) {
      console.error(`GA exclude match=${row.matchId} reason=${row.invalid}`);
      continue;
    }
    scores.push(fitnessOf(row));
  }
  const spread = scores.length > 0 ? Math.max(...scores) - Math.min(...scores) : 0;
  const mean = scores.length > 0 ? scores.reduce((sum, value) => sum + value, 0) / scores.length : 0;
  const sd = scores.length > 1
    ? Math.sqrt(scores.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (scores.length - 1))
    : 0;
  console.log(`GA repeat genome=${BASE.id} seed=${SEED} mode=${mode} scores=${scores.join(",")} spread=${spread.toFixed(2)} mean=${mean.toFixed(2)} sd=${sd.toFixed(2)} rows=${NDJSON}`);
  process.exit(0);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
