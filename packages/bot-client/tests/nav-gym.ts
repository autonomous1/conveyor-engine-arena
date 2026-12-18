/**
 * Task 328 R0 — the navigation gym.
 *
 * A tracked, offline navigation harness: an in-process arena host (no operator
 * host, no token, no build), up to 16 bot seats, a fixed seed and a virtual
 * clock. The driver runs the current brain through the real host and reports
 * the research §5/§6 metrics: time-to-goal, path/direct, retries per 100 m,
 * collisions per minute, stuck, replans, door throughput and state resets.
 *
 * The clock is virtual so a run is deterministic and fast: the host tick, the
 * brain's `sleep`, the sampler and every timer the host/brain creates are
 * driven by a simulated 50 ms tick. `Date.now`/`performance.now` read the
 * simulated time; `Math.random` is a fixed PRNG. Only the arena load (real
 * work) runs before the clock is installed.
 *
 * The canonical imports are `../src/...` so `npm run probe -- --tree proto`
 * (or `BOT_CLIENT_TREE=proto node --import ./scripts/probe-register.mjs ...`)
 * runs the same gym against the fork. Under `npm test` it runs production.
 *
 * Scenarios (all team a):
 *   door       team reach:outside through the main hall door (the queue/rank case)
 *   corridor   the long building-2 hall, west end to east end
 *   room       the building-1 hall, spread start to the centre
 *   elevator   the hall to the upper e1 stop (the cab is the bottleneck)
 *   cover      a cluttered hall crossing (props/cover on the route)
 *
 * Run (offline):
 *   node --import ./scripts/ts-ext-register.mjs packages/bot-client/tests/nav-gym.ts
 *   node --import ./scripts/ts-ext-register.mjs packages/bot-client/tests/nav-gym.ts --scenario door --bots 8 --timeout 25
 *   npm run probe -- --tree proto ../tests/nav-gym.ts --scenario door --bots 8 --out plan/dsh-tasks/logs/328-baseline-proto.json
 *
 * R3 (task 331): the driver also parses the runtime's STEP events — `STEP keep` (a replan
 * kept the instance), `STEP abort` (target/committed/exhausted), `STEP retry` (the one retry
 * or a stuck avoid), `STEP refuse` (the retry budget spent) — and reports `stepKeeps`,
 * `stepAborts`, `stepRetries`, `stepRefuses`, `crossingReplans` alongside the R0–R2 rows.
 * R3b (task 352): `STEP hold` is the runtime-owned committed-crossing suppression (the
 * protected trigger fired and was held, no replan emitted) reported as `suppressedTriggers`;
 * `maxRetriesPerStep` now counts every `STEP retry` (failed and stuck share one budget).
 * R3c/R3d (353/354): the planner's response to an exhausted action/target — the bounded
 * `planner wait`, then the exhausted action/target is blocked for the run and the planner
 * chooses a different action (the alternative stand, `altStarts`); the same-id `STEP clear`/
 * `planner reapproach` are removed (their counters `stepClears`/`plannerReapproaches` stay as
 * the absence evidence), alongside `demotes`/`noPlans` (the failure path it replaces) and the
 * total contacts.
 * `--runtime-check` runs the deterministic runtime rules (no arena, no host) and prints
 * `RUNTIME check …`; it needs `--tree proto` (the R3 runtime is not in `src` yet).
 *
 * Artifacts: the JSON baseline (`--out`), per-scenario logs under `--logdir`.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { setImmediate as realSetImmediate } from "node:timers";
import { memoryPair, type TransportSocket } from "conveyor-engine-transport-ws";
import { loadArena, type LoadedArena } from "../../../src/server/world-loader.ts";
import { createArenaHost, type HostConn, type ArenaSession } from "../../../src/server/arena-host.ts";
import { capsuleOverlapsAabb } from "../../../src/shared/pickups.ts";
import { placeAt } from "../../../src/shared/scene-graph.ts";
import { standAt, reach } from "../../../src/shared/bots/goals.ts";
import type { Goal } from "../../../src/shared/bots/goap.ts";
import { connectBot, type BotSession } from "../src/connection.ts";
import { runBrain } from "../src/brain.ts";
import { loadBrain } from "../src/brain-json.ts";
import type { SocketLike, SocketEvent } from "../src/socket.ts";

export const DEFAULT_SEED = 20_260_917;

export type ScenarioName = "door" | "corridor" | "room" | "elevator" | "cover";
export type ScenarioSpec = { name: ScenarioName; bots: number; timeoutS?: number };

export type GymOptions = {
  seed?: number;
  brainPath?: string;
  logDir?: string;
  verbose?: boolean;
  /** R1: `rally` is the R0 door goal; `place` is the reach:outside threshold (the finding 7 leak). */
  doorGoal?: "rally" | "place";
};

export type BotRow = {
  id: number;
  code: number;
  goalS: number | null;
  startPlace: string;
  finalPlace: string;
  pathM: number;
  directM: number;
  pathOverDirect: number | null;
  retries: number;
  replans: number;
  stuck: number;
  /** R5 363: the stuck events whose logged duration (dt) exceeds 5 s, and the max dt. */
  stuckOver5s: number;
  stuckMaxS: number;
  wallContacts: number;
  botBotContacts: number;
  placeChanges: number;
  crossings: number;
  backAndForth: number;
  placeReversals: number;
  stateResets: number;
  crossingStateResets: number;
  committedReplans: number;
  /** R1 observables: typed failure counts, alternate-target fallbacks, step retries. */
  typedFailures: Record<string, number>;
  alternateTargets: number;
  navRetries: number;
  maxRetriesPerStep: number;
  /** R3 observables: runtime step lifecycle events (keep/cancel) and retries. */
  stepKeeps: number;
  stepAborts: number;
  stepRetries: number;
  stepRefuses: number;
  /** R3: replans observed while a crossing step was open (kept vs replaced). */
  crossingReplans: number;
  /** R3b: protected triggers that fired and were suppressed while a committed crossing was active. */
  suppressedTriggers: number;
  /** R3c: the planner response to an exhausted action/target. */
  demotes: number;
  noPlans: number;
  plannerWaits: number;
  plannerReapproaches: number;
  stepClears: number;
  /** R3d: the alternative stand action's start count (`standAlt:<key>`). */
  altStarts: number;
  logLines: number;
  lastLog: string;
};

export type ScenarioResult = {
  scenario: ScenarioName;
  bots: number;
  seed: number;
  tree: string;
  brainId: string;
  timeoutS: number;
  simSeconds: number;
  realMs: number;
  goalsMet: number;
  failed: Record<string, number>;
  timeToGoalS: { mean: number | null; max: number | null };
  pathOverDirect: { mean: number | null; max: number | null };
  pathM: number;
  retries: number;
  retriesPer100m: number | null;
  replans: number;
  stuck: number;
  stuckOver5s: number;
  stuckMaxS: number;
  wallContacts: number;
  botBotContacts: number;
  wallContactsPerMin: number;
  botBotContactsPerMin: number;
  stateResets: number;
  crossingStateResets: number;
  committedReplans: number;
  crossings: number;
  backAndForth: number;
  placeReversals: number;
  doorThroughputBotPerS: number | null;
  firstCrossS: number | null;
  lastCrossS: number | null;
  hostWarnings: number;
  /** R1: the door goal variant (rally point vs the place threshold). */
  doorGoal: "rally" | "place";
  typedFailures: Record<string, number>;
  alternateTargets: number;
  navRetries: number;
  maxRetriesPerStep: number;
  /** R3: runtime step lifecycle events, aggregated across the seats. */
  stepKeeps: number;
  stepAborts: number;
  stepRetries: number;
  stepRefuses: number;
  crossingReplans: number;
  suppressedTriggers: number;
  demotes: number;
  noPlans: number;
  plannerWaits: number;
  plannerReapproaches: number;
  stepClears: number;
  altStarts: number;
  botsDetail: BotRow[];
  logFile: string | null;
};

type Rect = { minX: number; maxX: number; minZ: number; maxZ: number };
type Point = [number, number];

const HALL = "brutalist-building-1-cbake.floor-1.hall";
const ELEVATOR_GOAL = "brutalist-building-1-cbake.e1@2";
const MAIN_DOOR = "brutalist-building-1-cbake.door-1-1-9-22-0";

type ScenarioDef = {
  timeoutS: number;
  /** Start rectangle and the place the start must resolve to. */
  start: { rect: Rect; place: string; gap: number };
  goal:
    | { kind: "place"; place: string }
    | { kind: "point"; rect: Rect; place: string; target: Point }
    | { kind: "points"; rect: Rect; place: string; targets: (n: number) => Point[] };
  description: string;
};

