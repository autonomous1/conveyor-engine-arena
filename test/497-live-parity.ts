// 497 — post-496 live parity: the 496 host with the 495 launcher's 8 NPC
// instances + the 486 command-suite's 8 player seats (4v4), the live
// `goto <place>` place step, the wall table. The 486/488 drivers are the
// reference; this runner only orchestrates the 496 production and the
// command-suite, then records the log.
import { execFileSync, spawn } from "node:child_process";
import { startLiveArena } from "./support/live-arena.ts";
import { delay } from "./support/live-arena.ts";

const HALL = "brutalist-building-1-cbake-9.floor-1.hall";
const root = process.cwd();
execFileSync("npm", ["run", "build:bot"], { cwd: root, stdio: "ignore" });
const arena = await startLiveArena({ npcInstances: true, npcRestartMs: 200 });
try {
  const started = Date.now();
  while ((arena.host.npcPids?.().length ?? 0) < 8 && Date.now() - started < 30_000) await delay(100);
  const pids = arena.host.npcPids?.() ?? [];
  process.stdout.write(`NPC_INSTANCES pids=${pids.length} [${pids.join(",")}]\n`);
  const child = spawn("npm", ["run", "probe", "--", "--tree", "proto", "command-suite.ts", "--shell", "--seats", "8", "--attach", arena.url, "--label", "497-live"], {
    cwd: root,
    env: { ...process.env, CE_TOKEN: arena.token },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (chunk: Buffer) => { const text = String(chunk); out += text; process.stdout.write(text); });
  child.stderr.on("data", (chunk: Buffer) => { const text = String(chunk); out += text; process.stderr.write(text); });
  const send = (line: string): void => child.stdin.write(`${line}\n`);
  // Let the shell open the 8 player seats, then the 486 cells with the place
  // step replacing the 486 goto-at (the 488's outside goto used the 419 and did
  // not exercise the proto walkToPlace). The 495's 8 NPC instances are the
  // opponent side; the 496 host holds the facts.
  await delay(3000);
  send("team a arm");
  send("team b arm");
  await delay(4000);
  send(`team a goto ${HALL}`);
  send(`team b goto ${HALL}`);
  await delay(8000);
  send("team a reload");
  send("team a hunt 2");
  await delay(12000);
  send("team a status");
  send("team b status");
  await delay(2000);
  send("q");
  const exit = await new Promise<number>((resolve) => child.on("close", (code) => resolve(code ?? 1)));
  process.stdout.write(`COMMAND_SUITE exit=${exit}\n`);
  const placePlans = (out.match(/PLANSTART what=place/g) ?? []).length;
  const pointPlans = (out.match(/PLANSTART what=point/g) ?? []).length;
  const collide = (out.match(/wall COLLIDE/g) ?? []).length;
  const contact = (out.match(/wall CONTACT/g) ?? []).length;
  process.stdout.write(`PLAN SUMMARIES place=${placePlans} point=${pointPlans} wallCollide=${collide} wallContact=${contact}\n`);
} finally {
  await arena.close();
}
