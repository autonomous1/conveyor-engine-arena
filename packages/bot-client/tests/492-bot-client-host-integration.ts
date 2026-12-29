// 492 — the bot-client's host-NPC integration: the fail-first test/driver.
//
// The 491 spike ran the bot-client on a host NPC via an in-memory player-role
// flip. The 492's bot-client side makes the seat/team/role/name request part of
// the bot-client's connection and makes the command probe use the bot-client's
// own nav:
//
//   * ConnectBotOptions.seat/team + the hello seat/team/role + BotSession
//     seat/team/role (the 493 host consumes the hello fields);
//   * a bot-client NPC brain/role as data (`npc` -> `npc-default`);
//   * `commands.ts` probePath on the bot-client's `planPointDag`/`doorGate`
//     instead of the shared `planPath` grid/no-dag call.
//
// This driver is the fail-first: it must exit 1 on the 491 commit and 0 after
// the 492's bot-client side. It uses the 491's in-process host (createArenaHost
// + memoryPair + /arena.json + connectBot) and reads the hello frame off the
// socket; the host's 491 onHello ignores the new hello fields (the 493 reads
// them), so the flip/no-flip seats are the 491 spike's seam.
//
// Run:
//   node --import ./scripts/ts-ext-register.mjs \
//     packages/bot-client/tests/492-bot-client-host-integration.ts \
//     > plan/dsh-tasks/logs/492-<label>-$(date -u +%Y-%m-%dT%H-%M-%S).log 2>&1
//
// No build. No token/seat; the pair is in-process.

import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { memoryPair } from "conveyor-engine-transport-ws";
import { connectBot } from "../src/connection.ts";
import { loadRoles, resolveBrainChoice } from "../src/brain-json.ts";
import { loadArena } from "../../../src/server/world-loader.ts";
import { createArenaHost } from "../../../src/server/arena-host.ts";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const print = (line: string): void => { process.stdout.write(`${line}\n`); };
let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    passed += 1;
    print(`PASS ${name}`);
  } else {
    failed += 1;
    print(`FAIL ${name}${detail ? ` (${detail})` : ""}`);
  }
}

function botSocket(transport: any, hellos: any[]): any {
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
      try {
        const frame = JSON.parse(data);
        if (frame?.type === "hello") hellos.push(frame);
      } catch {
        // not a JSON frame
      }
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

type HostRun = {
  hello: any;
  session: any;
  selfId: number | undefined;
  close: () => Promise<void>;
};

async function connectHost(flipNpc: boolean, options: { seat: number; team: string; role: "bot"; name: string }): Promise<HostRun> {
  const loaded = loadArena();
  if (flipNpc) {
    const npc = loaded.agents.find((agent) => agent.role !== "player");
    if (npc) npc.role = "player";
  }
  const host = createArenaHost(loaded, { grantSceneGraph: true, seed: 20_260_917, preloadAmmo: 30 });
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
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const port = (http.address() as any).port;
  const hellos: any[] = [];
  const session = await connectBot({
    url: `http://127.0.0.1:${port}`,
    token: "",
    name: options.name,
    reconnect: "abort",
    openSocket: () => botSocket(pair.client, hellos),
    ...(loaded.sceneGraph ? { sceneGraph: loaded.sceneGraph } : {}),
    ...(loaded.regions ? { regions: loaded.regions } : {}),
    seat: options.seat,
    team: options.team,
    role: options.role,
  } as any);
  const world = session.world;
  const joinAt = Date.now();
  while ((!world.self() || !world.sceneGraph()) && Date.now() - joinAt < 15_000) await sleep(50);
  const hello = hellos[0];
  const self = world.self();
  return {
    hello,
    session,
    selfId: self?.id,
    close: async () => {
      session.close();
      await sleep(100);
      http.close();
      host.stop();
    },
  };
}

const originalLog = console.log;
const originalError = console.error;
console.log = () => undefined;
console.error = () => undefined;
try {
  // --- the seat/team/role/name integration, player-seat control ----------
  const control = await connectHost(false, { seat: 9, team: "a", role: "bot", name: "492-control" });
  check("hello team=a", control.hello?.team === "a", JSON.stringify(control.hello));
  check("hello role=bot", control.hello?.role === "bot");
  check("hello seat=9", control.hello?.seat === 9);
  check("hello name=492-control", control.hello?.name === "492-control");
  check("session seat=9", control.session.seat === 9, String(control.session.seat));
  check("session team=a", control.session.team === "a", String(control.session.team));
  check("session role=bot", control.session.role === "bot", String(control.session.role));
  check("control self=9", control.selfId === 9, String(control.selfId));
  await control.close();

  // --- the host-NPC seat request (the 491 flip makes the 491 host seat id 1) ---
  const npc = await connectHost(true, { seat: 1, team: "a", role: "bot", name: "492-npc" });
  check("npc hello seat=1", npc.hello?.seat === 1, JSON.stringify(npc.hello));
  check("npc session seat=1", npc.session.seat === 1, String(npc.session.seat));
  check("npc self=1", npc.selfId === 1, String(npc.selfId));
  await npc.close();

  // --- the bot-client NPC brain/role as data ------------------------------
  const roles = loadRoles();
  check("roles npc bundle", roles.roles.npc !== undefined, JSON.stringify(Object.keys(roles.roles)));
  check("roles npc -> npc-default", (roles.roles.npc?.medium ?? roles.roles.npc?.default) === "npc-default", JSON.stringify(roles.roles.npc));
  const choice = resolveBrainChoice({ role: "npc", risk: "medium" });
  check("resolve role=npc -> npc-default", choice?.id === "npc-default", String(choice?.id));
  check("npc-default brain role=npc", choice?.file.role === "npc", String(choice?.file.role));

  // --- the commands probePath uses the bot-client's nav, not shared planPath ---
  const commands = readFileSync("packages/bot-client/src/commands.ts", "utf8");
  check("commands has no shared/nav/path import", !commands.includes("shared/nav/path"));
  check("commands has no planPath call", !commands.includes("planPath("));
  check("commands uses the bot-client planPointDag", commands.includes("planPointDag("));
  check("commands imports ./nav/move.js", /from\s+["']\.\/nav\/move\.js["']/.test(commands));
  check("commands uses the bot-client doorGate", commands.includes("doorGate("));
} catch (err) {
  failed += 1;
  print(`ERROR ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
} finally {
  console.log = originalLog;
  console.error = originalError;
}
print(`SUMMARY pass=${passed} fail=${failed}`);
if (failed > 0) process.exitCode = 1;