const SCENARIO_DEFS: Record<ScenarioName, ScenarioDef> = {
  door: {
    timeoutS: 30,
    // The main-door side of the team-a hall: the centroid pins the main door.
    start: { rect: { minX: -34, maxX: -23, minZ: 24, maxZ: 36 }, place: HALL, gap: 1.6 },
    // The 327 march's outside rally line: the goal is beyond the door, so the
    // crossing step can clear and release (a bare `reach:outside` ends at the
    // threshold and leaves the portal token held in the proto).
    goal: {
      kind: "points",
      rect: { minX: -21, maxX: -10, minZ: 24, maxZ: 44 },
      place: "outside",
      targets: (n) => Array.from({ length: n }, (_, i) => [-15.94 - 2.6 * (i % 2), 27.14 + 1.6 * Math.floor(i / 2)] as Point),
    },
    description: "team reaches an outside rally point through the main 1.07 m hall door",
  },
  corridor: {
    timeoutS: 30,
    start: { rect: { minX: -43, maxX: -37, minZ: 24, maxZ: 40 }, place: HALL, gap: 1.8 },
    goal: {
      kind: "points",
      rect: { minX: -27, maxX: -23, minZ: 20, maxZ: 40 },
      place: HALL,
      targets: (n) => Array.from({ length: n }, (_, i) => [-24 - 2.5 * (i % 2), 24 + 1.6 * Math.floor(i / 2)] as Point),
    },
    description: "the building-1 hall, west end to east end (a 19 m run)",
  },
  room: {
    timeoutS: 25,
    start: { rect: { minX: -43, maxX: -23, minZ: 15, maxZ: 42 }, place: HALL, gap: 2.2 },
    goal: {
      kind: "points",
      rect: { minX: -40, maxX: -28, minZ: 23, maxZ: 33 },
      place: HALL,
      targets: (n) => Array.from({ length: n }, (_, i) => [-38 + 3.0 * (i % 4), 25 + 2.2 * Math.floor(i / 4)] as Point),
    },
    description: "the building-1 hall, spread start to a centre formation",
  },
  elevator: {
    timeoutS: 40,
    start: { rect: { minX: -39, maxX: -28, minZ: 20, maxZ: 34 }, place: HALL, gap: 1.8 },
    goal: { kind: "place", place: ELEVATOR_GOAL },
    description: "the hall to the upper e1 stop",
  },
  cover: {
    timeoutS: 30,
    start: { rect: { minX: -43, maxX: -22, minZ: 15, maxZ: 27 }, place: HALL, gap: 1.7 },
    goal: {
      kind: "points",
      rect: { minX: -43, maxX: -22, minZ: 36, maxZ: 42 },
      place: HALL,
      targets: (n) => Array.from({ length: n }, (_, i) => [-40 + 3.0 * (i % 4), 37 + 1.2 * Math.floor(i / 4)] as Point),
    },
    description: "the building-1 hall, south to north through the props/cover",
  },
};

export const SCENARIO_NAMES: readonly ScenarioName[] = ["door", "corridor", "room", "elevator", "cover"];
export const BOT_COUNTS: readonly number[] = [2, 4, 8, 16];

/** The full research §5 R0 matrix (counts × scenarios). */
export const DEFAULT_MATRIX: readonly ScenarioSpec[] = SCENARIO_NAMES.flatMap((name) =>
  BOT_COUNTS.map((bots) => ({ name, bots, timeoutS: SCENARIO_DEFS[name].timeoutS })),
);

/** The 2/4/8 covering set plus the 16-bot hall/corridor gate (the 328 baseline). */
export const BASELINE_MATRIX: readonly ScenarioSpec[] = [
  { name: "door", bots: 2, timeoutS: 15 },
  { name: "door", bots: 8, timeoutS: 25 },
  { name: "corridor", bots: 4, timeoutS: 15 },
  { name: "room", bots: 4, timeoutS: 15 },
  { name: "elevator", bots: 2, timeoutS: 30 },
  { name: "cover", bots: 8, timeoutS: 20 },
  { name: "corridor", bots: 16, timeoutS: 8 },
  { name: "room", bots: 16, timeoutS: 8 },
];

/** A short, representative matrix for the test loop. */
export const QUICK_MATRIX: readonly ScenarioSpec[] = [
  { name: "door", bots: 8, timeoutS: 25 },
  { name: "corridor", bots: 4, timeoutS: 15 },
  { name: "room", bots: 4, timeoutS: 15 },
  { name: "elevator", bots: 2, timeoutS: 30 },
  { name: "cover", bots: 8, timeoutS: 20 },
];

// ---------------------------------------------------------------------------
// Virtual clock
// ---------------------------------------------------------------------------

const realPerfNow = performance.now.bind(performance);
const realFetch = globalThis.fetch;

type Timer = { id: number; fn: (...args: unknown[]) => void; at: number; interval: number; args: unknown[] };

/**
 * A fixed-tick virtual clock. `install()` replaces the global timers, Date.now,
 * performance.now and Math.random; `restore()` puts them back and drops the
 * pending timer queue.
 */
class VirtualClock {
  readonly start: number;
  now: number;
  private nextId = 1;
  private timers = new Map<number, Timer>();
  private saved: {
    setTimeout: typeof setTimeout;
    setInterval: typeof setInterval;
    clearTimeout: typeof clearTimeout;
    clearInterval: typeof clearInterval;
    dateNow: () => number;
    perfNow: () => number;
    random: () => number;
  };

  readonly seed: number;

  constructor(seed: number) {
    this.seed = seed;
    this.start = 1_700_000_000_000;
    this.now = this.start;
    this.saved = {
      setTimeout: globalThis.setTimeout,
      setInterval: globalThis.setInterval,
      clearTimeout: globalThis.clearTimeout,
      clearInterval: globalThis.clearInterval,
      dateNow: Date.now,
      perfNow: performance.now,
      random: Math.random,
    };
  }

  install(): void {
    const clock = this;
    const add = (fn: (...args: unknown[]) => void, delay: number, interval: number, args: unknown[]): number => {
      const id = clock.nextId++;
      const ms = Number.isFinite(delay) ? Math.max(0, delay) : 0;
      clock.timers.set(id, { id, fn, at: clock.now + ms, interval, args });
      return id;
    };
    globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
      add(fn, delay ?? 0, 0, args)) as typeof setTimeout;
    globalThis.setInterval = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
      add(fn, delay ?? 0, Math.max(1, delay ?? 0), args)) as typeof setInterval;
    globalThis.clearTimeout = ((id: number) => {
      clock.timers.delete(Number(id));
    }) as typeof clearTimeout;
    globalThis.clearInterval = globalThis.clearTimeout as typeof clearInterval;
    Date.now = () => clock.now;
    performance.now = () => clock.now - clock.start;
    Math.random = mulberry32(this.seed ^ 0x9e37_79b9);
  }

  restore(): void {
    globalThis.setTimeout = this.saved.setTimeout;
    globalThis.setInterval = this.saved.setInterval;
    globalThis.clearTimeout = this.saved.clearTimeout;
    globalThis.clearInterval = this.saved.clearInterval;
    Date.now = this.saved.dateNow;
    performance.now = this.saved.perfNow;
    Math.random = this.saved.random;
    this.timers.clear();
  }

  private earliest(): Timer | undefined {
    let best: Timer | undefined;
    for (const timer of this.timers.values()) {
      if (!best || timer.at < best.at || (timer.at === best.at && timer.id < best.id)) best = timer;
    }
    return best;
  }

  private fire(timer: Timer): void {
    if (timer.interval > 0) timer.at += timer.interval;
    else this.timers.delete(timer.id);
    timer.fn(...timer.args);
  }

  /**
   * Pump the virtual event loop until `check()` is true or the limit is passed.
   * @post Every due timer ran in (at, id) order; the promise microtask queue
   *       drained after each callback, so a bot's continuation is visible.
   */
  async pumpUntil(check: () => boolean, limitAt: number, label: string): Promise<void> {
    for (;;) {
      await new Promise<void>((resolve) => realSetImmediate(resolve));
      if (check()) return;
      if (this.now > limitAt) {
        throw new Error(`nav-gym ${label}: simulated ${((this.now - this.start) / 1000).toFixed(1)}s exceeded ${((limitAt - this.start) / 1000).toFixed(1)}s`);
      }
      let fired = 0;
      for (;;) {
        const next = this.earliest();
        if (!next || next.at > this.now) break;
        this.fire(next);
        fired += 1;
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
        if (check()) return;
      }
      if (this.timers.size === 0) {
        if (check()) return;
        throw new Error(`nav-gym ${label}: no pending timers`);
      }
      if (fired === 0) {
        const next = this.earliest()!;
        this.now = Math.min(next.at, limitAt);
      }
    }
  }

  /** Advance the virtual clock by `ms` and run the due timers. */
  async advance(ms: number, label: string): Promise<void> {
    await this.pumpUntil(() => false, this.now + ms, label);
  }
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b_79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

// ---------------------------------------------------------------------------
// Wire adapters (TransportSocket <-> SocketLike / HostConn)
// ---------------------------------------------------------------------------

function botSocket(transport: TransportSocket): SocketLike {
  const handlers = new Map<string, Array<(ev: SocketEvent) => void>>();
  const fire = (type: string, ev: SocketEvent): void => {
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
    send(data: string) {
      if (open) transport.send(data);
    },
    close() {
      if (!open) return;
      open = false;
      transport.close();
    },
    addEventListener(type: string, handler: (ev: SocketEvent) => void) {
      const list = handlers.get(type) ?? [];
      list.push(handler);
      handlers.set(type, list);
      // The memory pair is already open: fire the bot's open on the next tick.
      if (type === "open") setTimeout(() => { if (open) handler({}); }, 0);
    },
  };
}

