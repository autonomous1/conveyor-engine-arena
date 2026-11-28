/**
 * Task 235 P0 — a live `hunt` with genuinely empty args, so the handler default
 * comes from the doctrine (the shell and the trial table both hardcode minutes).
 *
 * The command host is the fork under test: the canonical `../src/commands.ts`
 * import is redirected to `proto/commands.ts` by `npm run probe -- --tree proto`,
 * so this is not a production probe (D16). One session, one seat, clean close.
 *
 * Run: CE_TOKEN=… npm run probe -- --tree proto hunt-noargs.ts --url ws://127.0.0.1:4173
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { connectBot } from "../src/connection.ts";
import { openNodeSocket } from "../src/node-socket.ts";
import { createCommandHost } from "../src/commands.ts";

const argv = process.argv.slice(2);
const arg = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const URL_ = arg("url") ?? "ws://127.0.0.1:4173";
const NAME = arg("name") ?? "hunt-noargs";
const token = (process.env.CE_TOKEN ?? "").trim()
  || readFileSync(join(homedir(), ".config/ce-arena/qa-token.pem"), "utf8").trim();

const session = await connectBot({
  url: URL_,
  token,
  name: NAME,
  role: "qa",
  openSocket: openNodeSocket,
  onLog: (line) => console.error(`[conn] ${line}`),
});
const world = session.world;
const joinAt = Date.now();
while ((!world.self() || !world.sceneGraph()) && Date.now() - joinAt < 15_000) await new Promise((r) => setTimeout(r, 50));
const me = world.self();
if (!me || !world.sceneGraph()) {
  console.error(`DRIVER abort why=no-self-or-graph self=${me ? me.id : "none"} graph=${world.sceneGraph() ? "yes" : "no"}`);
  session.close();
  process.exit(2);
}
console.log(`DRIVER join self=${me.id} place=${world.placeOf(me)?.id ?? "?"} weapon=${world.weapon() ?? "none"} ammo=${world.ammo()} players=[${[...world.playerIds()].join(",")}]`);

// The host's log sink is the artifact: the loader's BRAIN dump and every HUNT line.
const host = createCommandHost({ session, log: (line) => console.log(line) });

const started = Date.now();
let code = 1;
try {
  // Setup only: the outside weapon can be consumed on a long-lived host; a key
  // opens the hall where the remaining weapons sit. The measured command is hunt.
  if (argv.includes("--getkey")) {
    const key = await host.dispatch({ id: "hunt-noargs-key", name: "getkey", args: {} });
    console.log(`DRIVER getkey ok=${key.ok ? 1 : 0} why=${key.ok ? "-" : key.why} keys=[${world.keys().join(",")}] ms=${Date.now() - started}`);
  }
  const arm = await host.dispatch({ id: "hunt-noargs-arm", name: "arm", args: {} });
  console.log(`DRIVER arm ok=${arm.ok ? 1 : 0} why=${arm.ok ? "-" : arm.why} weapon=${world.weapon() ?? "none"} ms=${Date.now() - started}`);
  if (!arm.ok) {
    console.log(`DRIVER abort why=not-armed`);
    process.exit(1);
  }
  if (argv.includes("--arm-only")) {
    console.log(`DRIVER arm-only done weapon=${world.weapon() ?? "none"} ammo=${world.ammo()}`);
    process.exit(0);
  }
  // Empty args by default: the parse/handler default is the doctrine's
  // hunt.minutes. `--minutes N` is the live A/B's fixed length.
  const minutes = arg("minutes");
  const hunt = await host.dispatch({
    id: "hunt-noargs",
    name: "hunt",
    args: minutes === undefined ? {} : { minutes: Number(minutes) },
  });
  console.log(`DRIVER hunt result ok=${hunt.ok ? 1 : 0} code=${"code" in hunt && hunt.code !== undefined ? hunt.code : "-"} why=${hunt.ok ? "-" : hunt.why} data=${hunt.ok ? JSON.stringify(hunt.data ?? {}) : "-"} ms=${Date.now() - started}`);
  code = hunt.ok ? 0 : 1;
} finally {
  session.close();
  await new Promise((r) => setTimeout(r, 300));
}
process.exit(code);
