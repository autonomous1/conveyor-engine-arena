// Task 351 — the R2 follower/velocity book/doctrine.nav schema migration. The
// R2d proto's follower is the spec; this test pins the bot-local follower, the
// fixed-tick book, the shared-safety/ORCA summary and the doctrine.nav defaults/
// genes. It fails on the R1 base because the R2 follower modules are not in src.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DEFAULT_DOCTRINE } from "../packages/bot-client/src/brain-json.ts";
import { GENE_SPECS } from "../packages/bot-client/src/brain-genome.ts";
import {
  createBotFollower,
  NEIGHBOR_DIST_M,
  PORTAL_SPEED_SCALE,
  PORTAL_ZONE_M,
  STUCK_TICKS,
  TIME_HORIZON_S,
} from "../packages/bot-client/src/nav/follow.ts";
import { createVelocityBook, TELEPORT_M } from "../packages/bot-client/src/nav/velocity.ts";
import { loadArena } from "../src/server/world-loader.ts";
import { createNavCache } from "../src/shared/nav/legs.ts";
import { placeAt } from "../src/shared/scene-graph.ts";
import { createNavigator, type NavState } from "../packages/bot-client/src/nav/service.ts";
import type { BotSession } from "../packages/bot-client/src/connection.ts";
import type { Grid } from "../src/shared/nav/grid.ts";

function flatGrid(): Grid {
  return {
    minX: 0,
    minZ: 0,
    cell: 0.25,
    w: 80,
    h: 80,
    floor: new Float32Array(80 * 80),
    blocked: new Uint8Array(80 * 80),
  };
}

const POSE = { x: 0, y: 0, z: 0, vx: 0, vz: 0, yaw: 0 };

test("bot_follower_velocity_book_is_fixed_tick_and_rejects_a_teleport", () => {
  const book = createVelocityBook();
  book.observe(0, { id: 1, x: 0, z: 0 }, []);
  book.observe(1, { id: 1, x: 0.5, z: 0 }, []);
  assert.deepEqual(book.velocityOf(1), { x: 0.5, z: 0 });
  assert.equal(book.ticks, 2);
  // A pose jump over TELEPORT_M is rejected for that tick and counted.
  book.observe(2, { id: 1, x: 0.5 + TELEPORT_M + 0.5, z: 0 }, []);
  assert.equal(book.jumps, 1);
  assert.deepEqual(book.velocityOf(1), { x: 0, z: 0 });
  book.observe(3, { id: 1, x: 0.5 + TELEPORT_M + 0.5, z: 0.25 }, []);
  assert.deepEqual(book.velocityOf(1), { x: 0, z: 0.25 });
});

test("bot_follower_doctrine_nav_defaults_and_genes", () => {
  assert.deepEqual(DEFAULT_DOCTRINE.nav, {
    neighborDistM: NEIGHBOR_DIST_M,
    timeHorizonS: TIME_HORIZON_S,
    portalZoneM: PORTAL_ZONE_M,
    portalSpeedScale: PORTAL_SPEED_SCALE,
    stuckTicks: STUCK_TICKS,
    creepFloor: 0.08,
  });
  assert.deepEqual(
    [NEIGHBOR_DIST_M, TIME_HORIZON_S, PORTAL_ZONE_M, PORTAL_SPEED_SCALE, STUCK_TICKS, DEFAULT_DOCTRINE.nav.creepFloor],
    [3, 2, 2.5, 0.7, 40, 0.08],
  );
  const bounds: Record<string, [number, number, number]> = {
    "doctrine.nav.neighborDistM": [0.5, 5, 0.25],
    "doctrine.nav.timeHorizonS": [0.2, 3, 0.1],
    "doctrine.nav.portalZoneM": [0.5, 4, 0.1],
    "doctrine.nav.portalSpeedScale": [0.2, 1, 0.05],
    "doctrine.nav.stuckTicks": [10, 80, 5],
    "doctrine.nav.creepFloor": [0.02, 0.2, 0.02],
  };
  const config = JSON.parse(readFileSync("brains/brain-search.json", "utf8")) as {
    genes: Array<{ path: string; min: number; max: number; step: number }>;
  };
  for (const [path, [min, max, step]] of Object.entries(bounds)) {
    const spec = GENE_SPECS.find((gene) => gene.path === path);
    assert.ok(spec, `the gene ${path} is in GENE_SPECS`);
    assert.deepEqual([spec.min, spec.max, spec.step], [min, max, step]);
    const gene = config.genes.find((row) => row.path === path);
    assert.ok(gene, `the gene ${path} is in brain-search.json`);
    assert.deepEqual([gene.min, gene.max, gene.step], [min, max, step]);
  }
});

