// 412: the DAG range-finder local-navigation gym (tracked driver).
//
// Drives the live seats with the DAG sensor + gap planner directly (no
// production brain edit). The sensor modes are full / sliding / attention; the
// static cache is per-bot by default and the shared variant is measured. The
// scenarios are the pads' hall, a long hall run, a goal behind the start, the
// 1.073 m unlocked hall door (the 405 token/rank gate, read-only), the e1
// landing (the lift approach) and a crossing/contact run. The grid stays the
// fallback; the 405 gate is read-only.
//   npm run probe -- --tree proto ../tests/dag-gym.ts --attach ws://127.0.0.1:4173 \
//     --bots 2 --scenario hall --sensor full --cache per-bot --timeout 20 --seed 412
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { connectBot, type BotSession } from "../src/connection.ts";
import { openNodeSocket } from "../src/node-socket.ts";
import { createDagRangeSensor, type DagSensorMode, type DagScan } from "../proto/nav/dag-sensor.ts";
import { createGapPlanner, type GapCommand, type GapPeer, type GapWedge } from "../proto/nav/gap.ts";
import { portalQueue } from "../proto/portal-queue.ts";
import { doneClaimKey } from "../proto/nav/move.ts";
import { planPath, planWedge } from "../../../src/shared/nav/path.ts";
import { createNavCache } from "../../../src/shared/nav/legs.ts";
import type { Gate } from "../../../src/shared/nav/route.ts";
import type { ScenePortal } from "../../../src/shared/scene-graph.ts";
import { capsuleOverlapsAabb } from "../../../src/shared/pickups.ts";
import { doorLeafBox } from "../../../src/shared/doors.ts";

const args = new Map<string, string>();
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 1) if (argv[i]!.startsWith("--")) args.set(argv[i]!.slice(2), argv[i + 1] ?? "");

const ATTACH = args.get("attach") ?? "ws://127.0.0.1:4173";
const BOTS = Math.max(1, Math.min(8, Number(args.get("bots") ?? 2)));
const SCENARIO = (args.get("scenario") ?? "hall") as ScenarioName;
// `--sensor` is the 412 flag; the 414 task's appendix uses `--mode` for the same
// full/sliding/attention mode (the mode is the sensor mode).
const SENSOR = (args.get("sensor") ?? args.get("mode") ?? "full") as DagSensorMode;
// 419: the 415 look-ahead is rejected (the 417 reverse: 1/2, 34 wall, the seat 1
// west wall loop). The default is the 416 forward first point >= 0.8 m with the
// 416 clear arrival target; `--lookahead 415` remains for the rejected baseline.
const LOOKAHEAD = (args.get("lookahead") ?? "416") as "415" | "416";
// 419: the 2-bot reverse ordering option. `seat2-first` holds the seat 1 at the
// route subgoal until the seat 2 has reached (the 416's seat 1 4.14 clear arrival
// blocked the seat 2; the 415's seat 2 passed first). `off` is the 416 baseline.
const ORDER = (args.get("order") ?? "seat2-first") as "seat2-first" | "off";
const CACHE = (args.get("cache") ?? "per-bot") as "per-bot" | "shared";
const TIMEOUT_S = Number(args.get("timeout") ?? 20);
const SEED = Number(args.get("seed") ?? 412);
const LABEL = args.get("label") ?? "412-dag-gym";
const OUT = args.get("out") ?? "";
const token = (process.env.CE_TOKEN ?? "").trim() || readFileSync(join(homedir(), ".config/ce-arena/qa-token.pem"), "utf8").trim();

