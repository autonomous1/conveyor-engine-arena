// 491 — the in-process host NPC as a bot-client instance (spike).
//
// The host's wander bots are the host-brain stack (`createHostBotBrain` /
// `bot-sense` / `WanderNav`).  The user's 2026-12-29 direction is that they
// become bot-client instances.  This spike does the minimum to test it:
//
//   1. load the authoritative arena and create the in-process host
//      (`createArenaHost` + `memoryPair` + a throwaway `/arena.json` server);
//   2. reclassify ONE host NPC agent to the host's player-seat role in memory,
//      so the host's existing `onHello` seat assignment hands that exact NPC
//      agent to `connectBot` (no server/source edit, no build);
//   3. run the bot-client's own `BotSession` / `BotWorld` / brain / nav /
//      command host on that seat while the remaining host NPCs keep running
//      `createHostBotBrain`;
//   4. record both stacks in the same host/seed: the bot-client's commands,
//      plans, `DAGPATH`/nav lines, kills/shots, walls, claims and health; the
//      host NPCs' `agent.override`/`goal`/`followEnd`, `botSense` hp/place and
//      the host telemetry (fires/damage/kills/deaths).
//
// `--control` skips the reclassification and runs the bot-client on the first
// real player seat (9, team a hall) while all 8 host NPCs keep
// `createHostBotBrain`; it is the armed player-seat control for the comparison.
//
// The in-memory role flip is the spike's seam.  It is not the migration: the
// host currently seats only `role === "player"` agents and gives a seat's pawn
// a player pad; the 492 needs a first-class NPC seat preserving the NPC's
// identity, spawn, team and place.  The report records that requirement and
// the remaining host NPCs as the `createHostBotBrain` reference.
//
// Run:
//   node --import ./scripts/ts-ext-register.mjs \
//     packages/bot-client/tests/491-wander-bot-instance.ts \
//     --seconds 60 --seed 20260917 > plan/dsh-tasks/logs/491-wander-bot-instance-$(date -u +%Y-%m-%dT%H-%M-%S).log 2>&1
//   # the player-seat control: add --control
//
// No source, host, agent, or build changes. No token; the pair is in-process.

import { createServer } from "node:http";
import { memoryPair } from "conveyor-engine-transport-ws";
import { connectBot } from "../src/connection.ts";
import { createCommandHost } from "../src/commands.ts";
import { loadBrain } from "../src/brain-json.ts";
import { loadArena } from "../../../src/server/world-loader.ts";
import { createArenaHost } from "../../../src/server/arena-host.ts";
import { placeAt } from "../../../src/shared/scene-graph.ts";

const argv = process.argv.slice(2);
const arg = (name: string, fallback: string): string => {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 && argv[at + 1] !== undefined ? argv[at + 1]! : fallback;
};
const SECONDS = Math.max(30, Number(arg("seconds", "60")) || 60);
const SEED = Number(arg("seed", "20260917")) || 20_260_917;
const WANT_NPC = Number(arg("npc", "1")) || 1;
const CONTROL = argv.includes("--control");
const NAME = arg("name", CONTROL ? "491-control" : "491-wander-bot");
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Same wire adapters as scripts/brain-ga.mjs: memoryPair <-> the bot's SocketLike and the host's HostConn. */
function botSocket(transport: any): any {
  const handlers = new Map<string, Array<(event: any) => void>>();
  const fire = (type: string, event: any): void => {
    for (const handler of handlers.get(type) ?? []) handler(event);
  };
  let open = true;
  transport.onMessage((text: string) => fire("message", { data: text }));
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
    addEventListener(type: string, handler: (event: any) => void) {
      const list = handlers.get(type) ?? [];
      list.push(handler);
      handlers.set(type, list);
      if (type === "open") setTimeout(() => { if (open) handler({}); }, 0);
    },
  };
}

function hostConn(transport: any): any {
  const texts: Array<(text: string) => void> = [];
  const closes: Array<() => void> = [];
  let open = true;
  transport.onMessage((text: string) => texts.forEach((handler) => handler(text)));
  transport.onClose(() => {
    if (!open) return;
    open = false;
    closes.forEach((handler) => handler());
  });
  return {
    send(text: string) { if (open) transport.send(text); },
    close() { if (!open) return; open = false; transport.close(); },
    onText(handler: (text: string) => void) { texts.push(handler); },
    onClose(handler: () => void) { closes.push(handler); },
    isOpen() { return open; },
  };
}