function hostConn(transport: TransportSocket): HostConn {
  const texts: Array<(text: string) => void> = [];
  const closes: Array<() => void> = [];
  let open = true;
  transport.onMessage((text) => texts.forEach((handler) => handler(text)));
  transport.onClose(() => {
    if (!open) return;
    open = false;
    closes.forEach((handler) => handler());
  });
  return {
    send(text) {
      if (open) transport.send(text);
    },
    close() {
      if (!open) return;
      open = false;
      transport.close();
    },
    onText(handler) {
      texts.push(handler);
    },
    onClose(handler) {
      closes.push(handler);
    },
    isOpen() {
      return open;
    },
  };
}

// ---------------------------------------------------------------------------
// Arena preparation
// ---------------------------------------------------------------------------

type Box = { minX: number; maxX: number; minY?: number; maxY?: number; minZ: number; maxZ: number; source?: string };

/** The wall/prop boxes that take part in contact tests (not pickup trigger volumes). */
function contactBoxes(loaded: LoadedArena): Box[] {
  return (loaded.view.aabbs as Box[]).filter((box) => {
    const source = box.source ?? "";
    if (source.endsWith("-box") || source === "aabb") return false;
    return (box.maxY ?? 0) > 0.35;
  });
}

type Spotter = {
  points(rect: Rect, placeId: string, step?: number): Point[];
  nearest(rect: Rect, placeId: string, target: Point): Point;
  spread(points: readonly Point[], n: number, gap: number): Point[];
};

function spotter(loaded: LoadedArena): Spotter {
  const graph = loaded.sceneGraph;
  if (!graph) throw new Error("nav-gym: the arena has no scene graph");
  const boxes = contactBoxes(loaded);
  const radius = loaded.view.pawnRadius;
  const height = loaded.view.pawnHeight;
  const clear = (x: number, z: number): boolean =>
    !boxes.some((box) =>
      capsuleOverlapsAabb(x, 0, z, radius, height, {
        minX: box.minX,
        maxX: box.maxX,
        minY: box.minY ?? 0,
        maxY: box.maxY ?? 0,
        minZ: box.minZ,
        maxZ: box.maxZ,
      }),
    );
  const points = (rect: Rect, placeId: string, step = 0.75): Point[] => {
    const out: Point[] = [];
    for (let x = rect.minX; x <= rect.maxX + 1e-9; x += step) {
      for (let z = rect.minZ; z <= rect.maxZ + 1e-9; z += step) {
        const px = Number(x.toFixed(4));
        const pz = Number(z.toFixed(4));
        if (placeAt(graph, px, 0, pz).id !== placeId) continue;
        if (!clear(px, pz)) continue;
        out.push([px, pz]);
      }
    }
    return out.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  };
  return {
    points,
    nearest(rect, placeId, target) {
      const candidates = points(rect, placeId, 0.25);
      let best: Point | undefined;
      let bestD = Infinity;
      for (const candidate of candidates) {
        const d = Math.hypot(candidate[0] - target[0], candidate[1] - target[1]);
        if (d < bestD) {
          best = candidate;
          bestD = d;
        }
      }
      if (!best) throw new Error(`nav-gym: no clear point in ${placeId}`);
      return best;
    },
    spread(candidates, n, gap) {
      const chosen: Point[] = [];
      for (const candidate of candidates) {
        if (chosen.every((other) => Math.hypot(candidate[0] - other[0], candidate[1] - other[1]) >= gap)) chosen.push(candidate);
        if (chosen.length >= n) break;
      }
      if (chosen.length < n) throw new Error(`nav-gym: only ${chosen.length} of ${n} clear start pads`);
      return chosen;
    },
  };
}

/** The 16 seat pads (all in the team-a hall) plus the agents that own them. */
function addGymSeats(loaded: LoadedArena, pads: readonly Point[]): void {
  const view = loaded.view;
  const human = view.modelChoices[0] ?? "grok-bot";
  const animations = view.characters.find((character) => character.id === human)?.animations ?? {};
  const speeds = Object.fromEntries(
    Object.entries(animations).map(([movement, animation]) => [movement, (animation as { speed?: number }).speed ?? 1]),
  );
  const defaultPlayers = loaded.agents.filter((agent) => agent.role === "player");
  loaded.agents = loaded.agents.filter((agent) => agent.role !== "player");
  for (const agent of defaultPlayers) loaded.world.enqueue({ kind: "destroy", entity: agent.id });
  const rows = pads.map(([x, z], index) => {
    const id = loaded.world.createEntity(0n, { type: "pawn", shape: "capsule", assetKey: human }, 1);
    loaded.world.enqueue({
      kind: "setTransform",
      entity: id,
      position: { x, y: 0, z },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
    });
    loaded.world.enqueue({ kind: "setBounds", entity: id, radius: view.pawnRadius });
    loaded.agents.push({
      id,
      heading: index % 2 === 0 ? 0.4 : 2.2,
      gait: "idle",
      nextTurn: 10 + index * 8,
      speeds,
      role: "player",
      team: "a",
    });
    return { id: `gym-pad-${index}`, x, y: 0, z, yaw: 0, team: "a" };
  });
  loaded.playerSpawns = rows;
  loaded.world.commit(0n);
}

function startPoints(loaded: LoadedArena, spec: ScenarioSpec): Point[] {
  const def = SCENARIO_DEFS[spec.name];
  const spot = spotter(loaded);
  return spot.spread(spot.points(def.start.rect, def.start.place), spec.bots, def.start.gap);
}

function makeGoal(loaded: LoadedArena, spec: ScenarioSpec, index: number, doorGoal: "rally" | "place" = "rally"): Goal {
  const def = SCENARIO_DEFS[spec.name];
  if (spec.name === "door" && doorGoal === "place") return reach("outside");
  if (def.goal.kind === "place") return reach(def.goal.place);
  const spot = spotter(loaded);
  const target = def.goal.kind === "point" ? def.goal.target : def.goal.targets(spec.bots)[index]!;
  const [x, z] = spot.nearest(def.goal.rect, def.goal.place, target);
  return standAt({ kind: "point", x, y: 0, z });
}

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------

const CROSSING_KINDS = ["crossPortal:", "goToDoor:", "goTo:outside"];

function isCrossingStep(id: string): boolean {
  return CROSSING_KINDS.some((prefix) => id.startsWith(prefix));
}

type LogCounts = {
  retries: number;
  replans: number;
  stuck: number;
  stuckOver5s: number;
  stuckMaxS: number;
  stateResets: number;
  crossingStateResets: number;
  committedReplans: number;
  typedFailures: Record<string, number>;
  alternateTargets: number;
  navRetries: number;
  maxRetriesPerStep: number;
  stepKeeps: number;
  stepAborts: number;
  stepRetries: number;
  stepRefuses: number;
  crossingReplans: number;
  suppressedTriggers: number;
  demotes: number;
  noPlans: number;
  plannerWaits: number;
  plannerReapproaches: number;
  stepClears: number;
  altStarts: number;
};

/**
 * Count the brain's events from its transcript. A retry is a failed step, a
 * press retry or a portal requeue; a state reset is a new `start` before the
 * open step finished (a `STEP keep`/`STEP abort`/`STEP retry` closes the open
 * step instead). R3: `committedReplans` is a committed crossing actually replaced
 * (`STEP abort ... reason=committed`); `crossingReplans` is any safety/threat/
 * door/pickup replan while a crossing step is open (kept or replaced). R3b:
 * `suppressedTriggers` counts the `STEP hold` events (a protected trigger held
 * while a committed crossing was active); `maxRetriesPerStep` now counts every
 * executed retry (failed and stuck share the runtime's one-retry budget). R3c:
 * `plannerWaits`/`plannerReapproaches`/`stepClears` are the planner's response to
 * an exhausted action/target; `demotes`/`noPlans` are the failure path it replaces.
 */
