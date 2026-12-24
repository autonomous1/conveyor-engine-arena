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
import { createGapPlanner, type GapCommand, type GapPeer } from "../proto/nav/gap.ts";
import { portalQueue } from "../proto/portal-queue.ts";
import { doneClaimKey } from "../proto/nav/move.ts";
import { capsuleOverlapsAabb } from "../../../src/shared/pickups.ts";
import { doorLeafBox } from "../../../src/shared/doors.ts";

const args = new Map<string, string>();
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 1) if (argv[i]!.startsWith("--")) args.set(argv[i]!.slice(2), argv[i + 1] ?? "");

const ATTACH = args.get("attach") ?? "ws://127.0.0.1:4173";
const BOTS = Math.max(1, Math.min(8, Number(args.get("bots") ?? 2)));
const SCENARIO = (args.get("scenario") ?? "hall") as ScenarioName;
const SENSOR = (args.get("sensor") ?? "full") as DagSensorMode;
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

const sessions: BotSession[] = [];
const traces: BotTrace[] = [];
let aborted = false;
let abortReason = "";
const teams: Record<"a" | "b", number[]> = { a: [], b: [] };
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
const doorState = new Map<number, { requestS: number | null; grantS: number | null; openS: number | null; crossS: number | null; doneS: number | null; pressAt: number }>();

record(
  `GYM start label=${LABEL} scenario=${SCENARIO} mode=${SENSOR} cache=${CACHE} bots=${BOTS} timeout=${TIMEOUT_S}s seed=${SEED} attach=${ATTACH}`,
);

