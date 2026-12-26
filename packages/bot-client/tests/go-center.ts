// Scratch: walk back to the arena centre from wherever the pawn is, then hold.
import { connectBot } from "../../../packages/bot-client/src/connection.ts";
import { openNodeSocket } from "../../../packages/bot-client/src/node-socket.ts";
import { routeWalk } from "./route-walk.ts";
const token = (process.env.CE_TOKEN ?? "").trim();
const CENTER = { x: -2.40, z: 3.00 };
const session = await connectBot({ url: "ws://localhost:4173", token, name: "dev-1", role: "qa", openSocket: openNodeSocket, onLog: (l) => console.error(l) });
const world = session.world;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const t0 = Date.now();
const secs = () => ((Date.now() - t0) / 1000).toFixed(2);
const log = (line: string) => console.log(`t=${secs()}s ${line}`);
const started = Date.now();
while (!world.self() && Date.now() - started < 8000) await sleep(50);
while (!world.sceneGraph() && Date.now() - started < 8000) await sleep(50);
const self = world.self()!;
log(`seated ${self.x.toFixed(2)},${self.y.toFixed(2)},${self.z.toFixed(2)} place=${world.placeOf(self)?.id}`);
// 445: the walk to the centre is the production route nav (the brain stand:).
const walked = await routeWalk(session, CENTER, { timeoutMs: 90_000 });
const arrived = world.self();
if (walked.ok) {
  session.input.sendInput({ moveX: 0, moveZ: 0, yaw: arrived?.yaw ?? 0 });
  await sleep(150);
  log(`ARRIVED at ${arrived?.x.toFixed(2)},${arrived?.y.toFixed(2)},${arrived?.z.toFixed(2)} place=${arrived ? world.placeOf(arrived)?.id : "?"}`);
} else {
  log(`STUCK (route code=${walked.code}) at ${arrived?.x.toFixed(2)},${arrived?.y.toFixed(2)},${arrived?.z.toFixed(2)} d=${walked.d.toFixed(2)}`);
}
for (;;) {
  const me = world.self();
  log(`HOLD ${me?.x.toFixed(2)},${me?.y.toFixed(2)},${me?.z.toFixed(2)} place=${me ? world.placeOf(me)?.id : "?"} weapon=${world.weapon() ?? "none"} ammo=${world.ammo()}`);
  await sleep(5000);
}