function logCounts(lines: readonly string[]): LogCounts {
  let retries = 0;
  let replans = 0;
  let stuck = 0;
  let stuckOver5s = 0;
  let stuckMaxS = 0;
  let stateResets = 0;
  let crossingStateResets = 0;
  let committedReplans = 0;
  let alternateTargets = 0;
  let navRetries = 0;
  let maxRetriesPerStep = 0;
  let stepKeeps = 0;
  let stepAborts = 0;
  let stepRetries = 0;
  let stepRefuses = 0;
  let crossingReplans = 0;
  let suppressedTriggers = 0;
  let demotes = 0;
  let noPlans = 0;
  let plannerWaits = 0;
  let plannerReapproaches = 0;
  let stepClears = 0;
  let altStarts = 0;
  const typedFailures: Record<string, number> = {};
  const failedIds = new Set<string>();
  const failedRetryById = new Map<string, number>();
  const stuckRetryById = new Map<string, number>();
  let open: string | undefined;
  for (const line of lines) {
    if (line.startsWith("NAV fail ")) {
      const reason = /reason=([a-z-]+)/.exec(line)?.[1];
      if (reason) typedFailures[reason] = (typedFailures[reason] ?? 0) + 1;
      continue;
    }
    if (line.startsWith("STEP keep ")) {
      stepKeeps += 1;
      continue;
    }
    if (line.startsWith("STEP hold ")) {
      suppressedTriggers += 1;
      continue;
    }
    if (line.startsWith("STEP clear ")) {
      stepClears += 1;
      continue;
    }
    if (line.startsWith("planner wait ")) {
      plannerWaits += 1;
      continue;
    }
    if (line.startsWith("planner reapproach ")) {
      plannerReapproaches += 1;
      continue;
    }
    if (line.startsWith("demote goal ")) {
      demotes += 1;
      continue;
    }
    if (line.startsWith("no plan:")) {
      noPlans += 1;
      continue;
    }
    if (line.startsWith("STEP abort ")) {
      stepAborts += 1;
      if (/reason=committed\b/.test(line)) committedReplans += 1;
      // The runtime detached the active instance; a following `start` is a new
      // step or a retry, not a state reset.
      open = undefined;
      continue;
    }
    if (line.startsWith("STEP retry ")) {
      stepRetries += 1;
      // R3b: the per-step retry count includes failed and stuck (the same runtime budget).
      // A failed tick retry is counted when its retry instance starts (below); a stuck retry
      // is counted here (the stuck path has no `finish ... failed`).
      if (/reason=stuck\b/.test(line)) {
        const id = /id=(\S+)/.exec(line)?.[1] ?? "";
        const next = (stuckRetryById.get(id) ?? 0) + 1;
        stuckRetryById.set(id, next);
        const total = next + (failedRetryById.get(id) ?? 0);
        if (total > maxRetriesPerStep) maxRetriesPerStep = total;
      }
      open = undefined;
      continue;
    }
    if (line.startsWith("STEP refuse ")) {
      stepRefuses += 1;
      continue;
    }
    if (line.startsWith("start ")) {
      const id = line.slice("start ".length).split(" ", 1)[0] ?? "";
      if (id.startsWith("standAlt:")) altStarts += 1;
      if (failedIds.has(id)) {
        navRetries += 1;
        const next = (failedRetryById.get(id) ?? 0) + 1;
        failedRetryById.set(id, next);
        const total = next + (stuckRetryById.get(id) ?? 0);
        if (total > maxRetriesPerStep) maxRetriesPerStep = total;
      }
      if (open !== undefined) {
        stateResets += 1;
        if (isCrossingStep(open)) crossingStateResets += 1;
      }
      open = id;
      continue;
    }
    if (line.startsWith("finish ")) {
      const id = line.slice("finish ".length).split(" ", 1)[0] ?? "";
      if (/ failed\b/.test(line)) {
        retries += 1;
        failedIds.add(id);
      } else {
        failedIds.delete(id);
      }
      if (open !== undefined && id === open) open = undefined;
      continue;
    }
    if (line.startsWith("replan ")) {
      replans += 1;
      const reason = line.slice("replan ".length).split(" ", 1)[0] ?? "";
      if (open !== undefined && isCrossingStep(open) && (reason === "safety" || reason === "threat" || reason === "door" || reason === "pickup")) {
        crossingReplans += 1;
      }
      continue;
    }
    if (line.startsWith("PRESS retry")) retries += 1;
    else if (/\brequeue\b/.test(line)) {
      retries += 1;
      alternateTargets += 1;
    } else if (line.startsWith("stuck:")) {
      stuck += 1;
      const dt = /dt=([0-9.]+)s/.exec(line);
      if (dt) {
        const dur = Number(dt[1]);
        if (dur > stuckMaxS) stuckMaxS = dur;
        if (dur > 5) stuckOver5s += 1;
      }
    }
    if (line.startsWith("STAND ") && line.includes(" why=queue-unreachable")) alternateTargets += 1;
  }
  return {
    retries,
    replans,
    stuck,
    stuckOver5s,
    stuckMaxS,
    stateResets,
    crossingStateResets,
    committedReplans,
    typedFailures,
    alternateTargets,
    navRetries,
    maxRetriesPerStep,
    stepKeeps,
    stepAborts,
    stepRetries,
    stepRefuses,
    crossingReplans,
    suppressedTriggers,
    demotes,
    noPlans,
    plannerWaits,
    plannerReapproaches,
    stepClears,
    altStarts,
  };
}

type Seat = {
  session: BotSession;
  id: number;
  start: Point;
  startPlace: string;
  logs: string[];
  lastPose: { x: number; z: number };
  pathM: number;
  place: string;
  placeHistory: string[];
  placeChanges: number;
  crossings: number;
  backAndForth: number;
  placeReversals: number;
  wallContacting: Set<string>;
  wallContacts: number;
  botBotContacting: Set<string>;
  botBotContacts: number;
  firstCrossS: number | null;
  lastCrossS: number | null;
};

type MissionResult = { code: number; at: number };

/**
 * Run one scenario on a fresh in-process host.
 * @post The host, the seats, the virtual clock and the patched globals are
 *       restored even on error.
 */