/** The host's captured console lines (the brain's `[live]` lines, hello, warnings). */
const hostLines: Array<{ t: number; line: string }> = [];
const botLines: Array<{ t: number; line: string }> = [];
const originalLog = console.log.bind(console);
const originalError = console.error.bind(console);
let capturingHost = true;
const captureHost = (...args: unknown[]): void => {
  if (!capturingHost) return;
  hostLines.push({ t: Date.now(), line: args.map(String).join(" ") });
};
const print = (line: string): void => { process.stdout.write(`${line}\n`); };
const recordBot = (line: string): void => {
  botLines.push({ t: Date.now(), line });
  print(`BOT ${line}`);
};

// Capture the loader's prop spam and the host's console lines from the start.
console.log = captureHost as any;
console.error = captureHost as any;

const loaded = loadArena();
const arenaAgents = loaded.agents as Array<any>;
const players = arenaAgents.filter((agent) => agent.role === "player");
const npcs = arenaAgents.filter((agent) => agent.role !== "player");
const flipAgent = npcs.find((agent) => agent.id === WANT_NPC) ?? npcs[0];
if (!flipAgent) {
  originalError("491: the arena has no host NPC to reclassify");
  process.exit(1);
}
const originalPose = loaded.world.store.view(flipAgent.id)?.position;
const npcId = flipAgent.id;
const originalPlace = originalPose && loaded.sceneGraph
  ? placeAt(loaded.sceneGraph, originalPose.x, originalPose.y, originalPose.z).id
  : "-";
const expectedSelf = CONTROL ? players[0]!.id : npcId;
// The spike seam: make one host NPC a player seat in memory. The control run
// leaves the host NPCs alone and uses the first real player seat (team a hall);
// it is the armed bot-client vs the host `createHostBotBrain` NPCs.
if (!CONTROL) flipAgent.role = "player";


let host: ReturnType<typeof createArenaHost> | undefined;
let session: Awaited<ReturnType<typeof connectBot>> | undefined;
let http: ReturnType<typeof createServer> | undefined;
let sampler: ReturnType<typeof setInterval> | undefined;
const samples: string[] = [];