test("bot_follower_runs_the_orca_with_the_shared_safety_and_logs_the_params", () => {
  const logs: string[] = [];
  const follower = createBotFollower(
    [
      [0, 0, 0],
      [10, 0, 0],
    ],
    flatGrid(),
    {
      selfId: 1,
      log: (line) => {
        logs.push(line);
      },
      neighborDistM: 2.5,
      timeHorizonS: 1.5,
      portalZoneM: 1.2,
      portalSpeedScale: 0.5,
      stuckTicks: 30,
    },
  );
  // 40 ticks with a fixed pose trips the bounded ORCA summary (the default
  // STUCK_TICKS modulo) and exercises the shared-safety/ORCA step.
  for (let tick = 1; tick <= STUCK_TICKS; tick += 1) {
    const step = follower.step(POSE, [], tick);
    assert.ok(Number.isFinite(step.input.moveX) && Number.isFinite(step.input.moveZ));
  }
  const summary = logs.find((line) => line.startsWith("ORCA "));
  assert.ok(summary, "the follower logs the bounded ORCA summary");
  assert.ok(summary!.includes("params=nD=2.5/tH=1.5/pZ=1.2/pS=0.5/sT=30"), summary);
  assert.ok(summary!.includes("lp3="), "the full-ORCA fallback is in the summary");
});

test("bot_follower_shared_safety_yields_the_higher_id", () => {
  const path: Array<[number, number, number]> = [
    [0, 0, 0],
    [10, 0, 0],
  ];
  const lower = createBotFollower(path, flatGrid(), { selfId: 1 });
  const higher = createBotFollower(path, flatGrid(), { selfId: 2 });
  const peer = { x: 0.6, z: 0.05, radius: 0.45 };
  const a = lower.step(POSE, [{ ...peer, id: 2 }], 1);
  const b = higher.step(POSE, [{ ...peer, id: 1 }], 1);
  assert.ok(Number.isFinite(a.input.moveX) && Number.isFinite(b.input.moveX));
  // The higher id yields: its forward command is no greater than the lower's.
  assert.ok(b.input.moveX <= a.input.moveX + 1e-9, `lower=${a.input.moveX} higher=${b.input.moveX}`);
});

/** The 393 follower trace (the global symbol store, keyed by the self id). */
function followerTrace(selfId: number): string {
  const store = (globalThis as unknown as Record<symbol, Map<number, string> | undefined>)[
    Symbol.for("ce.bot.followerTrace")
  ];
  return store?.get(selfId) ?? "";
}