try {
  for (let i = 1; i <= BOTS; i += 1) {
    const session = await connectBot({
      url: ATTACH,
      token,
      name: `${LABEL}-${i}-${STAMP.slice(11, 19)}`,
      role: "qa",
      openSocket: openNodeSocket,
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
      doorState.set(i, { requestS: null, grantS: null, openS: null, crossS: null, doneS: null, pressAt: 0 });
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

  const dag = sessions[0]!.world.spatialDag();
  const hash = sessions[0]!.world.spatialDagHash() ?? "?";
  const tris = dag ? dag.chunks.reduce((n, c) => n + (c.geometry.getIndex()?.count ?? 0) / 3, 0) : 0;
  record(
    `GYM dag hash=${hash} tris=${tris} nodes=${dag?.nodes.length ?? 0} aabbs=${sessions[0]!.world.aabbs.length} pawnRadius=${sessions[0]!.world.pawnRadius} pawnHeight=${sessions[0]!.world.pawnHeight}`,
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
  const planners = sessions.map(() =>
    createGapPlanner({
      radius,
      minGapM: radius * 2 + 0.05,
      narrowM: radius * 2 + 0.4,
      arriveM: 0.2,
      brakeMarginM: 0.1,
      peerM: 3,
      timeHorizonS: 2,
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
  const doorLatched = traces.map(() => ({ requested: false, granted: false, released: false, pressed: false }));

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
      velUpdate(tracker, tick, me.id, me.x, me.z);
      for (const other of others) velUpdate(tracker, tick, other.id, other.x, other.z);
      const selfVel = velOf(tracker, me.id);
      const speedMps = Math.hypot(selfVel.x, selfVel.z);

      // --- 405 portal token/rank gate (read-only use of the 327/405 queue) ---
      let tokenWait = false;
      let doorOpenNow = true;
      let alignGoal: { x: number; z: number } | undefined;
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
        // The 405 align target: 1.2 m from the near portal point toward the leaf,
        // i.e. inside the door's use volume / the aperture centre. The production
        // crossPortal macro aligns to the aperture before pressing; a press from
        // beside the leaf (the wall) never picks the door.
        const nlen = Math.hypot(far.x - near.x, far.z - near.z) || 1;
        const align = {
          x: near.x + ((far.x - near.x) / nlen) * 1.2,
          z: near.z + ((far.z - near.z) / nlen) * 1.2,
        };
        const alignDist = Math.hypot(me.x - align.x, me.z - align.z);
        const ds = doorState.get(i + 1)!;
        const latch = doorLatched[i]!;
        const teamIds = teams[door.team];
        const rank = Math.max(0, teamIds.indexOf(me.id));
        const prevKey = rank > 0 ? doneClaimKey(door.team, door.id, rank - 1) : undefined;
        const gateReady = rank === 0 || (prevKey !== undefined && world.claims().get(prevKey) !== undefined);
        const inRequest = dNear <= 3.0;
        if (inRequest && !latch.released) {
          if (ds.requestS === null) {
            record(`GATE seat=${i + 1} door=${door.id} team=${door.team} rank=${rank} prev=${prevKey ?? "-"} key=${prevKey ?? "-"} gate=${gateReady ? "ready" : "wait"} dNear=${dNear.toFixed(2)}`);
          }
          if (!gateReady) {
            tokenWait = true;
          } else {
            const ticket = portalQueue.request(door.id, me.id, -rank);
            if (ds.requestS === null) {
              ds.requestS = t();
              latch.requested = true;
              record(`CROSS seat=${i + 1} door=${door.id} phase=request rank=${rank} priority=${-rank} index=${ticket.index} granted=${ticket.granted ? 1 : 0} src=gym412`);
            }
            if (ticket.granted) {
              if (ds.grantS === null) {
                ds.grantS = t();
                latch.granted = true;
                record(`CROSS seat=${i + 1} door=${door.id} phase=granted rank=${rank} wait=${((ds.grantS - ds.requestS) || 0).toFixed(2)}s src=gym412`);
              }
              tr.tokenHeld = true;
              if (!doorOpenNow) {
                alignGoal = align;
                if (alignDist <= 0.45) {
                  // Stop on the aperture align point and press until the host opens
                  // the leaf; the use volume is the opening, not "within 2 m of the
                  // hinge" (the wall beside the leaf is not the door).
                  tokenWait = true;
                  if (Date.now() - ds.pressAt > 500) {
                    ds.pressAt = Date.now();
                    session.input.use();
                    record(`CROSS seat=${i + 1} door=${door.id} phase=press rank=${rank} dHinge=${dHinge.toFixed(2)} align=${alignDist.toFixed(2)} src=gym412`);
                  }
                }
              } else {
                tokenWait = false;
                if (ds.openS === null) {
                  ds.openS = t();
                  record(`CROSS seat=${i + 1} door=${door.id} phase=open rank=${rank} src=gym412`);
                }
              }
            } else {
              tokenWait = true;
            }
          }
        }
        // Cross at the far side; done claim at the place change (the 405 rule), then clear.
        if (ds.crossS === null && hereNow === farPlace) {
          ds.crossS = t();
          tr.doorCrossS = ds.crossS;
          record(`CROSS seat=${i + 1} door=${door.id} phase=cross rank=${rank} at=${me.x.toFixed(2)},${me.z.toFixed(2)} place=${farPlace} src=gym412`);
        }
        if (!tr.doneClaimed && hereNow === farPlace) {
          const key = doneClaimKey(door.team, door.id, rank);
          session.claims.acquire(key, 60_000);
          tr.doneClaimed = true;
          ds.doneS = t();
          record(`CROSS seat=${i + 1} door=${door.id} phase=doneClaim rank=${rank} key=${key} place=${farPlace} at=${me.x.toFixed(2)},${me.z.toFixed(2)} src=gym412`);
        }
        if (!latch.released && ((hereNow === farPlace && dFar > 2.5) || tr.reached)) {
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

      // --- sensor + gap planner ---
      // While the door token is held and the leaf is shut, the subgoal is the
      // aperture align point (not the far goal); the door opens before the cross.
      const planGoal = alignGoal ?? tr.goal;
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
          record(`COLLIDE seat=${tr.seat} kind=wall at=${me.x.toFixed(2)},${me.z.toFixed(2)} t=${t().toFixed(2)}`);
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
          record(`COLLIDE seat=${tr.seat} kind=peer at=${me.x.toFixed(2)},${me.z.toFixed(2)} nearest=${nearestPeer.toFixed(2)} t=${t().toFixed(2)}`);
        }
      }
      prevPeerContact[i] = peerContact;

      // --- progress, stuck and local minima ---
      const travelled = Math.hypot(me.x - lastPos[i]!.x, me.z - lastPos[i]!.z);
      tr.travelM += travelled;
      lastPos[i] = { x: me.x, z: me.z };
      const progress = dist;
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
            `HOST t=${t().toFixed(2)}s seat=${tr.seat} self=${me.id} processed=${session.net.processedInput()} snap=${session.net.snapshots()} stale=${session.net.stale()} frames=${session.net.frames()} peerNear=${nearestPeer.toFixed(2)} wall=${wallContact ? 1 : 0} peer=${peerContact ? 1 : 0}`,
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
  `GYM summary scenario=${SCENARIO} mode=${SENSOR} cache=${CACHE} bots=${BOTS} reached=${totals.reached}/${traces.length} wallEpisodes=${totals.wallEpisodes} peerEpisodes=${totals.peerEpisodes} collisions/100m=${summary.collisionsPer100m ?? "inf"} stuckEpisodes=${totals.stuckEpisodes} minima=${totals.localMinima} planFailures=${summary.planFailures} rays/tick=${summary.raysPerTick} scanAvg=${summary.scanAvgMs}ms falseFree=${totals.falseFreeBins} cacheHit=${summary.cacheHitRate} doorCrossed=${doorCrossed} doorThroughput=${summary.doorThroughput ?? "-"} aborted=${aborted ? 1 : 0}`,
);
record(`GYM log=${LOG} json=${JSON_OUT}${OUT ? ` out=${OUT}` : ""}`);
writeFileSync(LOG, lines.join("\n") + "\n");
writeFileSync(JSON_OUT, JSON.stringify(summary, null, 2) + "\n");
if (OUT.length > 0) writeFileSync(OUT, JSON.stringify(summary, null, 2) + "\n");
process.exit(aborted ? 2 : 0);
