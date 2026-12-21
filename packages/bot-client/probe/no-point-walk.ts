/**
 * Task 391 — the command-layer no-point proof.
 *
 * One seat on the operator's host: the `stand` and `walk` handlers must reach
 * same-hall points on the far side of a wall/corner by the planned `stand:`
 * route, never by a direct wish. Every building capsule overlap is sampled
 * and counted; the run passes only with zero COLLIDE events.
 *
 * Run: CE_TOKEN=… npm run probe -- --tree proto no-point-walk.ts \
 *   --teams packages/bot-client/teams/team-a.json \
 *   --attach ws://127.0.0.1:4173 --label 391-no-point-walk
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { connectBot } from "../src/connection.ts";
import { openNodeSocket } from "../src/node-socket.ts";
import { createCommandHost } from "../src/commands.ts";
import { loadTeam, memberAt, resolveMemberBrain } from "../src/team-json.ts";
import { capsuleOverlapsAabb } from "../../../src/shared/pickups.ts";

const argv = process.argv.slice(2);
const arg = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const URL_ = arg("attach") ?? arg("url") ?? "ws://127.0.0.1:4173";
const NAME = arg("name") ?? "no-point-walk";
const label = arg("label") ?? "391-no-point-walk";
const teamsArg = arg("teams") ?? arg("team") ?? "";
const teamPath = teamsArg.split(",").find((row) => row.length > 0);
const token = (process.env.CE_TOKEN ?? "").trim()
  || readFileSync(join(homedir(), ".config/ce-arena/qa-token.pem"), "utf8").trim();

let collisions = 0;
let firstCollision = "";
let samples = 0;
let nonzeroWishes = 0;
let planDone = 0;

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

let brain: { doctrine: ReturnType<typeof resolveMemberBrain>["doctrine"]; policy?: ReturnType<typeof resolveMemberBrain>["policy"] } | undefined;
if (teamPath !== undefined) {
  const team = loadTeam(teamPath);
  const member = memberAt(team, 1) ?? team.members[0];
  if (member !== undefined) brain = resolveMemberBrain(member);
}
const host = createCommandHost({
  session,
  ...(brain ? { doctrine: brain.doctrine, policy: brain.policy } : {}),
  log: (line) => {
    if (line.includes("plan done")) planDone += 1;
    console.log(line);
  },
});

const rawSend = session.input.sendInput.bind(session.input);
session.input.sendInput = (cmd) => {
  if (Math.abs(cmd.moveX) + Math.abs(cmd.moveZ) > 1e-6) nonzeroWishes += 1;
  rawSend(cmd);
};

const boxes = world.aabbs.filter((box) => {
  const source = (box as { source?: string }).source ?? "";
  return !source.endsWith("-box") && source !== "aabb";
});

const sampler = setInterval(() => {
  const self = world.self();
  if (!self) return;
  samples += 1;
  for (const box of boxes) {
    const maxY = box.maxY ?? 0;
    if (maxY <= self.y + 0.35) continue;
    if (!capsuleOverlapsAabb(
      self.x,
      self.y,
      self.z,
      world.pawnRadius,
      world.pawnHeight,
      {
        minX: box.minX,
        maxX: box.maxX,
        minY: box.minY ?? 0,
        maxY,
        minZ: box.minZ,
        maxZ: box.maxZ,
      },
    )) continue;
    collisions += 1;
    if (firstCollision === "") {
      firstCollision = `box=${(box as { id?: number }).id ?? "?"} src=${(box as { source?: string }).source ?? "?"} at=${self.x.toFixed(2)},${self.y.toFixed(2)},${self.z.toFixed(2)}`;
      console.log(`COLLIDE ${firstCollision}`);
    }
    break;
  }
}, 50);

console.log(`NO-POINT start label=${label} self=${me.id} place=${world.placeOf(me)?.id ?? "?"} pos=${me.x.toFixed(2)},${me.y.toFixed(2)},${me.z.toFixed(2)} players=[${[...world.playerIds()].join(",")}] brain=${brain ? "team" : "default"}`);
console.log(`NO-POINT team=${teamPath ?? "-"} boxes=${boxes.length}`);

let code = 0;
try {
  // Same hall, opposite the wall/corner: place=hall, planPath=3 points, LOS blocked.
  const stand = await host.dispatch({ id: "no-point-stand", name: "stand", args: { x: -24, y: 0, z: 25 } });
  console.log(`NO-POINT stand ok=${stand.ok ? 1 : 0} code=${"code" in stand && stand.code !== undefined ? stand.code : "-"} why=${stand.ok ? "-" : stand.why}`);
  if (!stand.ok) code = 1;
  const walk = await host.dispatch({
    id: "no-point-walk",
    name: "walk",
    args: { points: [{ x: -30, z: 28 }] },
  });
  console.log(`NO-POINT walk ok=${walk.ok ? 1 : 0} code=${"code" in walk && walk.code !== undefined ? walk.code : "-"} why=${walk.ok ? "-" : walk.why}`);
  if (!walk.ok) code = 1;
} finally {
  clearInterval(sampler);
  session.close();
  await new Promise((r) => setTimeout(r, 300));
}
console.log(`NO-POINT result label=${label} collide=${collisions} samples=${samples} plans=${planDone} nonzeroWishes=${nonzeroWishes} exit=${code}${firstCollision ? ` first=${firstCollision}` : ""}`);
process.exit(collisions === 0 ? code : 1);