test("the 470 A creep floor moves the 0.30 m at-rest wedge", () => {
  const dir = { x: Math.SQRT1_2, z: Math.SQRT1_2 };
  const start = { x: 5, y: 0, z: 5, vx: 0, vz: 0, yaw: 0 };
  const goal = { x: start.x + 0.30 * dir.x, y: 0, z: start.z + 0.30 * dir.z };
  const path: Array<[number, number, number]> = [
    [start.x, 0, start.z],
    [goal.x, 0, goal.z],
  ];
  const base = { radius: 0.4, height: 1.8, boxes: [], clearance: 0.06, selfId: 10, brakeMarginM: 0.5 };
  const withFloor = createBotFollower(path, flatGrid(), { ...base, creepFloor: 0.08 });
  const moved = withFloor.step(start, [], 1);
  assert.ok(
    Math.hypot(moved.input.moveX, moved.input.moveZ) > 0,
    "the creep floor must move the 0.30 m at-rest wedge",
  );
  assert.ok(Math.abs(moved.rem - 0.30) < 0.01, `the 476 rem is ${moved.rem}`);
  assert.ok(Math.abs(moved.scale - 0.08) < 0.01, `the 476 scale is ${moved.scale}`);
  assert.match(followerTrace(10), /rem=0\.30 scale=0\.08/, followerTrace(10));
  const defaultFloor = createBotFollower(path, flatGrid(), base);
  const defaultStep = defaultFloor.step(start, [], 1);
  assert.ok(
    Math.hypot(defaultStep.input.moveX, defaultStep.input.moveZ) > 0,
    "the default creep floor is 0.08, not 0",
  );
  const noFloor = createBotFollower(path, flatGrid(), { ...base, creepFloor: 0 });
  const dead = noFloor.step(start, [], 1);
  assert.equal(dead.input.moveX, 0, "the dead zone is the 409 brake, not a missing follower");
  assert.equal(dead.input.moveZ, 0, "the dead zone is the 409 brake, not a missing follower");
});

test("the 409 approach at 1.14 m keeps scale 0.88 above the creep floor", () => {
  const dir = { x: Math.SQRT1_2, z: Math.SQRT1_2 };
  const start = { x: 5, y: 0, z: 5, vx: 0, vz: 0, yaw: 0 };
  const goal = { x: start.x + 1.19 * dir.x, y: 0, z: start.z + 1.19 * dir.z };
  const follower = createBotFollower(
    [
      [start.x, 0, start.z],
      [goal.x, 0, goal.z],
    ],
    flatGrid(),
    { radius: 0.4, height: 1.8, boxes: [], clearance: 0.06, selfId: 11, brakeMarginM: 0.5 },
  );
  follower.step(start, [], 1);
  const moving = { ...start, x: start.x + 0.05 * dir.x, z: start.z + 0.05 * dir.z };
  const step = follower.step(moving, [], 2);
  assert.match(followerTrace(11), /rem=1\.14 scale=0\.88/, followerTrace(11));
  assert.ok(Math.abs(step.rem - 1.14) < 0.01, `the 476 rem is ${step.rem}`);
  assert.ok(Math.abs(step.scale - 0.88) < 0.01, `the 476 scale is ${step.scale}`);
});

test("the creep floor does not apply inside the ARRIVE_XZ arrival", () => {
  const dir = { x: Math.SQRT1_2, z: Math.SQRT1_2 };
  const start = { x: 5, y: 0, z: 5, vx: 0, vz: 0, yaw: 0 };
  const goal = { x: start.x + 0.15 * dir.x, y: 0, z: start.z + 0.15 * dir.z };
  const follower = createBotFollower(
    [
      [start.x, 0, start.z],
      [goal.x, 0, goal.z],
    ],
    flatGrid(),
    { radius: 0.4, height: 1.8, boxes: [], clearance: 0.06, selfId: 12, brakeMarginM: 0.5, creepFloor: 0.08 },
  );
  const step = follower.step(start, [], 1);
  assert.equal(step.input.moveX, 0, "the creep floor must not move the pawn inside ARRIVE_XZ");
  assert.equal(step.input.moveZ, 0, "the creep floor must not move the pawn inside ARRIVE_XZ");
});

const arena = loadArena();
const arenaGraph = arena.sceneGraph!;