type ScenarioName = "hall" | "corridor" | "reverse" | "door" | "elevator" | "contact";
const SCENARIOS: readonly ScenarioName[] = ["hall", "corridor", "reverse", "door", "elevator", "contact"];
if (!SCENARIOS.includes(SCENARIO)) {
  console.error(`412-dag-gym: unknown scenario ${SCENARIO} (${SCENARIOS.join("/")})`);
  process.exit(2);
}
if (!["full", "sliding", "attention"].includes(SENSOR)) {
  console.error(`412-dag-gym: unknown sensor ${SENSOR} (full/sliding/attention)`);
  process.exit(2);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const STAMP = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const BASE = `${LABEL}-${SCENARIO}-${SENSOR}-${CACHE}-${BOTS}-${STAMP}`;
const LOG = `plan/dsh-tasks/logs/${BASE}.log`;
const JSON_OUT = `plan/dsh-tasks/logs/${BASE}.json`;
mkdirSync("plan/dsh-tasks/logs", { recursive: true });
const started = Date.now();
const lines: string[] = [];
const t = (): number => (Date.now() - started) / 1000;
const record = (line: string): void => {
  const row = `t=${t().toFixed(2)}s ${line}`;
  lines.push(row);
  console.log(row);
};

type Pad = { x: number; z: number; yaw: number; team: "a" | "b"; slot: number };
const PADS: readonly Pad[] = [
  { x: -37.512672, z: 29.59561, yaw: 180, team: "a", slot: 0 },
  { x: -30.561604, z: 29.59561, yaw: 180, team: "a", slot: 1 },
  { x: -27.843872, z: 29.59561, yaw: 180, team: "a", slot: 2 },
  { x: -25.126143, z: 29.59561, yaw: 180, team: "a", slot: 3 },
  { x: 51.081112, z: -32.7872, yaw: 270, team: "b", slot: 0 },
  { x: 51.081112, z: -25.83606, yaw: 270, team: "b", slot: 1 },
  { x: 51.081112, z: -23.11832, yaw: 270, team: "b", slot: 2 },
  { x: 51.081112, z: -20.4006, yaw: 270, team: "b", slot: 3 },
];
type SeatGoal = { x: number; z: number };
// One goal per pad slot (the per-seat goal spreads the bots so the hall/corridor
// runs are not a crowd to one point; the door runs share the door but not the
// far point). The contact scenario swaps the active pads.
const GOALS: Record<Exclude<ScenarioName, "contact">, Record<"a" | "b", readonly SeatGoal[]>> = {
  hall: {
    a: [{ x: -35, z: 25 }, { x: -32, z: 25 }, { x: -29, z: 25 }, { x: -27, z: 25 }],
    b: [{ x: 50, z: -32 }, { x: 47, z: -32 }, { x: 44, z: -32 }, { x: 41, z: -32 }],
  },
  corridor: {
    a: [{ x: -43, z: 26 }, { x: -42.5, z: 28 }, { x: -42, z: 30 }, { x: -41.5, z: 32 }],
    b: [{ x: 44, z: -32 }, { x: 42, z: -32 }, { x: 40, z: -32 }, { x: 38, z: -32 }],
  },
  reverse: {
    a: [{ x: -37, z: 39 }, { x: -36.5, z: 40 }, { x: -36, z: 41 }, { x: -35.5, z: 41 }],
    b: [{ x: 62, z: -32 }, { x: 60, z: -32 }, { x: 58, z: -32 }, { x: 57, z: -32 }],
  },
  elevator: {
    a: [{ x: -36.5, z: 26 }, { x: -36, z: 27 }, { x: -35.5, z: 27 }, { x: -35, z: 28 }],
    b: [{ x: 51, z: -31.5 }, { x: 53, z: -31.5 }, { x: 54, z: -30.5 }, { x: 54, z: -28.5 }],
  },
  door: {
    a: [{ x: -19.5, z: 28.5 }, { x: -19.2, z: 29.5 }, { x: -18.9, z: 30.5 }, { x: -18.6, z: 31.5 }],
    b: [{ x: 52.25, z: -15 }, { x: 53.5, z: -14.5 }, { x: 54.5, z: -13.5 }, { x: 55.5, z: -12.5 }],
  },
};
const TEAM_DOOR: Record<"a" | "b", string> = {
  a: "brutalist-building-1-cbake.door-1-1-9-22-0",
  b: "brutalist-building-1-cbake-5.door-1-1-9-22-0",
};

function teamOfPad(pad: Pad): "a" | "b" {
  return pad.team;
}

function nearestPad(x: number, z: number): Pad | undefined {
  let best: Pad | undefined;
  let bestD = 1.5;
  for (const pad of PADS) {
    const d = Math.hypot(pad.x - x, pad.z - z);
    if (d < bestD) {
      best = pad;
      bestD = d;
    }
  }
  return best;
}

type BotTrace = {
  seat: number;
  id: number | null;
  team: "a" | "b";
  slot: number;
  start: { x: number; z: number } | null;
  startYaw: number;
  goal: { x: number; z: number };
  reached: boolean;
  goalS: number | null;
  settleTicks: number;
  finalDistM: number;
  travelM: number;
  wallContactTicks: number;
  wallCollisions: number;
  peerContactTicks: number;
  peerCollisions: number;
  stuckS: number;
  stuckEpisodes: number;
  localMinima: number;
  noGapTicks: number;
  blockedTicks: number;
  tokenWaitTicks: number;
  scanAvgMs: number;
  scanMaxMs: number;
  scanRays: number;
  scans: number;
  rayBudget: number;
  cacheSize: number;
  cacheHits: number;
  cacheMisses: number;
  cacheInvalidated: number;
  falseFreeBins: number;
  falseBlockedBins: number;
  validateTicks: number;
  refAvgMs: number;
  minGapM: number | null;
  minChosenWidthM: number | null;
  saccades: number;
  glances: number;
  lastNode: string | undefined;
  doorTag: string;
  doorRequestS: number | null;
  doorGrantS: number | null;
  doorOpenS: number | null;
  doorCrossS: number | null;
  doorDoneS: number | null;
  doneClaimed: boolean;
  tokenHeld: boolean;
  lastGapStatus: string;
};

type Vel = { x: number; z: number };
type VelSample = { tick: number; x: number; z: number };
type Tracker = { samples: Map<number, VelSample>; vel: Map<number, Vel> };

function velUpdate(tracker: Tracker, tick: number, id: number, x: number, z: number): void {
  const prev = tracker.samples.get(id);
  if (prev !== undefined) {
    const dt = tick - prev.tick;
    if (dt > 0) {
      const dx = x - prev.x;
      const dz = z - prev.z;
      if (Math.hypot(dx, dz) <= 1.0) tracker.vel.set(id, { x: dx / dt / 0.05, z: dz / dt / 0.05 });
      else tracker.vel.set(id, { x: 0, z: 0 });
    }
  }
  tracker.samples.set(id, { tick, x, z });
}

function velOf(tracker: Tracker, id: number | undefined): Vel {
  return (id !== undefined && tracker.vel.get(id)) || { x: 0, z: 0 };
}

// 415: the existing place/portal global route (planPath = planRoute + planLegs +
// the grid legs) and the shared 402/403 planWedge start-escape. The 412 gym
// bypassed both (it drove the final goal directly); the 415 gym uses the route's
// next subgoal and the shared wedge only as the start/wedge escape.
const NAV_CLEARANCE = 0.06;
const DEWEDGE_M = 2.0;

function navViewOf(world: BotSession["world"]) {
  const doors = [];
  for (const state of world.doors()) {
    const body = world.doorBody(state.id);
    if (!body) continue;
    doors.push({ ...body, open: state.open, locked: state.locked });
  }
  return { aabbs: [...world.aabbs], doors, pawnRadius: world.pawnRadius, pawnHeight: world.pawnHeight };
}

function gateFor(world: BotSession["world"]): (portal: ScenePortal) => Gate {
  return (portal) => {
    if (!portal.door) return "open";
    const state = world.door(portal.door);
    const body = world.doorBody(portal.door);
    if (!state || !body) return "unusable";
    if (state.open) return "open";
    if (state.locked) return "locked"; // the gym holds no keys
    return "closed-unlocked";
  };
}

/** The shared 402/403 planWedge at the actual pose, plus the 403 0.2 m goal extension. */
function planEscape(world: BotSession["world"], pose: { x: number; y: number; z: number }, cache: ReturnType<typeof createNavCache>): GapWedge {
  const graph = world.sceneGraph();
  if (!graph) return { ok: false, reason: "no-graph", maxM: DEWEDGE_M };
  const view = navViewOf(world);
  const wedge = planWedge(graph, pose, gateFor(world), {
    view,
    cabs: world.cabs(),
    regions: world.regions(),
    cache,
    clearance: NAV_CLEARANCE,
    maxM: DEWEDGE_M,
  });
  if (!wedge.ok) return { ok: false, reason: wedge.reason, maxM: DEWEDGE_M };
  const points = wedge.points;
  const clear = points[points.length - 1]!;
  const prev = points[points.length - 2] ?? pose;
  let target = { x: clear[0], z: clear[2] };
  const dx = clear[0] - prev[0];
  const dz = clear[2] - prev[2];
  const len = Math.hypot(dx, dz);
  if (len > 1e-6) {
    const ext = { x: clear[0] + (dx / len) * 0.2, z: clear[2] + (dz / len) * 0.2 };
    let blocked = world.placeOf({ x: ext.x, y: pose.y, z: ext.z })?.id !== wedge.placeId;
    if (!blocked) {
      for (const box of world.aabbs) {
        if (capsuleOverlapsAabb(ext.x, pose.y, ext.z, world.pawnRadius + NAV_CLEARANCE, world.pawnHeight, box)) {
          blocked = true;
          break;
        }
      }
    }
    if (!blocked) {
      for (const state of world.doors()) {
        if (state.open) continue;
        const body = world.doorBody(state.id);
        if (body && capsuleOverlapsAabb(ext.x, pose.y, ext.z, world.pawnRadius + NAV_CLEARANCE, world.pawnHeight, doorLeafBox(body))) {
          blocked = true;
          break;
        }
      }
    }
    if (!blocked) target = ext;
  }
  return { ok: true, points, clear: { x: clear[0], z: clear[2] }, target, placeId: wedge.placeId, maxM: DEWEDGE_M };
}

type RouteState = {
  points: Array<[number, number, number]>;
  subgoal: { x: number; z: number };
  /** 416: the plan's last (clear) point — the arrival target; the scenario goal
   * may be blocked (the south seat 1 goal -37,39 is 0.11 m from the wall/prop). */
  final: { x: number; z: number };
  remainingM: number;
  key: string;
  ok: boolean;
  reason: string;
  direct: { x: number; z: number };
  plannedAt: number;
  cache: ReturnType<typeof createNavCache>;
};

function planRouteFor(
  world: BotSession["world"],
  pose: { x: number; y: number; z: number },
  goal: { x: number; z: number },
  key: string,
  cache: ReturnType<typeof createNavCache>,
  lookahead: "415" | "416" = "415",
): RouteState {
  const direct = { x: goal.x, z: goal.z };
  const graph = world.sceneGraph();
  const remainingDirect = Math.hypot(goal.x - pose.x, goal.z - pose.z);
  if (!graph) {
    return { points: [], subgoal: direct, final: direct, remainingM: remainingDirect, key, ok: false, reason: "no-graph", direct, plannedAt: Date.now(), cache };
  }
  const plan = planPath(graph, pose, { x: goal.x, y: pose.y, z: goal.z }, gateFor(world), {
    view: navViewOf(world),
    cabs: world.cabs(),
    regions: world.regions(),
    cache,
    clearance: NAV_CLEARANCE,
  });
  if (!plan.ok) {
    return { points: [], subgoal: direct, final: direct, remainingM: remainingDirect, key, ok: false, reason: plan.reason, direct, plannedAt: Date.now(), cache };
  }
  const points = plan.points as Array<[number, number, number]>;
  // 417: the look-ahead is selectable. `415` = the backwards loop (the last
  // point >= 0.8 m; the 415 ordering); `416` = the forward first point >= 0.8 m
  // (the 416 ordering). The final is the plan's last (clear) point in both; the
  // remaining is the path length from the pose through the subgoal/rest.
  let index = points.length - 1;
  if (lookahead === "416") {
    for (let i = 1; i < points.length; i += 1) {
      if (Math.hypot(points[i]![0] - pose.x, points[i]![2] - pose.z) >= 0.8) {
        index = i;
        break;
      }
    }
  } else {
    for (let i = points.length - 1; i >= 0; i -= 1) {
      if (Math.hypot(points[i]![0] - pose.x, points[i]![2] - pose.z) >= 0.8) {
        index = i;
        break;
      }
    }
  }
  const subgoal = { x: points[index]![0], z: points[index]![2] };
  const final = { x: points[points.length - 1]![0], z: points[points.length - 1]![2] };
  let remainingM = Math.hypot(subgoal.x - pose.x, subgoal.z - pose.z);
  for (let i = index + 1; i < points.length; i += 1) {
    remainingM += Math.hypot(points[i]![0] - points[i - 1]![0], points[i]![2] - points[i - 1]![2]);
  }
  return { points, subgoal, final, remainingM, key, ok: true, reason: "ok", direct, plannedAt: Date.now(), cache };
}

// 416: the door input-admission telemetry. The socket wrapper counts the bot's
// own input frames (seq) without editing connection.ts/input.ts (read-only);
// the host's admitted seq is session.net.processedInput() (the snapshot's
// lastProcessedInput). The HOST line logs both + the received frames/snapshots.
type InputStats = { seq: number; frames: number; use: number; fire: number; grenade: number };
const inputStats: InputStats[] = Array.from({ length: BOTS }, () => ({ seq: 0, frames: 0, use: 0, fire: 0, grenade: 0 }));
function openWrappedSocket(stats: InputStats) {
  return (url: string) => {
    const socket = openNodeSocket(url);
    const orig = socket.send.bind(socket);
    socket.send = (text: string): boolean => {
      try {
        const m = JSON.parse(text) as { type?: string; seq?: number };
        if (m.type === "input" && typeof m.seq === "number") {
          stats.seq = m.seq;
          stats.frames += 1;
        } else if (m.type === "use") {
          stats.use += 1;
        } else if (m.type === "fire") {
          stats.fire += 1;
        } else if (m.type === "grenade") {
          stats.grenade += 1;
        }
      } catch {
        /* a non-JSON frame; forward it anyway */
      }
      return orig(text);
    };
    return socket;
  };
}

const sessions: BotSession[] = [];
const traces: BotTrace[] = [];
let aborted = false;
let abortReason = "";
const teams: Record<"a" | "b", number[]> = { a: [], b: [] };
// 414: the exact-DAG identity in every summary (the 412 logged it only in the
// GYM dag line): hash, triangles, nodes, chunks, and the AABB collision count.
let dagIdentity = { hash: "?", tris: 0, nodes: 0, chunks: 0, aabbs: 0 };
const doorOfSeat = new Map<
  number,
  {
    id: string;
    atA: { x: number; z: number };
    atB: { x: number; z: number };
    placeA: string;
    placeB: string;
    hinge: { x: number; z: number };
    team: "a" | "b";
  }
>();
const doorState = new Map<
  number,
  { requestS: number | null; grantS: number | null; slotS: number | null; alignS: number | null; openS: number | null; crossS: number | null; doneS: number | null; pressAt: number }
>();

record(
  `GYM start label=${LABEL} scenario=${SCENARIO} mode=${SENSOR} cache=${CACHE} bots=${BOTS} timeout=${TIMEOUT_S}s seed=${SEED} lookahead=${LOOKAHEAD} order=${ORDER} attach=${ATTACH}`,
);

try {
  for (let i = 1; i <= BOTS; i += 1) {
    const session = await connectBot({
      url: ATTACH,
      token,
      name: `${LABEL}-${i}-${STAMP.slice(11, 19)}`,
      role: "qa",
      openSocket: openWrappedSocket(inputStats[i - 1]!),
      onLog: (l) => {
        record(`[conn] seat=${i} ${l}`);
        if (/close code=|socket:closed/i.test(l)) {
          aborted = true;
          abortReason = `seat ${i} closed`;
        }
      },
    });
    sessions.push(session);
    const world = session.world;
    const waitStart = Date.now();
    while ((!world.self() || !world.sceneGraph()) && Date.now() - waitStart < 15_000) await sleep(50);
    const me = world.self();
    if (!me) {
      aborted = true;
      abortReason = `seat ${i} has no self`;
      break;
    }
    const pad = nearestPad(me.x, me.z);
    const team = pad?.team ?? (me.id <= 12 ? "a" : "b");
    const slot = pad?.slot ?? (team === "a" ? (me.id - 9) % 4 : (me.id - 13) % 4);
    const here = world.placeOf(me)?.id;
    const goal =
      SCENARIO === "contact"
        ? { x: me.x, z: me.z }
        : SCENARIO === "door" && here === "outside"
          ? GOALS.hall[team][slot]!
          : GOALS[SCENARIO][team][slot]!;
    const trace: BotTrace = {
      seat: i,
      id: me.id,
      team,
      slot,
      start: { x: me.x, z: me.z },
      startYaw: me.yaw,
      goal,
      reached: false,
      goalS: null,
      settleTicks: 0,
      finalDistM: 0,
      travelM: 0,
      wallContactTicks: 0,
      wallCollisions: 0,
      peerContactTicks: 0,
      peerCollisions: 0,
      stuckS: 0,
      stuckEpisodes: 0,
      localMinima: 0,
      noGapTicks: 0,
      blockedTicks: 0,
      tokenWaitTicks: 0,
      scanAvgMs: 0,
      scanMaxMs: 0,
      scanRays: 0,
      scans: 0,
      rayBudget: 0,
      cacheSize: 0,
      cacheHits: 0,
      cacheMisses: 0,
      cacheInvalidated: 0,
      falseFreeBins: 0,
      falseBlockedBins: 0,
      validateTicks: 0,
      refAvgMs: 0,
      minGapM: null,
      minChosenWidthM: null,
      saccades: 0,
      glances: 0,
      lastNode: undefined,
      doorTag: "-",
      doorRequestS: null,
      doorGrantS: null,
      doorOpenS: null,
      doorCrossS: null,
      doorDoneS: null,
      doneClaimed: false,
      tokenHeld: false,
      lastGapStatus: "none",
    };
    traces.push(trace);
    teams[team].push(me.id);
    if (SCENARIO === "door") {
      const doorId = TEAM_DOOR[team];
      const state = world.door(doorId);
      const body = world.doorBody(doorId);
      if (!state || !body) {
        record(`GYM seat=${i} door=${doorId} missing (state=${state ? 1 : 0} body=${body ? 1 : 0})`);
        aborted = true;
        abortReason = `door ${doorId} missing`;
        break;
      }
      if (state.locked) {
        record(`GYM seat=${i} door=${doorId} LOCKED (key=${body.key ?? "-"}) skip`);
        aborted = true;
        abortReason = `door ${doorId} locked (key=${body.key ?? "-"})`;
        break;
      }
      const portal = world.sceneGraph()?.portals.find((p) => p.door === doorId);
      const atA = portal ? { x: portal.at.a[0], z: portal.at.a[2] } : { x: body.position[0], z: body.position[2] };
      const atB = portal ? { x: portal.at.b[0], z: portal.at.b[2] } : { x: body.position[0], z: body.position[2] };
      const placeA = portal?.a ?? (here ?? "");
      const placeB = portal?.b ?? "outside";
      doorOfSeat.set(i, { id: doorId, atA, atB, placeA, placeB, hinge: { x: body.position[0], z: body.position[2] }, team });
      trace.doorTag = doorId;
      doorState.set(i, { requestS: null, grantS: null, slotS: null, alignS: null, openS: null, crossS: null, doneS: null, pressAt: 0 });
    }
    record(
      `GYM seat=${i} self=${me.id} team=${team} slot=${slot} start=${me.x.toFixed(2)},${me.z.toFixed(2)} yaw=${(me.yaw * 180 / Math.PI).toFixed(0)} goal=${goal.x},${goal.z} place=${world.placeOf(me)?.id ?? "?"}`,
    );
  }

  // The contact scenario swaps each active team's pads (a crossing run).
  if (SCENARIO === "contact") {
    for (const team of ["a", "b"] as const) {
      const rows = traces.filter((tr) => tr.team === team);
      const pads = rows.map((tr) => ({ x: tr.start!.x, z: tr.start!.z }));
      for (let k = 0; k < rows.length; k += 1) {
        const target = pads[pads.length - 1 - k]!;
        rows[k]!.goal = { x: target.x, z: target.z };
      }
    }
  }

  // The 405 token/rank gate is per team: rank by self id among the active seats.
  for (const team of ["a", "b"] as const) {
    teams[team].sort((a, b) => a - b);
    for (let rank = 0; rank < teams[team].length; rank += 1) {
      const tr = traces.find((row) => row.id === teams[team][rank]);
      if (tr) tr.doorTag = `${tr.doorTag}|rank=${rank}`;
    }
  }

  // 424: the 423 world.pawnRadius is the self's host view.radius (the 421/423
  // contract, ~0.45 for the owned player), not the static 0.4 ArenaView radius.
  // Wait for the self view before the GYM dag/planners so the gym's wall/gap
  // test and the gap planner use the host's effective collision radius (the
  // 421 stall probe: 0.4 overlaps 0 / 0.45 overlaps 2 at the A-hall corner).
  const selfWaitStart = Date.now();
  while (Date.now() - selfWaitStart < 3000 && sessions[0]!.world.pawnRadius <= 0.4) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const dag = sessions[0]!.world.spatialDag();
  const hash = sessions[0]!.world.spatialDagHash() ?? "?";
  const tris = dag ? dag.chunks.reduce((n, c) => n + (c.geometry.getIndex()?.count ?? 0) / 3, 0) : 0;
  dagIdentity = { hash, tris, nodes: dag?.nodes.length ?? 0, chunks: dag?.chunks.length ?? 0, aabbs: sessions[0]!.world.aabbs.length };
  record(
    `GYM dag hash=${hash} tris=${tris} nodes=${dag?.nodes.length ?? 0} aabbs=${sessions[0]!.world.aabbs.length} chunks=${dag?.chunks.length ?? 0} pawnRadius=${sessions[0]!.world.pawnRadius} pawnHeight=${sessions[0]!.world.pawnHeight}`,
  );

  const sensors = sessions.map((session) =>
    createDagRangeSensor(session.world, {
      mode: SENSOR,
      cacheScope: CACHE,
      rays: 24,
      fovDeg: 200,
      rangeM: 12,
      lookaheadM: 0.8,
      rayBudget: 12,
      saccadeRays: 12,
      tickMs: 50,
    }),
  );
  const refs = sessions.map((session) =>
    createDagRangeSensor(session.world, {
      mode: "full",
      cacheScope: "per-bot",
      rays: 24,
      fovDeg: 200,
      rangeM: 12,
      lookaheadM: 0.8,
      tickMs: 50,
    }),
  );
  const radius = sessions[0]!.world.pawnRadius;
  const routeCaches = sessions.map(() => createNavCache());
  let routes: Array<RouteState | undefined> = sessions.map(() => undefined);
  const planners = sessions.map((session, index) =>
    createGapPlanner({
      radius,
      minGapM: radius * 2 + 0.05,
      narrowM: radius * 2 + 0.4,
      arriveM: 0.2,
      brakeMarginM: 0.1,
      peerM: 3,
      timeHorizonS: 2,
      escape: (pose) => {
        const wedge = planEscape(session.world, pose, routeCaches[index]!);
        // 417: the normal clear start (`already-clear`) is not a wedge and no
        // longer logs; the 415/416's every-no-gap WEDGE already-clear noise is
        // suppressed (telemetry-only; the command/plan is unchanged).
        if (!wedge.ok && wedge.reason === "already-clear") return wedge;
        record(
          `WEDGE t=${t().toFixed(2)}s seat=${index + 1} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} ok=${wedge.ok ? 1 : 0} reason=${wedge.reason ?? "ok"}` +
            (wedge.ok
              ? ` points=${wedge.points?.length ?? 0} clear=${wedge.clear!.x.toFixed(2)},${wedge.clear!.z.toFixed(2)} to=${wedge.target!.x.toFixed(2)},${wedge.target!.z.toFixed(2)} place=${wedge.placeId ?? "-"} maxM=${wedge.maxM?.toFixed(2) ?? "-"}`
              : ` maxM=${wedge.maxM?.toFixed(2) ?? "-"}`),
        );
        return wedge;
      },
    }),
  );
  const tracker: Tracker = { samples: new Map(), vel: new Map() };
  const lastPos = traces.map((tr) => ({ x: tr.start?.x ?? 0, z: tr.start?.z ?? 0 }));
  let bestProgress = traces.map((tr) => (tr.start ? Math.hypot(tr.goal.x - tr.start.x, tr.goal.z - tr.start.z) : 0));
  let progressAt = traces.map(() => t());
  let stuckActive = traces.map(() => false);
  let minimaActive = traces.map(() => false);
  let prevWallContact = traces.map(() => false);
  let prevPeerContact = traces.map(() => false);
  let lastCmd: Array<GapCommand | undefined> = traces.map(() => undefined);
  let tick = 0;
  let lastPeerLog = 0;
  // 417: per-seat DOOR timer (the 416's one shared timer suppressed seat 2).
  const lastDoorLog = traces.map(() => 0);
  // 426: latch the crossing's far place (the start side's opposite) at the bot's
  // start/near side. The per-tick `farPlace` flips with the current side
  // (`outsideNow`), so `hereNow === farPlace` was impossible and the 412
  // `CROSS cross`/`doneClaim` never fired; the latched far is the place the bot
  // crosses to, so the cross/doneClaim/clear can record.
  const doorLatched = traces.map(() => ({ requested: false, granted: false, released: false, pressed: false, farPlace: "" }));

  const endAt = Date.now() + TIMEOUT_S * 1000;
  while (Date.now() < endAt && !aborted) {
    const loopStart = Date.now();
    tick += 1;
    for (let i = 0; i < sessions.length; i += 1) {
      const session = sessions[i]!;
      const world = session.world;
      const tr = traces[i]!;
      const me = world.self();
      if (!me) {
        aborted = true;
        abortReason = `seat ${i + 1} self vanished`;
        break;
      }
      const others = world.others();
      // 436: the live host blocker (the 435 snapshot `blockedBy`) and the 432's
      // connect-time welcome blocker, logged separately from the gym's own
      // wall/peer test. The 428 owned-player probe is not in the tree (discarded);
      // the 427 `gateTicket` guard stays.
      const blockerTextOf = (b: typeof session.blockedBy): string =>
        b
          ? `${b.kind}/${b.component}${b.source ? `:${b.source}` : ""}${b.id !== undefined ? `#${b.id}` : ""} axis=${b.axis} push=${b.push.toFixed(2)} moved=${b.moved ? 1 : 0} at=${b.x.toFixed(2)},${b.z.toFixed(2)}`
          : "-";
      const blockerText = blockerTextOf(session.blockedBy);
      const welcomeText = blockerTextOf(session.welcomeBlockedBy);
      velUpdate(tracker, tick, me.id, me.x, me.z);
      for (const other of others) velUpdate(tracker, tick, other.id, other.x, other.z);
      const selfVel = velOf(tracker, me.id);
      const speedMps = Math.hypot(selfVel.x, selfVel.z);

      // --- 405 portal token/rank gate (read-only use of the 327/405 queue) ---
      let tokenWait = false;
      let doorOpenNow = true;
      let alignGoal: { x: number; z: number } | undefined;
      let slotGoal: { x: number; z: number } | undefined;
      // 425: the open-door cross subgoal (the 405 aperture/far side). The 416
      // look-ahead's route subgoal is the near/door stand; once the leaf is open
      // and the token is held, that near point sits BEHIND the rank-0 at the
      // align (-25.18,27.16 behind -23.82,27.06 in the 422), so the 416 route
      // turns it back into the A-hall instead of across. When the leaf is open
      // and the token is held on the near side, the far side overrides the route;
      // the reverse/hall (no door/token/leaf) keep the 416 look-ahead/order.
      let crossGoal: { x: number; z: number } | undefined;
      const door = doorOfSeat.get(i + 1);
      if (door) {
        const st = world.door(door.id);
        doorOpenNow = st?.open === true;
        // The crossing direction follows the bot's current side: the door scenario
        // alternates exit (hall -> outside) and re-entry (outside -> hall) when the
        // host's persistent pawns are re-used across invocations.
        const hereNow = world.placeOf(me)?.id;
        const outsideNow = hereNow === door.placeB;
        const near = outsideNow ? door.atB : door.atA;
        const far = outsideNow ? door.atA : door.atB;
        const farPlace = outsideNow ? door.placeA : door.placeB;
        const dNear = Math.hypot(me.x - near.x, me.z - near.z);
        const dFar = Math.hypot(me.x - far.x, me.z - far.z);
        const dHinge = Math.hypot(me.x - door.hinge.x, me.z - door.hinge.z);
        // 417: the production 405 align (navigate.ts `signed`/`at`/the stand-free
        // loop at -0.5..-1.5 m from the near leaf; the 415/416's near+1.2 was a
        // gym approximation) and the production `slotAt` (the back 1.2+2.0*index,
        // the keep-right 0.5 of the approach direction).
        const nlen = Math.hypot(far.x - near.x, far.z - near.z) || 1;
        const u = { x: (far.x - near.x) / nlen, z: (far.z - near.z) / nlen };
        const signed = (x: number, z: number): number => (x - door.hinge.x) * u.x + (z - door.hinge.z) * u.z;
        const sA = signed(near.x, near.z);
        const at = (s: number) => ({ x: near.x + u.x * (s - sA), y: me.y, z: near.z + u.z * (s - sA) });
        const standFree = (p: { x: number; y: number; z: number }): boolean => {
          if (world.placeOf(p)?.id !== hereNow) return false;
          for (const box of world.aabbs) {
            if (capsuleOverlapsAabb(p.x, p.y, p.z, world.pawnRadius + NAV_CLEARANCE, world.pawnHeight, box)) return false;
          }
          for (const state of world.doors()) {
            if (state.open) continue;
            const body = world.doorBody(state.id);
            if (body && capsuleOverlapsAabb(p.x, p.y, p.z, world.pawnRadius + NAV_CLEARANCE, world.pawnHeight, doorLeafBox(body))) return false;
          }
          return true;
        };
        const align = (() => {
          for (let s = -0.5; s >= -1.5; s -= 0.1) {
            const p = at(s);
            if (standFree(p)) return p;
          }
          return at(-1.45);
        })();
        const alignDist = Math.hypot(me.x - align.x, me.z - align.z);
        const right = { x: u.z, z: -u.x };
        const slotAt = (index: number): { x: number; z: number } => {
          const back = 1.2 + 2.0 * index;
          return { x: align.x - u.x * back + right.x * 0.5, z: align.z - u.z * back + right.z * 0.5 };
        };
        const ds = doorState.get(i + 1)!;
        const latch = doorLatched[i]!;
        // 426: the crossing's far place, fixed at the bot's start/near side.
        if (latch.farPlace === "") latch.farPlace = farPlace;
        const teamIds = teams[door.team];
        const rank = Math.max(0, teamIds.indexOf(me.id));
        const prevKey = rank > 0 ? doneClaimKey(door.team, door.id, rank - 1) : undefined;
        const gateReady = rank === 0 || (prevKey !== undefined && world.claims().get(prevKey) !== undefined);
        // 419: align the gym to the production 405 gate/queue contract (the 418
        // audit): no rank-1 early request; the rank 1 waits at its rank gate slot
        // (slotAt(rank), the keep-right line behind the rank-0's slotAt(0)); it
        // requests only after the rank-0 done, re-reads the live queue index, and
        // uses the post-gate live head (`slotAt(live.index)`), not a fixed
        // slotAt(1). The align subgoal is only the rank 0 / token / queue head.
        const head = rank === 0 || gateReady;
        const preGateSlot = slotAt(rank);
        const preGateSlotDist = Math.hypot(me.x - preGateSlot.x, me.z - preGateSlot.z);
        // 427: do not re-request once this bot has released/claimed its done. The
        // 419 gateTicket ran unconditionally while gateReady: after the rank-0's
        // `release` (clear, 8.19 s) the next tick re-added its ticket (index 0),
        // so the rank-1's request at 8.26 s got index=1 granted=0 and waited. The
        // PortalQueue.release itself removes the ticket; the re-request re-added it.
        const gateTicket = gateReady && !latch.released && !tr.doneClaimed
          ? portalQueue.request(door.id, me.id, -rank)
          : undefined;
        const liveIndex = gateTicket?.index ?? rank;
        const gateSlot = gateReady ? slotAt(liveIndex) : preGateSlot;
        const gateSlotDist = gateReady ? Math.hypot(me.x - gateSlot.x, me.z - gateSlot.z) : preGateSlotDist;
        if (!outsideNow && tr.tokenHeld && doorOpenNow) crossGoal = { x: far.x, z: far.z };
        if (!outsideNow && (rank === 0 || tr.tokenHeld) && alignDist > 0.45) alignGoal = align;
        if (!outsideNow && rank > 0 && !tr.tokenHeld && gateSlotDist > 0.5) slotGoal = gateSlot;
        if (ds.alignS === null && !outsideNow && (rank === 0 || tr.tokenHeld) && alignDist <= 0.9) {
          ds.alignS = t();
          record(`CROSS seat=${i + 1} door=${door.id} phase=align rank=${rank} dAlign=${alignDist.toFixed(2)} src=gym419`);
        }
        if (ds.slotS === null && !outsideNow && rank > 0 && !tr.tokenHeld && gateSlotDist <= 0.5) {
          ds.slotS = t();
          record(`CROSS seat=${i + 1} door=${door.id} phase=slot rank=${rank} index=${liveIndex} slot=${gateSlot.x.toFixed(2)},${gateSlot.z.toFixed(2)} src=gym419`);
        }
        const inRequest = dNear <= 3.0 || gateSlotDist <= 0.6;
        // 419: the door telemetry — both seats, the rank-1 gate/queue timing, the
        // live queue index, the rank-1 pre-gate rank slot / post-gate live head.
        if (t() - lastDoorLog[i]! >= 1) {
          lastDoorLog[i] = t();
          record(
            `DOOR t=${t().toFixed(2)}s seat=${i + 1} door=${door.id} dNear=${dNear.toFixed(2)} align=${alignDist.toFixed(2)} rank=${rank} inRequest=${inRequest ? 1 : 0} gate=${gateReady ? "ready" : "wait"} head=${head ? 1 : 0} token=${tr.tokenHeld ? 1 : 0} leaf=${doorOpenNow ? "open" : "shut"} outside=${outsideNow ? 1 : 0} slot=${gateSlot.x.toFixed(2)},${gateSlot.z.toFixed(2)} slotDist=${gateSlotDist.toFixed(2)} live=${liveIndex} alignGoal=${alignGoal !== undefined ? 1 : 0} slotGoal=${slotGoal !== undefined ? 1 : 0}`,
          );
        }
        if (inRequest && !latch.released) {
          if (ds.requestS === null) {
            record(`GATE seat=${i + 1} door=${door.id} team=${door.team} rank=${rank} prev=${prevKey ?? "-"} key=${prevKey ?? "-"} gate=${gateReady ? "ready" : "wait"} head=${head ? 1 : 0} slot=${gateSlot.x.toFixed(2)},${gateSlot.z.toFixed(2)} slotDist=${gateSlotDist.toFixed(2)} live=${liveIndex} dNear=${dNear.toFixed(2)}`);
          }
          if (!gateReady) {
            // The rank 1 waits at its rank gate slot (the 419 production gate-
            // phase slot walk), not at the door/aperture; the slotGoal moves it.
            tokenWait = gateSlotDist <= 0.5;
          } else {
            const ticket = portalQueue.request(door.id, me.id, -rank);
            if (ds.requestS === null) {
              ds.requestS = t();
              latch.requested = true;
              record(`CROSS seat=${i + 1} door=${door.id} phase=request rank=${rank} priority=${-rank} index=${ticket.index} slot=${slotAt(ticket.index).x.toFixed(2)},${slotAt(ticket.index).z.toFixed(2)} head=${head ? 1 : 0} granted=${ticket.granted ? 1 : 0} src=gym419`);
            }
            if (ticket.granted) {
              if (ds.grantS === null) {
                ds.grantS = t();
                latch.granted = true;
                record(`CROSS seat=${i + 1} door=${door.id} phase=granted rank=${rank} wait=${((ds.grantS - (ds.requestS ?? ds.grantS)) || 0).toFixed(2)}s src=gym419`);
              }
              tr.tokenHeld = true;
              if (!doorOpenNow) {
                if (alignDist <= 0.45) {
                  // Stop on the aperture align point and press until the host opens
                  // the leaf; the use volume is the opening, not "within 2 m of the
                  // hinge" (the wall beside the leaf is not the door).
                  tokenWait = true;
                  if (Date.now() - ds.pressAt > 500) {
                    ds.pressAt = Date.now();
                    session.input.use();
                    record(`CROSS seat=${i + 1} door=${door.id} phase=press rank=${rank} dHinge=${dHinge.toFixed(2)} align=${alignDist.toFixed(2)} src=gym419`);
                  }
                }
              } else {
                tokenWait = false;
                if (ds.openS === null) {
                  ds.openS = t();
                  record(`CROSS seat=${i + 1} door=${door.id} phase=open rank=${rank} src=gym419`);
                }
              }
            } else {
              tokenWait = gateSlotDist <= 0.5;
            }
          }
        }
        // Cross at the crossing's far side (the latched far); done claim at the
        // place change (the 405 rule), then clear.
        if (ds.crossS === null && hereNow === latch.farPlace) {
          ds.crossS = t();
          tr.doorCrossS = ds.crossS;
          record(`CROSS seat=${i + 1} door=${door.id} phase=cross rank=${rank} at=${me.x.toFixed(2)},${me.z.toFixed(2)} place=${latch.farPlace} src=gym412`);
        }
        if (!tr.doneClaimed && hereNow === latch.farPlace) {
          const key = doneClaimKey(door.team, door.id, rank);
          session.claims.acquire(key, 60_000);
          tr.doneClaimed = true;
          ds.doneS = t();
          record(`CROSS seat=${i + 1} door=${door.id} phase=doneClaim rank=${rank} key=${key} place=${latch.farPlace} at=${me.x.toFixed(2)},${me.z.toFixed(2)} src=gym412`);
        }
        if (!latch.released && ((hereNow === latch.farPlace && dFar > 2.5) || tr.reached)) {
          portalQueue.release(door.id, me.id);
          latch.released = true;
          tr.tokenHeld = false;
          record(`CROSS seat=${i + 1} door=${door.id} phase=clear rank=${rank} dFar=${dFar.toFixed(2)} src=gym412`);
        }
        tr.doorRequestS = ds.requestS;
        tr.doorGrantS = ds.grantS;
        tr.doorOpenS = ds.openS;
        tr.doorDoneS = ds.doneS;
      }

      // --- settle / arrival (the 392 four-tick settled arrival, ARRIVE_XZ 0.2) ---
      const dist = Math.hypot(tr.goal.x - me.x, tr.goal.z - me.z);
      if (!tr.reached && dist <= 0.2 && speedMps <= 0.05) tr.settleTicks += 1;
      else if (!tr.reached) tr.settleTicks = 0;
      if (!tr.reached && tr.settleTicks >= 4) {
        tr.reached = true;
        tr.goalS = t();
        record(`GYM seat=${tr.seat} reached goal at=${me.x.toFixed(2)},${me.z.toFixed(2)} in=${tr.goalS.toFixed(2)}s dist=${dist.toFixed(2)}m`);
      }
      if (tr.reached) {
        session.input.sendInput({ moveX: 0, moveZ: 0, yaw: me.yaw });
        // Hold the zero input for the settle window; the run keeps sampling.
        continue;
      }

      // --- 415: the existing place/portal global route supplies the local subgoal ---
      // (planPath = planRoute + planLegs + the grid legs; the 412 gym drove the
      // final goal directly and was blocked by the north-hall wall). Re-plan at
      // the door/place change or every second.
      const routeKey = `${tr.goal.x},${tr.goal.z}|${door ? `${door.id}:${world.door(door.id)?.open ? 1 : 0}` : "-"}|${world.placeOf(me)?.id ?? "-"}`;
      let route = routes[i];
      const routeChanged = !route || route.key !== routeKey;
      if (routeChanged || Date.now() - route.plannedAt > 1000) {
        route = planRouteFor(world, me, tr.goal, routeKey, routeCaches[i]!, LOOKAHEAD);
        routes[i] = route;
        if (routeChanged) {
          bestProgress[i] = route.remainingM;
          progressAt[i] = t();
        }
        record(
          `ROUTE t=${t().toFixed(2)}s seat=${tr.seat} direct=${tr.goal.x.toFixed(2)},${tr.goal.z.toFixed(2)} ok=${route.ok ? 1 : 0} reason=${route.reason} subgoal=${route.subgoal.x.toFixed(2)},${route.subgoal.z.toFixed(2)} final=${route.final.x.toFixed(2)},${route.final.z.toFixed(2)} points=${route.points.length} remaining=${route.remainingM.toFixed(2)} place=${world.placeOf(me)?.id ?? "-"}${door ? ` doorOpen=${world.door(door.id)?.open ? 1 : 0}` : ""}`,
        );
      }
      // 416: the arrival target is the plan's last (clear) point, not a blocked
      // scenario goal (the south seat 1's -37,39 is 0.11 m from the wall/prop;
      // the plan's last point is the clear -36.78,38.91).
      if (route.ok) {
        const final = route.final;
        if (Math.hypot(final.x - tr.goal.x, final.z - tr.goal.z) > 0.05) {
          tr.goal = { x: final.x, z: final.z };
        }
      }
      // --- sensor + gap planner ---
      // The 405 aperture subgoal (when the token is held, the bot is on the near
      // side and not yet at the aperture) overrides the route; otherwise the
      // route's next subgoal (or the final goal when the route failed).
      // 419: `seat2-first` holds the seat 1 at the route subgoal until the seat 2
      // has reached (the 416's seat 1 4.14 s clear arrival blocked the seat 2; the
      // 415's seat 2 passed first). The seat 1 then takes the clear arrival target
      // (route.final); the seat 2 keeps the 416 look-ahead subgoal. `off` = the
      // 416 baseline.
      const peerReached = traces.some((other) => other.seat !== tr.seat && other.reached);
      const holdSeat1 = ORDER === "seat2-first" && tr.seat === 1 && !peerReached && !tr.reached;
      const seat1Rear = ORDER === "seat2-first" && tr.seat === 1;
      const routeGoal = crossGoal ?? (route?.ok ? (holdSeat1 ? route.subgoal : seat1Rear ? route.final : route.subgoal) : tr.goal);
      const planGoal = alignGoal ?? slotGoal ?? routeGoal;
      const scan: DagScan = sensors[i]!.scan(me, planGoal, {
        speedMps,
        plannedHeading: lastCmd[i]?.targetHeading,
        contact: false,
      });
      // Cache validation against a fresh full fan, sampled every 5 ticks.
      if (tick % 5 === 0) {
        const refStart = performance.now();
        const ref = refs[i]!.scan(me, planGoal, { speedMps });
        const refMs = performance.now() - refStart;
        let falseFree = 0;
        let falseBlocked = 0;
        for (let b = 0; b < scan.fanRays; b += 1) {
          const primaryFree = scan.hits[b]!.distance > scan.gapThresholdM;
          const refFree = ref.hits[b]!.distance > ref.gapThresholdM;
          if (primaryFree && !refFree) falseFree += 1;
          if (!primaryFree && refFree) falseBlocked += 1;
        }
        tr.falseFreeBins += falseFree;
        tr.falseBlockedBins += falseBlocked;
        tr.validateTicks += 1;
        tr.refAvgMs = (tr.refAvgMs * (tr.validateTicks - 1) + refMs) / tr.validateTicks;
      }
      const peers: GapPeer[] = others.map((other) => {
        const v = velOf(tracker, other.id);
        return { x: other.x, z: other.z, id: other.id, vx: v.x, vz: v.z };
      });
      const cmd = planners[i]!.plan(scan, me, planGoal, peers, {
        tokenWait,
        speedMps,
        selfVx: selfVel.x,
        selfVz: selfVel.z,
        // 416: the route's start-blocked forces the shared planWedge even when
        // the local gap set still has a `go` (the 415's seat 1 fell through).
        escapeNow: route?.ok === false && route.reason === "start-blocked",
      });
      lastCmd[i] = cmd;

      // --- metrics ---
      tr.scans += 1;
      tr.scanRays += scan.rays;
      tr.scanAvgMs = (tr.scanAvgMs * (tr.scans - 1) + scan.costMs) / tr.scans;
      tr.scanMaxMs = Math.max(tr.scanMaxMs, scan.costMs);
      tr.rayBudget = scan.rayBudget;
      tr.cacheSize = Math.max(tr.cacheSize, scan.cache.size);
      tr.cacheHits += scan.cache.hits;
      tr.cacheMisses += scan.cache.misses;
      tr.cacheInvalidated += scan.cache.invalidated;
      tr.lastNode = scan.nodeId;
      if (scan.saccade) tr.saccades += 1;
      if (scan.glance !== "none") tr.glances += 1;
      if (scan.free.length > 0) {
        const w = Math.min(...scan.free.map((g) => g.widthM));
        tr.minGapM = tr.minGapM === null ? w : Math.min(tr.minGapM, w);
      }
      if (cmd.status === "no-gap") tr.noGapTicks += 1;
      if (cmd.status === "blocked") tr.blockedTicks += 1;
      if (cmd.status === "token-wait") tr.tokenWaitTicks += 1;
      tr.lastGapStatus = cmd.status;

      // --- contact metrics (the host's collision authority is the final word) ---
      let wallContact = false;
      for (const box of world.aabbs) {
        if (capsuleOverlapsAabb(me.x, me.y, me.z, world.pawnRadius, world.pawnHeight, box)) {
          wallContact = true;
          break;
        }
      }
      if (!wallContact) {
        for (const st of world.doors()) {
          if (st.open) continue;
          const body = world.doorBody(st.id);
          if (!body) continue;
          if (capsuleOverlapsAabb(me.x, me.y, me.z, world.pawnRadius, world.pawnHeight, doorLeafBox(body))) {
            wallContact = true;
            break;
          }
        }
      }
      if (wallContact) {
        tr.wallContactTicks += 1;
        if (!prevWallContact[i]) {
          tr.wallCollisions += 1;
          record(`COLLIDE seat=${tr.seat} kind=wall at=${me.x.toFixed(2)},${me.z.toFixed(2)} t=${t().toFixed(2)} blockedBy=${blockerText} welcomeBlockedBy=${welcomeText}`);
        }
      }
      prevWallContact[i] = wallContact;
      let peerContact = false;
      let nearestPeer = Infinity;
      for (const other of others) {
        const d = Math.hypot(other.x - me.x, other.z - me.z);
        if (d < nearestPeer) nearestPeer = d;
        if (d < world.pawnRadius * 2) peerContact = true;
      }
      if (peerContact) {
        tr.peerContactTicks += 1;
        if (!prevPeerContact[i]) {
          tr.peerCollisions += 1;
          record(`COLLIDE seat=${tr.seat} kind=peer at=${me.x.toFixed(2)},${me.z.toFixed(2)} nearest=${nearestPeer.toFixed(2)} t=${t().toFixed(2)} blockedBy=${blockerText} welcomeBlockedBy=${welcomeText}`);
        }
      }
      prevPeerContact[i] = peerContact;

      // --- progress, stuck and local minima ---
      const travelled = Math.hypot(me.x - lastPos[i]!.x, me.z - lastPos[i]!.z);
      tr.travelM += travelled;
      lastPos[i] = { x: me.x, z: me.z };
      // 415: the stuck/local-minima progress is the route remaining (the route
      // detour around the wall is progress, not a stall); the final dist is the
      // arrival/goal.
      const progress = routes[i]?.ok ? routes[i]!.remainingM : dist;
      if (progress < bestProgress[i]! - 0.05) {
        bestProgress[i] = progress;
        progressAt[i] = t();
        stuckActive[i] = false;
        minimaActive[i] = false;
      } else {
        const stalled = t() - progressAt[i]!;
        if (stalled > 5 && !stuckActive[i] && cmd.status !== "token-wait" && cmd.status !== "arrived") {
          tr.stuckS = Math.max(tr.stuckS, stalled);
          tr.stuckEpisodes += 1;
          stuckActive[i] = true;
        }
        if (stalled > 4 && !minimaActive[i] && cmd.status === "go" && travelled > 0.01) {
          tr.localMinima += 1;
          minimaActive[i] = true;
        }
      }

      // --- command ---
      session.input.sendInput({ moveX: cmd.moveX, moveZ: cmd.moveZ, yaw: cmd.yaw });

      if (tick % 4 === 0) {
        record(
          `SENSOR t=${t().toFixed(2)}s seat=${tr.seat} mode=${scan.mode} rays=${scan.rays} budget=${scan.rayBudget} static=${scan.staticHits} door=${scan.doorHits} lift=${scan.liftHits} prop=${scan.propHits} pawn=${scan.pawnHits} dyn=${scan.dynamicHits} free=${scan.free.length} cacheSize=${scan.cache.size} cacheHit=${scan.cache.hits} cacheMiss=${scan.cache.misses} cacheInv=${scan.cache.invalidated} horizon=${scan.horizonM.toFixed(1)} near=${scan.nearRefresh} far=${scan.farExtension} farStrip=${scan.farStrip ? 1 : 0} saccade=${scan.saccade ? 1 : 0} saccadeRays=${scan.saccadeRays} saccadeReason=${scan.saccadeReason} glance=${scan.glance} scanMs=${scan.costMs.toFixed(2)} node=${scan.nodeId ?? "-"}`,
        );
        record(
          `GAP t=${t().toFixed(2)}s seat=${tr.seat} status=${cmd.status} target=${cmd.targetHeading?.toFixed(2) ?? "-"} gapCentre=${cmd.gap?.centre.toFixed(2) ?? "-"} width=${cmd.gap?.widthM.toFixed(2) ?? "-"} commit=${cmd.reason.match(/commit=(\d+)/)?.[1] ?? "-"} speed=${cmd.speedScale.toFixed(2)} terminal=${cmd.terminalScale?.toFixed(2) ?? "-"} brake=${cmd.brakeDistanceM?.toFixed(2) ?? "-"} orca=${cmd.orca ? `${cmd.orca.constraints}/${cmd.orca.contacts}/${cmd.orca.adjusted ? 1 : 0}` : "-"} reason=${cmd.reason}`,
        );
        record(
          `POSE t=${t().toFixed(2)}s seat=${tr.seat} self=${me.id} at=${me.x.toFixed(2)},${me.z.toFixed(2)} yaw=${(me.yaw * 180 / Math.PI).toFixed(0)} v=${speedMps.toFixed(2)} input=${cmd.moveX.toFixed(2)},${cmd.moveZ.toFixed(2)} goal=${tr.goal.x.toFixed(2)},${tr.goal.z.toFixed(2)} dist=${dist.toFixed(2)} place=${world.placeOf(me)?.id ?? "-"} token=${tokenWait ? 1 : 0}`,
        );
        if (tick - lastPeerLog >= 20) {
          lastPeerLog = tick;
          record(
            `HOST t=${t().toFixed(2)}s seat=${tr.seat} self=${me.id} processed=${session.net.processedInput()} snap=${session.net.snapshots()} stale=${session.net.stale()} frames=${session.net.frames()} inSeq=${inputStats[i]!.seq} inFrames=${inputStats[i]!.frames} inRate=${(inputStats[i]!.frames / Math.max(0.001, t())).toFixed(1)} lag=${inputStats[i]!.seq - session.net.processedInput()} use=${inputStats[i]!.use} fire=${inputStats[i]!.fire} peerNear=${nearestPeer.toFixed(2)} wall=${wallContact ? 1 : 0} peer=${peerContact ? 1 : 0} blockedBy=${blockerText} welcomeBlockedBy=${welcomeText}`,
          );
        }
      }
      if (cmd.status === "no-gap" && tr.noGapTicks % 10 === 1) {
        record(`GAP seat=${tr.seat} no-gap at=${me.x.toFixed(2)},${me.z.toFixed(2)} free=${scan.free.map((g) => g.widthM.toFixed(2)).join(",") || "-"} reason=${cmd.reason}`);
      }
    }
    const elapsed = Date.now() - loopStart;
    if (elapsed < 50) await sleep(50 - elapsed);
  }

  for (let i = 0; i < sessions.length; i += 1) {
    const tr = traces[i]!;
    const me = sessions[i]!.world.self();
    if (me) {
      tr.finalDistM = Math.hypot(tr.goal.x - me.x, tr.goal.z - me.z);
      sessions[i]!.input.sendInput({ moveX: 0, moveZ: 0, yaw: me.yaw });
    }
    const door = doorOfSeat.get(i + 1);
    if (door) {
      // Release the token and the done claim so the next invocation's 405 rank
      // gate starts clean (the host's claims persist across bot sessions).
      portalQueue.release(door.id, tr.id ?? -1);
      tr.tokenHeld = false;
      const rank = Math.max(0, teams[door.team].indexOf(tr.id ?? -1));
      try {
        sessions[i]!.claims.release(doneClaimKey(door.team, door.id, rank));
      } catch {
        // the claim TTL is the safety net
      }
    }
    record(
      `GYM seat=${tr.seat} self=${tr.id ?? "?"} team=${tr.team} reached=${tr.reached ? 1 : 0} goalS=${tr.goalS === null ? "-" : tr.goalS.toFixed(2)} finalDist=${tr.finalDistM.toFixed(2)} travel=${tr.travelM.toFixed(1)} wallTicks=${tr.wallContactTicks} wallEpisodes=${tr.wallCollisions} peerTicks=${tr.peerContactTicks} peerEpisodes=${tr.peerCollisions} stuckS=${tr.stuckS.toFixed(1)} stuckEpisodes=${tr.stuckEpisodes} minima=${tr.localMinima} noGap=${tr.noGapTicks} blocked=${tr.blockedTicks} tokenWait=${tr.tokenWaitTicks} scans=${tr.scans} rays=${tr.scanRays} raysPerTick=${tr.scans > 0 ? (tr.scanRays / tr.scans).toFixed(2) : "-"} scanAvg=${tr.scanAvgMs.toFixed(2)}ms scanMax=${tr.scanMaxMs.toFixed(2)}ms cacheMax=${tr.cacheSize} cacheHit=${tr.cacheHits} cacheMiss=${tr.cacheMisses} falseFree=${tr.falseFreeBins} falseBlocked=${tr.falseBlockedBins} saccades=${tr.saccades} glances=${tr.glances} minGap=${tr.minGapM === null ? "-" : tr.minGapM.toFixed(2)} node=${tr.lastNode ?? "-"}`,
    );
  }
  // Let the host process the claim releases before the sessions close, so the
  // next invocation's 405 gate does not see a stale done claim.
  if (SCENARIO === "door") await sleep(200);
} catch (err) {
  aborted = true;
  abortReason = err instanceof Error ? err.message : String(err);
  record(`GYM error ${abortReason}`);
} finally {
  for (const s of sessions) {
    try {
      s.close();
    } catch {
      // the host owns the seat; the process may still close the socket
    }
  }
}

const totals = {
  reached: traces.filter((tr) => tr.reached).length,
  wallEpisodes: traces.reduce((a, b) => a + b.wallCollisions, 0),
  peerEpisodes: traces.reduce((a, b) => a + b.peerCollisions, 0),
  wallTicks: traces.reduce((a, b) => a + b.wallContactTicks, 0),
  peerTicks: traces.reduce((a, b) => a + b.peerContactTicks, 0),
  travelM: traces.reduce((a, b) => a + b.travelM, 0),
  stuckEpisodes: traces.reduce((a, b) => a + b.stuckEpisodes, 0),
  localMinima: traces.reduce((a, b) => a + b.localMinima, 0),
  noGapTicks: traces.reduce((a, b) => a + b.noGapTicks, 0),
  blockedTicks: traces.reduce((a, b) => a + b.blockedTicks, 0),
  tokenWaitTicks: traces.reduce((a, b) => a + b.tokenWaitTicks, 0),
  scans: traces.reduce((a, b) => a + b.scans, 0),
  rays: traces.reduce((a, b) => a + b.scanRays, 0),
  falseFreeBins: traces.reduce((a, b) => a + b.falseFreeBins, 0),
  falseBlockedBins: traces.reduce((a, b) => a + b.falseBlockedBins, 0),
  cacheHits: traces.reduce((a, b) => a + b.cacheHits, 0),
  cacheMisses: traces.reduce((a, b) => a + b.cacheMisses, 0),
  cacheInvalidated: traces.reduce((a, b) => a + b.cacheInvalidated, 0),
  saccades: traces.reduce((a, b) => a + b.saccades, 0),
  glances: traces.reduce((a, b) => a + b.glances, 0),
};
const collisions = totals.wallEpisodes + totals.peerEpisodes;
const collisionsPer100m = totals.travelM > 0 ? collisions / (totals.travelM / 100) : collisions > 0 ? Infinity : 0;
const raysPerTick = totals.scans > 0 ? totals.rays / totals.scans : 0;
const doorCrosses = traces.map((tr) => tr.doorCrossS).filter((s): s is number => s !== null);
const doorCrossed = doorCrosses.length;
const firstCross = doorCrosses.length > 0 ? Math.min(...doorCrosses) : null;
const lastCross = doorCrosses.length > 0 ? Math.max(...doorCrosses) : null;
const doorWindowS = firstCross !== null && lastCross !== null && lastCross > firstCross ? lastCross - firstCross : null;
const doorThroughput = doorWindowS !== null && doorWindowS > 0 ? doorCrossed / doorWindowS : null;
const summary = {
  label: LABEL,
  scenario: SCENARIO,
  mode: SENSOR,
  cache: CACHE,
  bots: BOTS,
  timeoutS: TIMEOUT_S,
  seed: SEED,
  tree: process.env.BOT_CLIENT_TREE ?? "src",
  dag: dagIdentity,
  aborted,
  abortReason,
  elapsedS: t(),
  reached: totals.reached,
  wallEpisodes: totals.wallEpisodes,
  peerEpisodes: totals.peerEpisodes,
  collisions,
  collisionsPer100m: Number.isFinite(collisionsPer100m) ? collisionsPer100m : null,
  wallTicks: totals.wallTicks,
  peerTicks: totals.peerTicks,
  travelM: Number(totals.travelM.toFixed(2)),
  stuckEpisodes: totals.stuckEpisodes,
  localMinima: totals.localMinima,
  planFailures: totals.noGapTicks + totals.blockedTicks,
  noGapTicks: totals.noGapTicks,
  blockedTicks: totals.blockedTicks,
  tokenWaitTicks: totals.tokenWaitTicks,
  scans: totals.scans,
  rays: totals.rays,
  raysPerTick: Number(raysPerTick.toFixed(2)),
  scanAvgMs: totals.scans > 0 ? Number((traces.reduce((a, b) => a + b.scanAvgMs, 0) / traces.length).toFixed(2)) : 0,
  scanMaxMs: traces.reduce((m, tr) => Math.max(m, tr.scanMaxMs), 0),
  falseFreeBins: totals.falseFreeBins,
  falseBlockedBins: totals.falseBlockedBins,
  cacheHits: totals.cacheHits,
  cacheMisses: totals.cacheMisses,
  cacheHitRate: totals.cacheHits + totals.cacheMisses > 0 ? Number((totals.cacheHits / (totals.cacheHits + totals.cacheMisses)).toFixed(3)) : 0,
  cacheInvalidated: totals.cacheInvalidated,
  saccades: totals.saccades,
  glances: totals.glances,
  doorCrossed,
  doorThroughput: doorThroughput === null ? null : Number(doorThroughput.toFixed(3)),
  gate: {
    collisions: collisions === 0,
    stuck: totals.stuckEpisodes === 0,
    localMinima: totals.localMinima === 0,
    doorThroughput: doorThroughput === null ? null : doorThroughput >= 0.5,
    rayBudget: SENSOR === "full" ? null : raysPerTick <= 12,
  },
  traces,
};
record(
  `GYM summary scenario=${SCENARIO} mode=${SENSOR} cache=${CACHE} bots=${BOTS} dag=${dagIdentity.hash} tris=${dagIdentity.tris} reached=${totals.reached}/${traces.length} wallEpisodes=${totals.wallEpisodes} peerEpisodes=${totals.peerEpisodes} collisions/100m=${summary.collisionsPer100m ?? "inf"} stuckEpisodes=${totals.stuckEpisodes} minima=${totals.localMinima} planFailures=${summary.planFailures} rays/tick=${summary.raysPerTick} scanAvg=${summary.scanAvgMs}ms falseFree=${totals.falseFreeBins} cacheHit=${summary.cacheHitRate} doorCrossed=${doorCrossed} doorThroughput=${summary.doorThroughput ?? "-"} aborted=${aborted ? 1 : 0}`,
);
record(`GYM log=${LOG} json=${JSON_OUT}${OUT ? ` out=${OUT}` : ""}`);
writeFileSync(LOG, lines.join("\n") + "\n");
writeFileSync(JSON_OUT, JSON.stringify(summary, null, 2) + "\n");
if (OUT.length > 0) writeFileSync(OUT, JSON.stringify(summary, null, 2) + "\n");
process.exit(aborted ? 2 : 0);
