// 493 — the host NPC's autonomous behaviour parity (the fail-first driver).
//
// The designer's decision: the host NPC's mission is the bot-client's `patrol`
// over the host NPC places; the brain is the 492's `npc-default` (the
// `soldier-default` policy); the old host's `createHostBotBrain` is the
// parity reference (the 495 retires it).  The old host's `Escape` is the
// `escape()`/`planEscapeGoal` inside its `wander`: when the NPC is trapped in a
// place with no plan, it plans an exit and presses the shut unlocked door.
//
// This driver runs the 491's in-process host with ONE NPC reclassified to the
// bot-client seat (the 491 spike seam; the 492 `npc` role/brain) and the other
// NPCs on the old `createHostBotBrain`.  It is the fail-first: on the 492 base
// the bot-client's `patrol` skips/stops on a dead leg instead of the old
// host's Escape; after the 493's `patrol` Escape fallback it escapes like the
// old host.  The FightBack/Evade/cover/wander/claim cells are driven through
// the same host and the bot-client's policy/tactics; the 494 owns the host
// seat/facts/the places.
//
// Run:
//   node --import ./scripts/ts-ext-register.mjs \
//     packages/bot-client/tests/493-host-npc-behaviour.ts \
//     > plan/dsh-tasks/logs/493-<label>-$(date -u +%Y-%m-%dT%H-%M-%S).log 2>&1

import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { memoryPair } from "conveyor-engine-transport-ws";
import { connectBot } from "../src/connection.ts";
import { loadBrain } from "../src/brain-json.ts";
import { runMission } from "../src/brain.ts";
import { loadArena } from "../../../src/server/world-loader.ts";
import { createArenaHost } from "../../../src/server/arena-host.ts";
import { placeAt } from "../../../src/shared/scene-graph.ts";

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
    get readyState() { return open ? 1 : 3; },
    send(data: string) { if (open) transport.send(data); },
    close() { if (!open) return; open = false; transport.close(); },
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