/** A real-arena navigator around a static pawn (the pickup step's 475/476 fixtures). */
function pickupContext(
  pose: { x: number; y: number; z: number; vx: number; vz: number; yaw: number },
  pickupIds?: string[],
) {
  const logs: string[] = [];
  const sends: Array<{ moveX: number; moveZ: number; yaw: number }> = [];
  const world = {
    aabbs: arena.view.aabbs,
    pawnRadius: arena.view.pawnRadius,
    pawnHeight: arena.view.pawnHeight,
    self: () => ({ id: 1, ...pose }),
    others: () => [],
    cabs: () => [],
    door: (id: string) => arena.view.doors.find((door) => door.id === id),
    doors: () => arena.view.doors,
    doorBody: (id: string) => arena.view.doors.find((door) => door.id === id),
    pickups: () => pickupIds ?? arena.view.pickups.map((item) => item.id),
    pickupPlacements: () => arena.view.pickups,
    keys: () => [],
    weapon: () => "",
    ammo: () => 0,
    scope: () => ["scene-graph"],
    spatialDag: () => undefined,
    sceneGraph: () => arenaGraph,
    sceneGraphHash: () => "real",
    regions: () => arena.regions,
    placeOf: (pos: { x: number; y: number; z: number }) => {
      const place = placeAt(arenaGraph, pos.x, pos.y, pos.z);
      return { id: place.id, kind: place.kind };
    },
    health: () => ({ hp: 100, dead: false }),
    healthOf: () => ({ hp: 100, dead: false }),
    playerIds: () => new Set([1]),
    teamOf: () => undefined,
    claims: () => new Map(),
    claimsSupported: () => false,
  };
  const session = {
    spectate: false,
    close() {},
    input: { sendInput() {}, use: () => false, fire: () => false, grenade: () => false, resetSeq() {}, callElevator() {} },
    claims: { acquire() {}, release() {} },
    messages: { say: () => true },
    world,
  } as unknown as BotSession;
  const state: NavState = {
    session,
    doctrine: DEFAULT_DOCTRINE,
    clock: () => 0,
    log: (line: string) => logs.push(line),
    send: (input) => sends.push(input),
    here: () => placeAt(arenaGraph, pose.x, pose.y, pose.z).id,
    gate: () => "open",
    cache: createNavCache(),
    stand: undefined,
  };
  return { logs, sends, state };
}

test("the 476 pickup keeps the follower input while touching (the 475 diagnostics)", () => {
  // The 475 seat-4 tall-weapon pose: touching the item's box edge, 1.96 m from
  // the safe stand. A bare touching must not stop the follower or start the wait.
  const pose = { x: -25.61, y: 0, z: 28.0, vx: 0, vz: 0, yaw: 0 };
  const { logs, sends, state } = pickupContext(pose);
  const step = createNavigator(state).navigate({ kind: "pickup", pickupId: "alien-weapon-1-2", movement: "pickup" }, pose);
  assert.ok(step, "the pickup step was not created");
  assert.equal(step.tick(pose, 0, 1000), "running");
  assert.equal(step.tick(pose, 1, 3100), "running", "a bare touching must not stop/start the wait-timeout");
  assert.ok(
    Math.hypot(sends.at(-1)!.moveX, sends.at(-1)!.moveZ) > 0,
    "the follower input must continue while touching",
  );
  const text = logs.join("\n");
  assert.match(text, /pickup: safe stand .*cands=\d+/, text);
  assert.match(text, /pickup: plan .*points=\d+/, text);
  assert.match(text, /WALKPLAN kind=/, text);
  assert.match(text, /pickup: tick .*rem=\d+\.\d+ scale=\d+\.\d+/, text);
});

test("the 476 pickup settles only when the follower is arrived", () => {
  const pose = { x: -25.78, y: 0, z: 26.04, vx: 0, vz: 0, yaw: 0 };
  const taken = arena.view.pickups.map((item) => item.id).filter((id) => id !== "alien-weapon-1-2");
  const { logs, state } = pickupContext(pose, taken);
  const step = createNavigator(state).navigate({ kind: "pickup", pickupId: "alien-weapon-1-2", movement: "pickup" }, pose);
  assert.ok(step, "the pickup step was not created");
  let status = "running";
  for (let tick = 0; tick < 8; tick += 1) status = step.tick(pose, tick, 1000 + tick * 50);
  assert.equal(status, "done", `the arrived pickup did not settle\n${logs.join("\n")}`);
  assert.match(logs.join("\n"), /pickup: settled .*rem=\d+\.\d+ scale=\d+\.\d+/);
});
