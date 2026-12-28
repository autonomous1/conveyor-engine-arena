// Task 487 — the 486 proto grid export removal. The bot brain no longer exposes
// the occupancy-grid helpers; the point walk/AABB helpers remain. The fail-first
// on 5b94347 is the removed surface still being present and planPointDag absent.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as brain from "../packages/bot-client/src/brain.ts";
import { createBotFollower } from "../packages/bot-client/src/nav/follow.ts";
import { loadArena } from "../src/server/world-loader.ts";
import type { BotSession } from "../packages/bot-client/src/connection.ts";

const REMOVED = ["APPROACH_GRID_CELL", "WALK_GRID_CELL", "gridFor", "nearestFreeCell", "walkCell"] as const;

test("the bot grid exports are removed from the brain surface", () => {
  const surface = brain as unknown as Record<string, unknown>;
  for (const name of REMOVED) {
    assert.equal(surface[name], undefined, `${name} must not be exported by brain.ts`);
  }
  assert.equal(typeof brain.WALK_CLEARANCE, "number");
});

test("the walk type no longer carries a grid", () => {
  const types = readFileSync("packages/bot-client/src/nav/types.ts", "utf8");
  assert.doesNotMatch(types, /\bgrid\s*:\s*Grid\b/);
  assert.doesNotMatch(types, /from "\.\.\/\.\.\/\.\.\/\.\.\/src\/shared\/nav\/grid\.js"/);
});

test("createBotFollower takes only the path and options (no grid argument)", () => {
  assert.equal(createBotFollower.length, 1);
  const follower = createBotFollower([[0, 0, 0], [5, 0, 0]], { selfId: 1, boxes: [] });
  const step = follower.step({ x: 0, y: 0, z: 0, vx: 0, vz: 0, yaw: 0 }, [], 1);
  assert.ok(Number.isFinite(step.input.moveX) && Number.isFinite(step.input.moveZ));
});

const arena = loadArena();
const graph = arena.sceneGraph!;
const dag = arena.spatialDag!;
const FROM = { x: -35.46, y: 0, z: -32.87 };
const TO = { x: -14.67, y: 0, z: 29.32 };

type TestBox = { id: number; minX: number; maxX: number; minY: number; maxY: number; minZ: number; maxZ: number; source?: string };

/** A synthetic session over the real arena graph/DAG: only the DAG and boxes matter to the planner. */
function session(aabbs: TestBox[] = []): BotSession {
  return {
    world: {
      spatialDag: () => dag,
      aabbs,
      doors: () => [],
      doorBody: () => undefined,
      cabs: () => [],
      pawnRadius: arena.view.pawnRadius,
      pawnHeight: arena.view.pawnHeight,
    },
  } as unknown as BotSession;
}

test("planPointDag is exported and walks the DAG macro path", async () => {
  const move = (await import("../packages/bot-client/src/nav/move.ts")) as Record<string, unknown>;
  assert.equal(typeof move.planPointDag, "function", "planPointDag must be exported from nav/move.ts");
  const planPointDag = move.planPointDag as (
    session: BotSession,
    graph: NonNullable<typeof graph>,
    from: { x: number; y: number; z: number },
    to: { x: number; y: number; z: number },
    gate: () => "open",
    opts?: { trace?: (line: string) => void },
  ) => { ok: true; points: Array<[number, number, number]>; placeId: string } | { ok: false; reason: string };
  const lines: string[] = [];
  const plan = planPointDag(session(), graph, FROM, TO, () => "open", { trace: (line) => lines.push(line) });
  assert.equal(plan.ok, true, plan.ok ? "" : plan.reason);
  assert.equal(plan.placeId, "outside");
  assert.deepEqual(plan.points[0], [FROM.x, FROM.y, FROM.z]);
  assert.deepEqual(plan.points.at(-1), [TO.x, TO.y, TO.z]);
  assert.ok(
    lines.some((line) => line.startsWith("DAGPATH start=brutalist-building-1-cbake-0.floor-1.hall goal=outside")),
    `the DAG path evidence must name both nodes: ${lines.join(" | ")}`,
  );
});

test("planPointDag refuses a blocked start as start-blocked", async () => {
  const move = (await import("../packages/bot-client/src/nav/move.ts")) as Record<string, unknown>;
  const planPointDag = move.planPointDag as (
    session: BotSession,
    graph: NonNullable<typeof graph>,
    from: { x: number; y: number; z: number },
    to: { x: number; y: number; z: number },
    gate: () => "open",
    opts?: { trace?: (line: string) => void },
  ) => { ok: true; points: Array<[number, number, number]>; placeId: string } | { ok: false; reason: string };
  const startWall: TestBox = {
    id: 1,
    minX: FROM.x - 0.5,
    maxX: FROM.x + 0.5,
    minY: 0,
    maxY: 2,
    minZ: FROM.z - 0.5,
    maxZ: FROM.z + 0.5,
    source: "wall",
  };
  const lines: string[] = [];
  const plan = planPointDag(session([startWall]), graph, FROM, TO, () => "open", { trace: (line) => lines.push(line) });
  assert.equal(plan.ok, false);
  assert.equal(plan.ok ? "ok" : plan.reason, "start-blocked");
  assert.ok(lines.some((line) => line.startsWith("DAGPATH start=blocked")), lines.join(" | "));
});

test("planPointDag snaps a blocked target to a same-place clear endpoint", async () => {
  const move = (await import("../packages/bot-client/src/nav/move.ts")) as Record<string, unknown>;
  const planPointDag = move.planPointDag as (
    session: BotSession,
    graph: NonNullable<typeof graph>,
    from: { x: number; y: number; z: number },
    to: { x: number; y: number; z: number },
    gate: () => "open",
    opts?: { clearance?: number; trace?: (line: string) => void },
  ) => { ok: true; points: Array<[number, number, number]>; placeId: string } | { ok: false; reason: string };
  // Blocked only at the follower clearance (0.51 m), clear at the body radius
  // (0.45 m), so the 402/403 planWedge can escape from the actual face.
  const targetWall: TestBox = {
    id: 2,
    minX: TO.x + 0.46,
    maxX: TO.x + 1.0,
    minY: 0,
    maxY: 2,
    minZ: TO.z - 0.5,
    maxZ: TO.z + 0.5,
    source: "wall",
  };
  const lines: string[] = [];
  const plan = planPointDag(session([targetWall]), graph, FROM, TO, () => "open", {
    clearance: 0.06,
    trace: (line) => lines.push(line),
  });
  assert.equal(plan.ok, true, plan.ok ? "" : plan.reason);
  const end = plan.points.at(-1)!;
  assert.ok(Math.hypot(end[0] - TO.x, end[2] - TO.z) > 0, "the target must move to the clear endpoint");
  assert.ok(Math.hypot(end[0] - TO.x, end[2] - TO.z) <= 1 + 1e-9, "the clear endpoint stays within the 1 m wedge");
  assert.ok(lines.some((line) => /DAGPATH .*snap=1/.test(line)), lines.join(" | "));
});
