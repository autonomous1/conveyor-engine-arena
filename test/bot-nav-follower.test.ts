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
  follower.step(moving, [], 2);
  assert.match(followerTrace(11), /rem=1\.14 scale=0\.88/, followerTrace(11));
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