export async function runScenario(spec: ScenarioSpec, opts: GymOptions = {}): Promise<ScenarioResult> {
  const seed = opts.seed ?? DEFAULT_SEED;
  const timeoutS = spec.timeoutS ?? SCENARIO_DEFS[spec.name].timeoutS;
  const brainPath = opts.brainPath ?? "brains/soldier-default.json";
  const tree = process.env.BOT_CLIENT_TREE === "proto" ? "proto" : "src";
  const realStart = realPerfNow();

  // Arena load is the real, expensive step; keep it outside the virtual clock.
  const savedLog = console.log;
  const savedError = console.error;
  console.log = () => {};
  let loaded: LoadedArena;
  try {
    loaded = loadArena();
  } finally {
    console.log = savedLog;
  }
  const starts = startPoints(loaded, spec);
  addGymSeats(loaded, starts);
  const brain = loadBrain(brainPath, (line) => { if (opts.verbose) savedError(`BRAIN ${line}`); });

  const clock = new VirtualClock(seed);
  const hostLogs: string[] = [];
  let host: ArenaSession | undefined;
  const seats: Seat[] = [];
  let sampler: ReturnType<typeof setInterval> | undefined;
  let logFile: string | null = null;
  let installed = false;
  try {
    clock.install();
    installed = true;
    console.log = () => {};
    console.error = (...args: unknown[]) => { hostLogs.push(args.map(String).join(" ")); };
    host = createArenaHost(loaded, { grantSceneGraph: true, seed, holdNpcs: true });
    let graphReady = false;
    host.sceneGraphReady.then(() => { graphReady = true; });
    await clock.pumpUntil(() => graphReady, clock.now + 20_000, "sceneGraphReady");

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/arena.json")) {
        return { ok: true, status: 200, json: async () => JSON.parse(host!.arenaJson) };
      }
      throw new Error(`nav-gym: unexpected fetch ${url}`);
    }) as typeof fetch;

    for (let index = 0; index < spec.bots; index += 1) {
      const pair = memoryPair();
      host.attach(hostConn(pair.server));
      let done = false;
      let session: BotSession | undefined;
      let error: unknown;
      const pending = connectBot({
        url: "http://127.0.0.1:1",
        token: "",
        name: `gym-${index + 1}`,
        role: undefined,
        openSocket: () => botSocket(pair.client),
        onLog: (line) => { if (opts.verbose) savedError(`[conn ${index + 1}] ${line}`); },
      });
      pending.then((value) => { session = value; done = true; }, (err) => { error = err; done = true; });
      await clock.pumpUntil(() => done, clock.now + 20_000, `connect-${index + 1}`);
      if (error) throw error;
      if (!session) throw new Error("nav-gym: connectBot resolved without a session");
      await clock.pumpUntil(
        () => session!.world.self() !== undefined && session!.world.sceneGraph() !== undefined,
        clock.now + 20_000,
        `world-${index + 1}`,
      );
      seats.push({
        session,
        id: session.world.self()!.id,
        start: starts[index]!,
        startPlace: session.world.placeOf(session.world.self()!)?.id ?? "?",
        logs: [],
        lastPose: { x: starts[index]![0], z: starts[index]![1] },
        pathM: 0,
        place: session.world.placeOf(session.world.self()!)?.id ?? "?",
        placeHistory: [session.world.placeOf(session.world.self()!)?.id ?? "?"],
        placeChanges: 0,
        crossings: 0,
        backAndForth: 0,
        placeReversals: 0,
        wallContacting: new Set(),
        wallContacts: 0,
        botBotContacting: new Set(),
        botBotContacts: 0,
        firstCrossS: null,
        lastCrossS: null,
      });
    }

    // Let the spawn snapshots settle, then read each bot's actual start pose.
    const settleAt = clock.now;
    await clock.pumpUntil(() => clock.now >= settleAt + 150, clock.now + 5_000, "settle");
    for (const seat of seats) {
      const self = seat.session.world.self();
      if (!self) continue;
      if (opts.verbose) savedError(`START bot=${seat.id} self=${self.x.toFixed(2)},${self.z.toFixed(2)} pad=${seat.start[0].toFixed(2)},${seat.start[1].toFixed(2)}`);
      seat.start = [self.x, self.z];
      seat.startPlace = seat.session.world.placeOf(self)?.id ?? "?";
      seat.lastPose = { x: self.x, z: self.z };
      seat.place = seat.startPlace;
      seat.placeHistory = [seat.startPlace];
    }

    const missionStart = clock.now;
    const timeoutMs = timeoutS * 1000;
    const results = new Map<number, MissionResult>();
    for (const seat of seats) {
      const goal = makeGoal(loaded, spec, seats.indexOf(seat), opts.doorGoal ?? "rally");
      const id = seat.id;
      void runBrain(seat.session, goal, {
        now: () => clock.now,
        timeoutMs,
        doctrine: brain.doctrine,
        policy: brain.policy,
        claim: "advisory",
        log: (line) => {
          seat.logs.push(line);
        },
        error: (line) => {
          seat.logs.push(`error: ${line}`);
        },
      }).then(
        (code) => results.set(id, { code, at: clock.now }),
        (err) => results.set(id, { code: 1, at: clock.now }),
      );
    }

    const byId = new Map(seats.map((seat) => [seat.id, seat]));
    const sample = (): void => {
      const poses = new Map<number, { x: number; y: number; z: number }>();
      for (const seat of seats) {
        const self = seat.session.world.self();
        if (!self) continue;
        poses.set(seat.id, { x: self.x, y: self.y, z: self.z });
      }
      const radius = loaded.view.pawnRadius;
      for (const seat of seats) {
        const self = seat.session.world.self();
        if (!self) continue;
        const t = (clock.now - missionStart) / 1000;
        // path and place
        if (seat.lastPose.x !== self.x || seat.lastPose.z !== self.z) {
          seat.pathM += Math.hypot(self.x - seat.lastPose.x, self.z - seat.lastPose.z);
          seat.lastPose = { x: self.x, z: self.z };
        }
        const place = seat.session.world.placeOf(self)?.id ?? "outside";
        if (place !== seat.place) {
          seat.placeChanges += 1;
          if (place === "outside" && seat.place !== "outside") {
            seat.crossings += 1;
            seat.firstCrossS ??= t;
            seat.lastCrossS = t;
          }
          if (seat.place === "outside" && place !== "outside") seat.backAndForth += 1;
          if (seat.placeHistory.length >= 2 && seat.placeHistory[seat.placeHistory.length - 2] === place) {
            seat.placeReversals += 1;
          }
          seat.placeHistory.push(place);
          seat.place = place;
        }
        // wall contacts (the true radius; pickup trigger volumes excluded)
        const boxes = seat.session.world.aabbs as Box[];
        const touching = new Set<string>();
        for (const box of boxes) {
          const source = box.source ?? "";
          if (source.endsWith("-box") || source === "aabb") continue;
          const maxY = box.maxY ?? 0;
          if (maxY <= self.y + 0.35) continue;
          if (!capsuleOverlapsAabb(self.x, self.y, self.z, seat.session.world.pawnRadius, seat.session.world.pawnHeight, {
            minX: box.minX,
            maxX: box.maxX,
            minY: box.minY ?? 0,
            maxY,
            minZ: box.minZ,
            maxZ: box.maxZ,
          })) continue;
          const key = `${(box as { id?: number }).id ?? "?"}:${source}`;
          touching.add(key);
          if (!seat.wallContacting.has(key)) seat.wallContacts += 1;
        }
        seat.wallContacting = new Set(touching);
      }
      // bot-bot contacts: horizontal capsule overlap at the true diameter
      const ids = [...poses.keys()].sort((a, b) => a - b);
      const current = new Set<string>();
      for (let i = 0; i < ids.length; i += 1) {
        for (let j = i + 1; j < ids.length; j += 1) {
          const a = poses.get(ids[i]!)!;
          const b = poses.get(ids[j]!)!;
          const key = `${ids[i]}:${ids[j]}`;
          if (Math.hypot(a.x - b.x, a.z - b.z) >= radius * 2) continue;
          if (Math.abs(a.y - b.y) >= loaded.view.pawnHeight) continue;
          current.add(key);
          const first = byId.get(ids[i]!)!;
          const second = byId.get(ids[j]!)!;
          if (!first.botBotContacting.has(key) && !second.botBotContacting.has(key)) {
            first.botBotContacts += 1;
            second.botBotContacts += 1;
          }
        }
      }
      for (const seat of seats) seat.botBotContacting = new Set([...current].filter((key) => key.split(":").includes(String(seat.id))));
    };

    sampler = setInterval(sample, 100);
    const hardLimit = missionStart + timeoutMs + 10_000;
    try {
      await clock.pumpUntil(() => results.size === seats.length, hardLimit, "missions");
    } catch (err) {
      if (clock.now < hardLimit) throw err;
    }
    clearInterval(sampler);
    sampler = undefined;
    sample();

    const rows: BotRow[] = seats.map((seat) => {
      const result = results.get(seat.id);
      const counts = logCounts(seat.logs);
      const directM = Math.hypot(seat.lastPose.x - seat.start[0], seat.lastPose.z - seat.start[1]);
      const finalSelf = seat.session.world.self();
      const finalPlace = finalSelf ? seat.session.world.placeOf(finalSelf)?.id ?? "outside" : seat.place;
      const goalS = result?.code === 0 ? Number(((result.at - missionStart) / 1000).toFixed(3)) : null;
      return {
        id: seat.id,
        code: result?.code ?? 3,
        goalS,
        startPlace: seat.startPlace,
        finalPlace,
        pathM: Number(seat.pathM.toFixed(3)),
        directM: Number(directM.toFixed(3)),
        pathOverDirect: directM > 0.05 ? Number((seat.pathM / directM).toFixed(3)) : null,
        retries: counts.retries,
        replans: counts.replans,
        stuck: counts.stuck,
        stuckOver5s: counts.stuckOver5s,
        stuckMaxS: counts.stuckMaxS,
        wallContacts: seat.wallContacts,
        botBotContacts: seat.botBotContacts,
        placeChanges: seat.placeChanges,
        crossings: seat.crossings,
        backAndForth: seat.backAndForth,
        placeReversals: seat.placeReversals,
        stateResets: counts.stateResets,
        crossingStateResets: counts.crossingStateResets,
        committedReplans: counts.committedReplans,
        typedFailures: counts.typedFailures,
        alternateTargets: counts.alternateTargets,
        navRetries: counts.navRetries,
        maxRetriesPerStep: counts.maxRetriesPerStep,
        stepKeeps: counts.stepKeeps,
        stepAborts: counts.stepAborts,
        stepRetries: counts.stepRetries,
        stepRefuses: counts.stepRefuses,
        crossingReplans: counts.crossingReplans,
        suppressedTriggers: counts.suppressedTriggers,
        demotes: counts.demotes,
        noPlans: counts.noPlans,
        plannerWaits: counts.plannerWaits,
        plannerReapproaches: counts.plannerReapproaches,
        stepClears: counts.stepClears,
        altStarts: counts.altStarts,
        logLines: seat.logs.length,
        lastLog: seat.logs[seat.logs.length - 1] ?? "",
      };
    });

    const simSeconds = Number(((clock.now - missionStart) / 1000).toFixed(3));
    const goals = rows.filter((row) => row.code === 0);
    const goalTimes = goals.map((row) => row.goalS!).filter((value) => Number.isFinite(value));
    const ratios = rows.map((row) => row.pathOverDirect).filter((value): value is number => value !== null);
    const totalPath = rows.reduce((sum, row) => sum + row.pathM, 0);
    const retries = rows.reduce((sum, row) => sum + row.retries, 0);
    const wallContacts = rows.reduce((sum, row) => sum + row.wallContacts, 0);
    const botBotContacts = rows.reduce((sum, row) => sum + row.botBotContacts, 0);
    const crossings = rows.reduce((sum, row) => sum + row.crossings, 0);
    const backAndForth = rows.reduce((sum, row) => sum + row.backAndForth, 0);
    const minutes = simSeconds > 0 ? simSeconds / 60 : 0;
    const firstCross = rows.reduce<number | null>((best, row) => {
      const seat = byId.get(row.id);
      if (seat?.firstCrossS === null || seat?.firstCrossS === undefined) return best;
      return best === null ? seat.firstCrossS : Math.min(best, seat.firstCrossS);
    }, null);
    const lastCross = rows.reduce<number | null>((best, row) => {
      const seat = byId.get(row.id);
      if (seat?.lastCrossS === null || seat?.lastCrossS === undefined) return best;
      return best === null ? seat.lastCrossS : Math.max(best, seat.lastCrossS);
    }, null);
    const throughput = crossings > 0 && firstCross !== null && lastCross !== null && lastCross > firstCross
      ? Number((crossings / (lastCross - firstCross)).toFixed(3))
      : null;
    const failed: Record<string, number> = {};
    for (const row of rows) if (row.code !== 0) failed[String(row.code)] = (failed[String(row.code)] ?? 0) + 1;
    const typedFailures: Record<string, number> = {};
    for (const row of rows) for (const [reason, count] of Object.entries(row.typedFailures)) typedFailures[reason] = (typedFailures[reason] ?? 0) + count;
    const alternateTargets = rows.reduce((sum, row) => sum + row.alternateTargets, 0);
    const navRetries = rows.reduce((sum, row) => sum + row.navRetries, 0);
    const maxRetriesPerStep = rows.reduce((best, row) => Math.max(best, row.maxRetriesPerStep), 0);
    const stepKeeps = rows.reduce((sum, row) => sum + row.stepKeeps, 0);
    const stepAborts = rows.reduce((sum, row) => sum + row.stepAborts, 0);
    const stepRetries = rows.reduce((sum, row) => sum + row.stepRetries, 0);
    const stepRefuses = rows.reduce((sum, row) => sum + row.stepRefuses, 0);
    const crossingReplans = rows.reduce((sum, row) => sum + row.crossingReplans, 0);
    const suppressedTriggers = rows.reduce((sum, row) => sum + row.suppressedTriggers, 0);
    const demotes = rows.reduce((sum, row) => sum + row.demotes, 0);
    const noPlans = rows.reduce((sum, row) => sum + row.noPlans, 0);
    const plannerWaits = rows.reduce((sum, row) => sum + row.plannerWaits, 0);
    const plannerReapproaches = rows.reduce((sum, row) => sum + row.plannerReapproaches, 0);
    const stepClears = rows.reduce((sum, row) => sum + row.stepClears, 0);
    const altStarts = rows.reduce((sum, row) => sum + row.altStarts, 0);

    const scenario = spec.name;
    if (opts.logDir) {
      mkdirSync(opts.logDir, { recursive: true });
      const file = `${opts.logDir}/328-nav-gym-${tree}-${scenario}-${spec.bots}.log`;
      const lines: string[] = [
        `# nav-gym scenario=${scenario} bots=${spec.bots} seed=${seed} tree=${tree} brain=${brain.id} timeout=${timeoutS}s`,
        `# simSeconds=${simSeconds} goalsMet=${goals.length}/${rows.length} wallContacts=${wallContacts} botBotContacts=${botBotContacts} crossings=${crossings}`,
      ];
      for (const seat of seats) {
        lines.push(`## bot ${seat.id} code=${results.get(seat.id)?.code ?? 3} start=${seat.startPlace} final=${seat.session.world.placeOf(seat.session.world.self()!)?.id ?? "?"}`);
        lines.push(...seat.logs);
      }
      lines.push(...hostLogs.slice(0, 200).map((line) => `HOST ${line}`));
      writeFileSync(file, `${lines.join("\n")}\n`);
      logFile = file;
    }

    return {
      scenario: spec.name,
      bots: spec.bots,
      seed,
      tree,
      brainId: brain.id,
      timeoutS,
      simSeconds,
      realMs: Math.round(realPerfNow() - realStart),
      goalsMet: goals.length,
      failed,
      timeToGoalS: {
        mean: goalTimes.length > 0 ? Number((goalTimes.reduce((a, b) => a + b, 0) / goalTimes.length).toFixed(3)) : null,
        max: goalTimes.length > 0 ? Math.max(...goalTimes) : null,
      },
      pathOverDirect: {
        mean: ratios.length > 0 ? Number((ratios.reduce((a, b) => a + b, 0) / ratios.length).toFixed(3)) : null,
        max: ratios.length > 0 ? Math.max(...ratios) : null,
      },
      pathM: Number(totalPath.toFixed(3)),
      retries,
      retriesPer100m: totalPath > 0 ? Number(((retries / totalPath) * 100).toFixed(3)) : null,
      replans: rows.reduce((sum, row) => sum + row.replans, 0),
      stuck: rows.reduce((sum, row) => sum + row.stuck, 0),
      stuckOver5s: rows.reduce((sum, row) => sum + row.stuckOver5s, 0),
      stuckMaxS: rows.reduce((max, row) => Math.max(max, row.stuckMaxS), 0),
      wallContacts,
      botBotContacts,
      wallContactsPerMin: minutes > 0 ? Number((wallContacts / minutes).toFixed(3)) : 0,
      botBotContactsPerMin: minutes > 0 ? Number((botBotContacts / minutes).toFixed(3)) : 0,
      stateResets: rows.reduce((sum, row) => sum + row.stateResets, 0),
      crossingStateResets: rows.reduce((sum, row) => sum + row.crossingStateResets, 0),
      committedReplans: rows.reduce((sum, row) => sum + row.committedReplans, 0),
      crossings,
      backAndForth,
      placeReversals: rows.reduce((sum, row) => sum + row.placeReversals, 0),
      doorThroughputBotPerS: throughput,
      firstCrossS: firstCross === null ? null : Number(firstCross.toFixed(3)),
      lastCrossS: lastCross === null ? null : Number(lastCross.toFixed(3)),
      hostWarnings: hostLogs.length,
      doorGoal: opts.doorGoal ?? "rally",
      typedFailures,
      alternateTargets,
      navRetries,
      maxRetriesPerStep,
      stepKeeps,
      stepAborts,
      stepRetries,
      stepRefuses,
      crossingReplans,
      suppressedTriggers,
      demotes,
      noPlans,
      plannerWaits,
      plannerReapproaches,
      stepClears,
      altStarts,
      botsDetail: rows,
      logFile,
    };
  } finally {
    sampler && clearInterval(sampler);
    for (const seat of seats) {
      try {
        seat.session.close();
      } catch {
        // already closed
      }
    }
    try {
      host?.stop();
    } catch {
      // already stopped
    }
    globalThis.fetch = realFetch;
    if (installed) clock.restore();
    console.log = savedLog;
    console.error = savedError;
  }
}