async function main(): Promise<void> {
  print(`SPIKE 491 in-process host NPC as bot-client instance`);
  print(`MODE ${CONTROL ? "control (no NPC flip; bot-client on player seat)" : "npc-flip (host NPC reclassified to player seat)"}`);
  print(`ARENA agents=${arenaAgents.length} players=${players.length} npcs=${npcs.length} hostNpcId=${npcId} hostNpcOriginalPose=${originalPose ? `${originalPose.x.toFixed(2)},${originalPose.y.toFixed(2)},${originalPose.z.toFixed(2)}` : "-"} hostNpcOriginalPlace=${originalPlace} expectedSelf=${expectedSelf}`);
  print(`SEED ${SEED} sec=${SECONDS} name=${NAME} hostNPCs=${CONTROL ? npcs.map((agent) => agent.id).join(",") : npcs.filter((agent) => agent.id !== npcId).map((agent) => agent.id).join(",")} playerSeats=${players.map((agent) => agent.id).join(",")}`);

  console.log = captureHost as any;
  console.error = captureHost as any;
  host = createArenaHost(loaded, { grantSceneGraph: true, seed: SEED, preloadAmmo: 30 });
  await host.sceneGraphReady;
  const pair = memoryPair();
  host.attach(hostConn(pair.server));
  http = createServer((req, res) => {
    if (req.url === "/arena.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(host!.arenaJson);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => http!.listen(0, "127.0.0.1", resolve));
  const port = (http.address() as any).port;

  session = await connectBot({
    url: `http://127.0.0.1:${port}`,
    token: "",
    name: NAME,
    reconnect: "abort",
    openSocket: () => botSocket(pair.client),
    ...(loaded.sceneGraph ? { sceneGraph: loaded.sceneGraph } : {}),
    ...(loaded.regions ? { regions: loaded.regions } : {}),
    onLog: (line) => recordBot(`[conn] ${line}`),
  });
  const world = session.world;
  const joinAt = Date.now();
  while ((!world.self() || !world.sceneGraph()) && Date.now() - joinAt < 15_000) await sleep(50);
  const self = world.self();
  if (!self) {
    print("BOT no-self after 15s");
    return;
  }
  const selfId = self.id;
  const afterPose = loaded.world.store.view(selfId)?.position;
  const afterPlace = afterPose && loaded.sceneGraph ? placeAt(loaded.sceneGraph, afterPose.x, afterPose.y, afterPose.z).id : "-";
  print(`BOT self=${selfId} (expected ${expectedSelf}) team=${world.teamOf(selfId) ?? "-"} pose=${afterPose ? `${afterPose.x.toFixed(2)},${afterPose.y.toFixed(2)},${afterPose.z.toFixed(2)}` : "-"} place=${afterPlace} sceneGraph=${world.sceneGraph() ? "yes" : "no"} regions=${world.regions() ? "yes" : "no"}`);
  print(CONTROL
    ? `SEAM control: no NPC reclassification; the bot-client runs on player seat ${selfId} (team ${world.teamOf(selfId) ?? "-"}) while host NPCs ${npcs.map((agent) => agent.id).join(",")} keep createHostBotBrain.`
    : `SEAM the host's player-seat path took host NPC ${npcId} at ${originalPlace} to ${afterPlace} (the 492 must preserve the NPC spawn/place/team; the spike reuses the host's player-seat path)`);

  const brain = loadBrain("brains/soldier-default.json");
  const commandHost = createCommandHost({
    session,
    now: () => Date.now(),
    log: recordBot,
    doctrine: brain.doctrine,
    ...(brain.policy ? { policy: brain.policy } : {}),
  });

  const roomNpcIds = (CONTROL ? npcs : npcs.filter((agent) => agent.id !== npcId)).map((agent) => agent.id);
  const state = (label: string): void => {
    if (!host) return;
    const telemetry = host.telemetry.snapshot();
    const hostNpcs = roomNpcIds.map((id) => {
      const agent = loaded.agents.find((item) => item.id === id) as any;
      const sense = host!.botSense.get(id);
      return {
        id,
        role: agent?.role ?? "-",
        goal: agent?.goal ? `${agent.goal.x.toFixed(1)},${agent.goal.z.toFixed(1)}` : "-",
        override: agent?.override
          ? `${agent.override.goal.x.toFixed(1)},${agent.override.goal.z.toFixed(1)}${agent.override.stance === "angry" ? ":angry" : ""}${agent.override.openDoors ? ":doors" : ""}`
          : "-",
        followEnd: agent?.followEnd ?? "-",
        senseHp: sense?.hp ?? null,
        sensePlace: sense?.place ?? "-",
        alive: sense?.alive ?? null,
      };
    });
    const playerKills = telemetry.kills.filter((row) => row.shooter === selfId).length;
    const playerDeaths = telemetry.kills.filter((row) => row.target === selfId).length;
    const npcKills = telemetry.kills.filter((row) => row.shooter !== undefined && roomNpcIds.includes(row.shooter)).length;
    const npcDeaths = telemetry.kills.filter((row) => roomNpcIds.includes(row.target)).length;
    const myHealth = world.health();
    const claims = [...world.claims().keys()];
    samples.push(JSON.stringify({
      label,
      t: Math.round((Date.now() - joinAt) / 1000),
      bot: {
        id: selfId,
        place: world.placeOf(world.self() ?? self)?.id ?? "-",
        hp: myHealth?.hp ?? null,
        dead: myHealth?.dead ?? null,
        weapon: world.weapon() ?? null,
        ammo: world.ammo(),
        playerIds: world.playerIds().size,
        others: world.others().length,
        claims: claims.slice(0, 8),
      },
      hostNpcs,
      telemetry: {
        fires: telemetry.fires,
        hits: telemetry.hits,
        wounds: telemetry.wounds,
        deaths: telemetry.deaths,
        playerKills,
        playerDeaths,
        npcKills,
        npcDeaths,
        hostNpcDamageDealt: telemetry.damage.filter((row) => row.shooter !== undefined && roomNpcIds.includes(row.shooter)).reduce((sum, row) => sum + row.amount, 0),
        hostNpcDamageTaken: telemetry.damage.filter((row) => roomNpcIds.includes(row.target)).reduce((sum, row) => sum + row.amount, 0),
        botDamageDealt: telemetry.damage.filter((row) => row.shooter === selfId).reduce((sum, row) => sum + row.amount, 0),
        botDamageTaken: telemetry.damage.filter((row) => row.target === selfId).reduce((sum, row) => sum + row.amount, 0),
      },
    }));
  };

  sampler = setInterval(() => state("sample"), 5_000);
  state("start");
  // The bot-client's stack: key, arm, then the same hunt command the 486/488
  // live cells used.  The command host wraps the bot-client brain + nav.
  const key = await commandHost.dispatch({ id: "491-key", name: "getkey", args: {} });
  print(`BOT getkey ok=${key.ok ? 1 : 0} why=${key.ok ? "-" : key.why}`);
  const arm = await commandHost.dispatch({ id: "491-arm", name: "arm", args: {} });
  print(`BOT arm ok=${arm.ok ? 1 : 0} why=${arm.ok ? "-" : arm.why} weapon=${world.weapon() ?? "-"} ammo=${world.ammo()}`);
  if (!arm.ok) {
    print(`BOT arm failed; the hunt will be attempted for the in-process evidence: ${arm.why}`);
  }
  const hunt = await commandHost.dispatch({ id: "491-hunt", name: "hunt", args: { minutes: SECONDS / 60 } });
  state("hunt-end");
  if (sampler) clearInterval(sampler);
  sampler = undefined;

  const data = hunt.ok && "data" in hunt ? (hunt as any).data : undefined;
  print(`BOT hunt ok=${hunt.ok ? 1 : 0} why=${hunt.ok ? "-" : ("why" in hunt ? hunt.why : "?")} kills=${data?.kills ?? "-"} shots=${data?.shots ?? "-"} hp=${data?.hp ?? world.health()?.hp ?? "-"} deaths=${world.health()?.dead === true ? 1 : 0}`);
  print(`BOT commands getkey=${key.ok ? 1 : 0} arm=${arm.ok ? 1 : 0} hunt=${hunt.ok ? 1 : 0}`);
  const plans = botLines.filter((row) => row.line.includes("plan done")).length;
  const stuck = botLines.filter((row) => row.line.includes("stuck: ")).length;
  const noPlan = botLines.filter((row) => row.line.includes("no plan: ")).length;
  const pointPaths = botLines.filter((row) => row.line.includes("PLANSTART what=point")).length;
  const placePaths = botLines.filter((row) => row.line.includes("PLANSTART what=place")).length;
  const outside = botLines.filter((row) => row.line.includes("outside=1")).length;
  const region = botLines.filter((row) => row.line.includes("region=1")).length;
  const collides = botLines.filter((row) => row.line.includes("COLLIDE")).length;
  const contacts = botLines.filter((row) => row.line.includes("CONTACT")).length;
  const hostNpcLogs = hostLines.filter((row) => row.line.includes("[live]")).length;
  print(`BOT summary plans=${plans} stuck=${stuck} noPlan=${noPlan} pointPaths=${pointPaths} placePaths=${placePaths} outside=${outside} region=${region} collides=${collides} contacts=${contacts}`);

  const telemetry = host.telemetry.snapshot();
  const endState = JSON.parse(samples[samples.length - 1]!);
  print(`HOST summary fires=${telemetry.fires} hits=${telemetry.hits} wounds=${telemetry.wounds} deaths=${telemetry.deaths} hostNpcLiveLogs=${hostNpcLogs}`);
  print(`HOST final hostNpcs=${JSON.stringify(endState.hostNpcs)}`);
  print(`HOST final telemetry=${JSON.stringify(endState.telemetry)}`);
  print(`BOT final=${JSON.stringify(endState.bot)}`);
  print(`HOST capturedLines=${hostLines.length} botLines=${botLines.length}`);
  print(`SPIKE samples=${samples.length}`);
  for (const sample of samples) print(`SAMPLE ${sample}`);
}

try {
  await main();
} catch (err) {
  originalError(`491 error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
} finally {
  if (sampler) clearInterval(sampler);
  try { session?.close(); } catch { /* closed */ }
  await sleep(150);
  try { http?.close(); } catch { /* closed */ }
  try { host?.stop(); } catch { /* stopped */ }
  capturingHost = false;
  console.log = originalLog;
  console.error = originalError;
  // Print the host stack's own lines after the host has stopped (the prop
  // loader spam is filtered; the `[live]` brain lines, hello, and warnings stay).
  for (const row of hostLines) {
    if (row.line.startsWith("prop ")) continue;
    print(`HOSTLINE ${row.line}`);
  }
}