const originalLog = console.log;
const originalError = console.error;
console.log = () => undefined;
console.error = () => undefined;
try {
  // --- the 491 in-process host: one NPC flip = the bot-client; the rest old ---
  const loaded = loadArena();
  const agents = loaded.agents as Array<any>;
  const npc = agents.find((agent) => agent.role !== "player");
  if (!npc) throw new Error("493: no host NPC");
  npc.role = "player";
  const npcId = npc.id;
  // Unlock the hall's exterior doors (the old Escape must be possible) while
  // keeping them shut (the old Escape must press them).
  for (const door of loaded.view.doors) door.locked = false;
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
  const session = await connectBot({
    url: `http://127.0.0.1:${port}`,
    token: "",
    name: "493-parity",
    reconnect: "abort",
    openSocket: () => botSocket(pair.client),
    ...(loaded.sceneGraph ? { sceneGraph: loaded.sceneGraph } : {}),
    ...(loaded.regions ? { regions: loaded.regions } : {}),
  });
  const world = session.world;
  const joinAt = Date.now();
  while ((!world.self() || !world.sceneGraph()) && Date.now() - joinAt < 15_000) await sleep(50);
  check("the 491 in-process seat is the NPC id", world.self()?.id === npcId, String(world.self()?.id));

  // The same host, the same places, doors, pickups and enemies.  The bot-client
  // uses the 492 npc role/brain; the old host NPCs keep createHostBotBrain.
  const brain = loadBrain("brains/npc-default.json");

  // --- the old host's Escape reference: put an old NPC in the hall and let
  //     createHostBotBrain plan the exit/press the shut door. -----------------
  const hall = loaded.sceneGraph!.places.find((place) => place.id.endsWith(".floor-1.hall"))?.id
    ?? loaded.sceneGraph!.places.find((place) => place.id.includes("cbake-9"))?.id;
  if (!hall) throw new Error("493: no hall place");
  const hallRegion = loaded.regions!.places.find((place) => place.placeId === hall)?.regions[0];
  if (!hallRegion) throw new Error("493: no hall region");
  const oldNpc = agents.find((agent) => agent.role !== "player" && agent.id !== npcId);
  if (!oldNpc) throw new Error("493: no old host NPC");
  const at = { x: (hallRegion.minX + hallRegion.maxX) / 2, y: hallRegion.y, z: (hallRegion.minZ + hallRegion.maxZ) / 2 };
  for (const id of [npcId, oldNpc.id]) {
    loaded.world.enqueue({ kind: "setTransform", entity: id, position: at, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } });
  }
  loaded.world.commit(BigInt(Date.now()));
  await sleep(1000);
  const oldBefore = { override: oldNpc.override, goal: oldNpc.goal };
  // The old host brain runs in the host's botBrain; wait for its Escape claim
  // (a planEscapeGoal/claim) rather than a wander target.
  let oldEscaped = false;
  for (let i = 0; i < 80 && !oldEscaped; i += 1) {
    await sleep(250);
    const goal = oldNpc.override?.goal ?? oldNpc.goal;
    oldEscaped = goal !== undefined && placeAt(loaded.sceneGraph!, goal.x, goal.y, goal.z).id === "outside";
  }
  check("old host NPC Escape: the old createHostBotBrain claims an exit", oldEscaped, JSON.stringify({ before: oldBefore, now: oldNpc.override, place: oldNpc.goal }));

  // --- the bot-client's parity: patrol over the host NPC places from the same
  //     trapped hall; the old host Escape is the fallback the 493 must add. ---
  const patrolPlaces = [hall];
  const botLogs: string[] = [];
  const mission = {
    kind: "patrol" as const,
    places: patrolPlaces,
  };
  // Run the bot-client's patrol; the old host NPC above is the reference.
  void runMission(session, mission, {
    doctrine: brain.doctrine,
    policy: brain.policy,
    log: (line) => { botLogs.push(line); },
    timeoutMs: 20_000,
  }).then((code) => { print(`BOT patrol exit=${code}`); });
  await sleep(6000);
  const selfNow = world.self();
  const selfPlace = selfNow ? placeAt(world.sceneGraph()!, selfNow.x, selfNow.y, selfNow.z).id : "-";
  const escaped = selfPlace === "outside" || botLogs.some((line) => line.includes("crossPortal") || line.includes("goTo:outside"));
  check("bot-client patrol: the trapped hall Escape reaches the exit (the old host parity)", escaped, JSON.stringify({ place: selfPlace, logs: botLogs.slice(-8) }));
  const patrolEscaped = botLogs.some((line) => line.includes("patrol: escape") || line.includes("patrol: escape"));
  check("bot-client patrol: the Escape is the patrol's dead-leg fallback", patrolEscaped, JSON.stringify(botLogs.slice(-12)));

  // --- the policy/tactics parity matrix (the old FightBack/Evade/cover) ------
  const policy = JSON.stringify(brain.policy);
  check("npc-default policy: FightBack (returnFire/defend)", policy.includes("returnFire") && policy.includes("defend"));
  check("npc-default policy: Evade (survive/retreat)", policy.includes("survive") && policy.includes("retreat"));
  check("npc-default policy: cover (takeCover)", policy.includes("takeCover"));
  const tactics = readFileSync("packages/bot-client/src/tactics.ts", "utf8");
  check("bot-client tactics: cover/flee", /cover|takeCover|flee|retreat/i.test(tactics));
  const oldBrain = readFileSync("src/server/bot-brain.ts", "utf8");
  check("old host reference: FightBack/Evade/cover/Escape present", ["fightback", "evade", "nearestCover", "escape("].every((word) => oldBrain.includes(word)));
  const patrolSource = readFileSync("packages/bot-client/src/brain.ts", "utf8");
  check("bot-client patrol: Escape fallback (493)", /patrol: escape|escapeFromPatrol/.test(patrolSource) || patrolSource.includes("patrol: escape"));
  check("npc-default resolves as the npc role", brain.id === "npc-default" && brain.role === "npc");
  check("claim/doorGate surface (the 494 host facts) exists", typeof session.claims?.acquire === "function" && typeof session.world.doors === "function");

  session.close();
  await sleep(100);
  http.close();
  host.stop();
} catch (err) {
  failed += 1;
  print(`ERROR ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
} finally {
  console.log = originalLog;
  console.error = originalError;
}
print(`SUMMARY pass=${passed} fail=${failed}`);
if (failed > 0) process.exitCode = 1;