/** Run the matrix sequentially on one process (the arena load warms after the first). */
export async function runMatrix(specs: readonly ScenarioSpec[], opts: GymOptions = {}): Promise<ScenarioResult[]> {
  const results: ScenarioResult[] = [];
  for (const spec of specs) {
    results.push(await runScenario(spec, opts));
  }
  return results;
}

/** The deterministic part of a result: the golden trace a refactor must preserve. */
export function fingerprint(result: ScenarioResult): Record<string, unknown> {
  const {
    realMs: _realMs,
    logFile: _logFile,
    hostWarnings: _hostWarnings,
    doorGoal: _doorGoal,
    typedFailures: _typedFailures,
    alternateTargets: _alternateTargets,
    navRetries: _navRetries,
    maxRetriesPerStep: _maxRetriesPerStep,
    // R3 observables are stripped from the golden fingerprint so the existing
    // R0/R1/R2 source-tree goldens stay unchanged while the proto rows carry them.
    stepKeeps: _stepKeeps,
    stepAborts: _stepAborts,
    stepRetries: _stepRetries,
    stepRefuses: _stepRefuses,
    crossingReplans: _crossingReplans,
    suppressedTriggers: _suppressedTriggers,
    demotes: _demotes,
    noPlans: _noPlans,
    plannerWaits: _plannerWaits,
    plannerReapproaches: _plannerReapproaches,
    stepClears: _stepClears,
    altStarts: _altStarts,
    stuckOver5s: _stuckOver5s,
    stuckMaxS: _stuckMaxS,
    botsDetail,
    ...rest
  } = result;
  return {
    ...rest,
    botsDetail: botsDetail.map(({ lastLog: _lastLog, stuckOver5s: _botStuckOver5s, stuckMaxS: _botStuckMaxS, ...row }) => row),
  };
}

/** One human line per scenario. */
export function resultLine(result: ScenarioResult): string {
  const failed = Object.entries(result.failed).map(([code, n]) => `c${code}=${n}`).join(",") || "-";
  return [
    `scenario=${result.scenario}`,
    `bots=${result.bots}`,
    `met=${result.goalsMet}/${result.bots}`,
    `failed=${failed}`,
    `ttg=${result.timeToGoalS.mean ?? "-"}/${result.timeToGoalS.max ?? "-"}`,
    `path/direct=${result.pathOverDirect.mean ?? "-"}/${result.pathOverDirect.max ?? "-"}`,
    `retries100m=${result.retriesPer100m ?? "-"}`,
    `replans=${result.replans}`,
    `stuck=${result.stuck}`,
    `stuckOver5s=${result.stuckOver5s}`,
    `stuckMax=${result.stuckMaxS}`,
    `wall/min=${result.wallContactsPerMin}`,
    `botbot/min=${result.botBotContactsPerMin}`,
    `crossings=${result.crossings}`,
    `throughput=${result.doorThroughputBotPerS ?? "-"}`,
    `back/forth=${result.backAndForth}`,
    `resets=${result.stateResets}/${result.crossingStateResets}`,
    `typed=${Object.entries(result.typedFailures).map(([reason, count]) => `${reason}:${count}`).join(",") || "-"}`,
    `alt=${result.alternateTargets}`,
    `navRetries=${result.navRetries}/${result.maxRetriesPerStep}`,
    `stepKeep=${result.stepKeeps}`,
    `stepAbort=${result.stepAborts}`,
    `stepRetry=${result.stepRetries}`,
    `stepRefuse=${result.stepRefuses}`,
    `crossingReplans=${result.crossingReplans}`,
    `hold=${result.suppressedTriggers}`,
    `wallTotal=${result.wallContacts}`,
    `botbotTotal=${result.botBotContacts}`,
    `demote=${result.demotes}`,
    `noPlan=${result.noPlans}`,
    `wait=${result.plannerWaits}`,
    `reapproach=${result.plannerReapproaches}`,
    `clear=${result.stepClears}`,
    `altStarts=${result.altStarts}`,
    `doorGoal=${result.doorGoal}`,
    `sim=${result.simSeconds}s`,
    `real=${result.realMs}ms`,
  ].join(" ");
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function argOf(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

function parseSpecs(argv: readonly string[]): ScenarioSpec[] {
  const scenario = argOf(argv, "scenario");
  const botsArg = argOf(argv, "bots");
  const timeoutArg = argOf(argv, "timeout");
  if (scenario && scenario !== "all") {
    const names = scenario.split(",").filter((name): name is ScenarioName => (SCENARIO_NAMES as readonly string[]).includes(name));
    if (names.length === 0) throw new Error(`nav-gym: unknown scenario ${scenario}`);
    const bots = botsArg ? botsArg.split(",").map(Number) : [8];
    return names.flatMap((name) =>
      bots.map((count) => ({ name, bots: count, timeoutS: timeoutArg ? Number(timeoutArg) : SCENARIO_DEFS[name].timeoutS })),
    );
  }
  if (argv.includes("--baseline")) return [...BASELINE_MATRIX];
  if (argv.includes("--quick")) return [...QUICK_MATRIX];
  return [...DEFAULT_MATRIX];
}

type R3Step = {
  id: string;
  kind: string;
  arg: string;
  moving: boolean;
  started: number;
  tick: () => "running";
  onAbort?: () => void;
  committed?: boolean;
};

type R3Runtime = {
  resolve(input: { id: string; kind: string; arg: string; reason: string; create: () => R3Step | undefined }): {
    status: string;
    step?: R3Step;
    retried?: boolean;
  };
  failed(step: R3Step): string;
  stuck(step: R3Step): string;
  suppress(reason: string): boolean;
  done(step: R3Step): void;
  abort(reason: string): void;
};

/**
 * R3 — the deterministic runtime self-check (no arena, no host): the same-target keep, the
 * target-change cancel, the committed-crossing protection, the one retry, the abort hook and
 * the done lifecycle. It prints the runtime's own STEP lines as the evidence.
 * @post Every rule prints `RUNTIME check <name> ok=1`; exit 1 on a failed rule.
 */
export async function runRuntimeCheck(): Promise<{ ok: boolean }> {
  // Tree-agnostic: brain.ts exists in both trees; under `--tree proto` the probe hook
  // redirects it to the fork, whose brain re-exports the R3 factory. `src` has no R3 yet.
  const mod = (await import("../src/brain.ts")) as unknown as {
    createStepRuntime?: (options: { log: (line: string) => void }) => R3Runtime;
  };
  if (typeof mod.createStepRuntime !== "function") {
    console.log("RUNTIME check unavailable ok=0 reason=no-r3-runtime-in-this-tree");
    return { ok: false };
  }
  const createStepRuntime = mod.createStepRuntime;
  let failed = 0;
  const check = (name: string, ok: boolean, detail: string): void => {
    if (!ok) failed += 1;
    console.log(`RUNTIME check ${name} ok=${ok ? 1 : 0} ${detail}`);
  };
  const mk = (id: string, kind: string, arg: string, aborts?: string[]): R3Step => ({
    id,
    kind,
    arg,
    moving: true,
    started: 0,
    tick: () => "running",
    onAbort: () => { aborts?.push(id); },
  });
  const make = (log: string[]): R3Runtime => createStepRuntime({ log: (line) => { log.push(line); console.log(line); } });
  const stepLines = (lines: readonly string[], prefix: string): string => lines.filter((line) => line.startsWith(prefix)).join(" | ") || "-";

  // 1. Same action/target across a safety replan: the same instance survives (no new start).
  {
    const lines: string[] = [];
    const rt = make(lines);
    let creates = 0;
    const id = "standAt:point:1,0,1";
    const create = (): R3Step => { creates += 1; return mk(id, "standAt", "point:1,0,1"); };
    const first = rt.resolve({ id, kind: "standAt", arg: "point:1,0,1", reason: "initial", create });
    const second = rt.resolve({ id, kind: "standAt", arg: "point:1,0,1", reason: "safety", create });
    check("same-target-kept", first.status === "created" && second.status === "kept" && second.step === first.step && creates === 1,
      `creates=${creates} keep=${stepLines(lines, "STEP keep")}`);
  }

  // 2. A safety replan that changes the goal: the old step is cancelled and the new one created.
  {
    const lines: string[] = [];
    const aborts: string[] = [];
    const rt = make(lines);
    rt.resolve({ id: "standAt:point:1,0,1", kind: "standAt", arg: "point:1,0,1", reason: "initial", create: () => mk("standAt:point:1,0,1", "standAt", "point:1,0,1", aborts) });
    const moved = rt.resolve({ id: "seekHealth:crate-a", kind: "seekHealth", arg: "crate-a", reason: "safety", create: () => mk("seekHealth:crate-a", "seekHealth", "crate-a", aborts) });
    check("target-change-cancelled", moved.status === "created" && aborts.includes("standAt:point:1,0,1") && lines.some((line) => line.includes("STEP abort") && line.includes("reason=target")),
      `aborts=${aborts.join(",")} abort=${stepLines(lines, "STEP abort")}`);
  }

  // 3. A committed crossing survives safety/threat/door/pickup replans that change the goal.
  {
    const lines: string[] = [];
    const aborts: string[] = [];
    let creates = 0;
    const rt = make(lines);
    const cp = rt.resolve({ id: "crossPortal:door:outside", kind: "crossPortal", arg: "door:outside", reason: "initial", create: () => { creates += 1; return mk("crossPortal:door:outside", "crossPortal", "door:outside", aborts); } });
    const kept: string[] = [];
    for (const reason of ["safety", "threat", "door", "pickup"]) {
      const k = rt.resolve({ id: "seekHealth:crate-a", kind: "seekHealth", arg: "crate-a", reason, create: () => mk("seekHealth:crate-a", "seekHealth", "crate-a", aborts) });
      if (k.status === "kept" && k.step === cp.step) kept.push(reason);
    }
    check("committed-protected", cp.status === "created" && kept.length === 4 && aborts.length === 0 && creates === 1,
      `reasons=${kept.join(",")} aborts=${aborts.join(",")}`);
  }

  // 4. A non-protected target change cancels a committed crossing through its abort hook (the token release).
  {
    const lines: string[] = [];
    const aborts: string[] = [];
    const rt = make(lines);
    rt.resolve({ id: "crossPortal:door:outside", kind: "crossPortal", arg: "door:outside", reason: "initial", create: () => mk("crossPortal:door:outside", "crossPortal", "door:outside", aborts) });
    const goal = rt.resolve({ id: "goTo:outside", kind: "goTo", arg: "outside", reason: "plan", create: () => mk("goTo:outside", "goTo", "outside", aborts) });
    check("committed-abort-hook", goal.status === "created" && aborts.includes("crossPortal:door:outside") && lines.some((line) => line.includes("STEP abort") && line.includes("reason=committed")),
      `aborts=${aborts.join(",")} abort=${stepLines(lines, "STEP abort")}`);
  }

  // 5. The failed step gets one retry; the second failure refuses the same action/target.
  {
    const lines: string[] = [];
    const rt = make(lines);
    let creates = 0;
    const id = "goTo:placeA";
    const create = (): R3Step => { creates += 1; return mk(id, "goTo", "placeA"); };
    const first = rt.resolve({ id, kind: "goTo", arg: "placeA", reason: "initial", create });
    const r1 = first.step === undefined ? "none" : rt.failed(first.step);
    const retried = rt.resolve({ id, kind: "goTo", arg: "placeA", reason: "failed", create });
    const r2 = retried.step === undefined ? "none" : rt.failed(retried.step);
    const refused = rt.resolve({ id, kind: "goTo", arg: "placeA", reason: "failed", create });
    const other = rt.resolve({ id: "goTo:placeB", kind: "goTo", arg: "placeB", reason: "failed", create: () => mk("goTo:placeB", "goTo", "placeB") });
    check("one-retry", r1 === "retry" && retried.status === "created" && retried.retried === true && r2 === "exhausted" && refused.status === "exhausted" && other.status === "created" && creates === 2,
      `creates=${creates} first=${r1} retried=${retried.status} second=${r2} refuse=${refused.status} other=${other.status}`);
  }

  // 6. The mission end aborts the active step through its hook; done frees the entry for a fresh step.
  {
    const lines: string[] = [];
    const aborts: string[] = [];
    const rt = make(lines);
    rt.resolve({ id: "crossPortal:door:outside", kind: "crossPortal", arg: "door:outside", reason: "initial", create: () => mk("crossPortal:door:outside", "crossPortal", "door:outside", aborts) });
    rt.abort("mission-end");
    check("abort-hook", aborts.includes("crossPortal:door:outside") && lines.some((line) => line.includes("STEP abort") && line.includes("reason=mission-end")),
      `aborts=${aborts.join(",")} abort=${stepLines(lines, "STEP abort")}`);
  }
  {
    const lines: string[] = [];
    const rt = make(lines);
    let creates = 0;
    const id = "goTo:placeA";
    const create = (): R3Step => { creates += 1; return mk(id, "goTo", "placeA"); };
    const first = rt.resolve({ id, kind: "goTo", arg: "placeA", reason: "initial", create });
    if (first.step !== undefined) rt.done(first.step);
    const again = rt.resolve({ id, kind: "goTo", arg: "placeA", reason: "safety", create });
    check("done-frees-entry", again.status === "created" && creates === 2, `creates=${creates} status=${again.status}`);
  }

  // 7. R3b: stuck shares the failed one-retry budget; the second stuck exhausts/refuses.
  {
    const lines: string[] = [];
    const rt = make(lines);
    let creates = 0;
    const id = "goTo:placeA";
    const create = (): R3Step => { creates += 1; return mk(id, "goTo", "placeA"); };
    const first = rt.resolve({ id, kind: "goTo", arg: "placeA", reason: "initial", create });
    const r1 = first.step === undefined ? "none" : rt.stuck(first.step);
    const retried = rt.resolve({ id, kind: "goTo", arg: "placeA", reason: "stuck", create });
    const r2 = retried.step === undefined ? "none" : rt.stuck(retried.step);
    const refused = rt.resolve({ id, kind: "goTo", arg: "placeA", reason: "stuck", create });
    check("stuck-one-retry", r1 === "retry" && retried.status === "created" && retried.retried === true && r2 === "exhausted" && refused.status === "exhausted" && creates === 2,
      `creates=${creates} first=${r1} retried=${retried.status} second=${r2} refuse=${refused.status}`);
  }

  // 8. R3b: the failed retry and the stuck retry share one budget (a failed then a stuck exhausts).
  {
    const lines: string[] = [];
    const rt = make(lines);
    let creates = 0;
    const id = "goTo:placeA";
    const create = (): R3Step => { creates += 1; return mk(id, "goTo", "placeA"); };
    const first = rt.resolve({ id, kind: "goTo", arg: "placeA", reason: "initial", create });
    const r1 = first.step === undefined ? "none" : rt.failed(first.step);
    const retried = rt.resolve({ id, kind: "goTo", arg: "placeA", reason: "failed", create });
    const r2 = retried.step === undefined ? "none" : rt.stuck(retried.step);
    check("stuck-shares-failed-budget", r1 === "retry" && retried.status === "created" && r2 === "exhausted" && creates === 2,
      `first=${r1} retried=${retried.status} next=${r2}`);
  }

  // 9. R3b: the committed crossing suppresses the four protected triggers (STEP hold), not a
  // non-protected reason or a non-crossing step.
  {
    const lines: string[] = [];
    const aborts: string[] = [];
    const rt = make(lines);
    const cp = rt.resolve({ id: "crossPortal:door:outside", kind: "crossPortal", arg: "door:outside", reason: "initial", create: () => mk("crossPortal:door:outside", "crossPortal", "door:outside", aborts) });
    const held: string[] = [];
    for (const reason of ["safety", "threat", "door", "pickup"]) {
      if (rt.suppress(reason)) held.push(reason);
    }
    const nonProtected = rt.suppress("plan");
    const rt2 = make([]);
    rt2.resolve({ id: "standAt:point:1,0,1", kind: "standAt", arg: "point:1,0,1", reason: "initial", create: () => mk("standAt:point:1,0,1", "standAt", "point:1,0,1") });
    const nonCrossing = rt2.suppress("safety");
    check("committed-suppressed", cp.status === "created" && held.length === 4 && nonProtected === false && nonCrossing === false && aborts.length === 0 && lines.some((line) => line.includes("STEP hold") && line.includes("reason=safety") && line.includes("committed=1")),
      `held=${held.join(",")} nonProtected=${nonProtected} nonCrossing=${nonCrossing} holds=${stepLines(lines, "STEP hold")}`);
  }

  // 10. R3d: the first action/target exhausts (its one retry spent); the planner chooses a
  // distinct alternative action/target; the exhausted first action persists and is not re-created.
  {
    const lines: string[] = [];
    const rt = make(lines);
    let creates = 0;
    const firstId = "standAt:point:1,0,1";
    const altId = "standAlt:point:1,0,1";
    const createFirst = (): R3Step => { creates += 1; return mk(firstId, "standAt", "point:1,0,1"); };
    const createAlt = (): R3Step => { creates += 1; return mk(altId, "standAlt", "point:1,0,1"); };
    const a1 = rt.resolve({ id: firstId, kind: "standAt", arg: "point:1,0,1", reason: "initial", create: createFirst });
    if (a1.step !== undefined) rt.failed(a1.step);
    const a2 = rt.resolve({ id: firstId, kind: "standAt", arg: "point:1,0,1", reason: "failed", create: createFirst });
    if (a2.step !== undefined) rt.failed(a2.step);
    const a3 = rt.resolve({ id: firstId, kind: "standAt", arg: "point:1,0,1", reason: "failed", create: createFirst });
    const alt = rt.resolve({ id: altId, kind: "standAlt", arg: "point:1,0,1", reason: "exhausted", create: createAlt });
    const a4 = rt.resolve({ id: firstId, kind: "standAt", arg: "point:1,0,1", reason: "exhausted", create: createFirst });
    check("alternative-choice", a3.status === "exhausted" && alt.status === "created" && a4.status === "exhausted" && creates === 3,
      `first=${a3.status} alt=${alt.status} firstAgain=${a4.status} creates=${creates}`);
  }
  return { ok: failed === 0 };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--help")) {
    console.log("usage: nav-gym.ts [--scenario name|all] [--bots 2,4,8,16] [--timeout s] [--seed n] [--brain path] [--baseline] [--quick] [--door-goal rally|place] [--out file] [--logdir dir] [--verbose] [--runtime-check]");
    return;
  }
  if (argv.includes("--runtime-check")) {
    const { ok } = await runRuntimeCheck();
    if (!ok) process.exitCode = 1;
    return;
  }
  const specs = parseSpecs(argv);
  const out = argOf(argv, "out") ?? "plan/dsh-tasks/logs/328-baseline.json";
  const logDir = argOf(argv, "logdir") ?? "plan/dsh-tasks/logs";
  console.log(`nav-gym tree=${process.env.BOT_CLIENT_TREE === "proto" ? "proto" : "src"} seed=${argOf(argv, "seed") ?? DEFAULT_SEED} scenarios=${specs.length}`);
  const results = await runMatrix(specs, {
    seed: argOf(argv, "seed") ? Number(argOf(argv, "seed")) : DEFAULT_SEED,
    brainPath: argOf(argv, "brain") ?? "brains/soldier-default.json",
    logDir,
    verbose: argv.includes("--verbose"),
    doorGoal: argOf(argv, "door-goal") === "place" ? "place" : "rally",
  });
  for (const result of results) console.log(resultLine(result));
  const table = results.map((result) => ({
    scenario: result.scenario,
    bots: result.bots,
    goalsMet: result.goalsMet,
    timeToGoalMeanS: result.timeToGoalS.mean,
    timeToGoalMaxS: result.timeToGoalS.max,
    pathOverDirectMean: result.pathOverDirect.mean,
    retriesPer100m: result.retriesPer100m,
    collisionsPerMin: Number(((result.wallContacts + result.botBotContacts) / Math.max(result.simSeconds / 60, 1e-9)).toFixed(3)),
    botWallPerMin: result.wallContactsPerMin,
    botBotPerMin: result.botBotContactsPerMin,
    stuck: result.stuck,
    stuckOver5s: result.stuckOver5s,
    stuckMaxS: result.stuckMaxS,
    replans: result.replans,
    doorThroughput: result.doorThroughputBotPerS,
    stateResets: result.stateResets,
    crossings: result.crossings,
    backAndForth: result.backAndForth,
    stepKeeps: result.stepKeeps,
    stepAborts: result.stepAborts,
    stepRetries: result.stepRetries,
    stepRefuses: result.stepRefuses,
    crossingReplans: result.crossingReplans,
    suppressedTriggers: result.suppressedTriggers,
    demotes: result.demotes,
    noPlans: result.noPlans,
    plannerWaits: result.plannerWaits,
    plannerReapproaches: result.plannerReapproaches,
    stepClears: result.stepClears,
    altStarts: result.altStarts,
    simSeconds: result.simSeconds,
  }));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(
    out,
    `${JSON.stringify({
      task: "328",
      kind: "navigation-gym-baseline",
      tree: process.env.BOT_CLIENT_TREE === "proto" ? "proto" : "src",
      seed: argOf(argv, "seed") ? Number(argOf(argv, "seed")) : DEFAULT_SEED,
      generatedAt: new Date().toISOString(),
      matrix: specs,
      table,
      results,
    }, null, 2)}\n`,
  );
  console.log(`nav-gym wrote ${out}`);
}

const invokedDirectly = process.argv[1] !== undefined && /nav-gym\.(?:ts|mjs|js)$/.test(process.argv[1]);
if (invokedDirectly) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    process.exitCode = 1;
  });
}
