// Task 490 — the shared 488 DAG route is additive: the planPath/planLegs DAG
// path (the outside visibility, the inside regions, the 0.51 clearance
// re-check) with the occupancy-grid fallback retained for the 491.
// Fail-first on 6e0ba0f: the shared planPath's dag branch is the nodeAt-only
// planDagPath and planLegs ignores the dag option (it walks the grid).
import assert from "node:assert/strict";
import test from "node:test";
import { planPath } from "../src/shared/nav/path.ts";
import { planLegs } from "../src/shared/nav/legs.ts";
import { planRoute } from "../src/shared/nav/route.ts";
import { pickupBoxSource } from "../src/shared/pickups.ts";
import { loadArena } from "../src/server/world-loader.ts";

const loaded = loadArena();
const graph = loaded.sceneGraph!;
const dag = loaded.spatialDag!;
const regions = loaded.regions!;
assert.ok(graph && dag && regions, "the arena-1 graph/DAG/regions must be loaded");

/** The 488 navView pickup filter: the pickup triggers/aabb are not walls. */
const pickupTriggers = new Set((loaded.view.pickups ?? []).map((item) => pickupBoxSource(item.id)));
const baseView = {
  aabbs: loaded.view.aabbs.filter((box) => {
    const source = box.source ?? "";
    if (pickupTriggers.has(source) || source === "aabb") return false;
    return true;
  }),
  doors: loaded.view.doors,
  pawnRadius: loaded.view.pawnRadius,
  pawnHeight: loaded.view.pawnHeight,
};
const gate = () => "open" as const;

test("the shared planPath with a DAG refuses a blocked start", () => {
  const from = { x: -6.85, y: 0, z: 2.31 };
  const to = { x: -6.85, y: 0, z: 8.0 };
  const wall = {
    id: 1001,
    minX: from.x - 0.5,
    maxX: from.x + 0.5,
    minY: 0,
    maxY: 2,
    minZ: from.z - 0.5,
    maxZ: from.z + 0.5,
    source: "test-wall",
  };
  const lines: string[] = [];
  const plan = planPath(graph, from, to, gate, {
    view: { ...baseView, aabbs: [...baseView.aabbs, wall] },
    cabs: [],
    regions,
    clearance: 0.06,
    dag,
    trace: (line) => lines.push(line),
  });
  assert.equal(plan.ok, false);
  assert.equal(plan.ok ? "ok" : plan.reason, "start-blocked");
  assert.ok(lines.some((line) => line.startsWith("DAGPATH start=blocked")), lines.join(" | "));
});

test("the shared planPath with a DAG detours the outside low box (the 574 contract)", () => {
  const from = { x: -6.85, y: 0, z: 2.31 };
  const to = { x: -6.85, y: 0, z: 8.0 };
  const box = {
    id: 1002,
    minX: -8.2,
    maxX: -5.4,
    minY: 0,
    maxY: 0.9,
    minZ: 4.4,
    maxZ: 5.6,
    source: "test-low-box",
  };
  const lines: string[] = [];
  const plan = planPath(graph, from, to, gate, {
    view: { ...baseView, aabbs: [...baseView.aabbs, box] },
    cabs: [],
    regions,
    clearance: 0.06,
    dag,
    trace: (line) => lines.push(line),
  });
  assert.equal(plan.ok, true, plan.ok ? "" : plan.reason);
  if (!plan.ok) return;
  // The straight segment crosses the low box; the 488 visibility route detours
  // its footprint at the 0.51 clearance.
  const xs: number[] = [];
  for (let i = 0; i < plan.points.length - 1; i += 1) {
    const a = plan.points[i]!;
    const b = plan.points[i + 1]!;
    for (let t = 0; t <= 1; t += 0.1) {
      const z = a[2] + (b[2] - a[2]) * t;
      if (z > box.minZ && z < box.maxZ) xs.push(a[0] + (b[0] - a[0]) * t);
    }
  }
  assert.ok(xs.length > 0, "the walk never crossed the box's z-band");
  assert.ok(Math.min(...xs) < box.minX, `the route crosses the box: xMin ${Math.min(...xs).toFixed(2)} vs ${box.minX}`);
  assert.ok(lines.some((line) => line.includes("outside=1")), lines.join(" | "));
});

test("the shared planPath with a DAG re-checks the 0.45 inside regions at the 0.51 clearance", () => {
  const from = { x: -36.0, y: 0, z: -35.0 };
  const to = { x: -35.0, y: 0, z: -33.0 };
  // The hall r1 is x -39.76..-32.87, z -38.45..-32.64; this point is 0.48 m
  // from the straight segment (clear at the 0.45 bake, blocked at 0.51).
  const box = {
    id: 1003,
    minX: -36.03,
    maxX: -35.83,
    minY: 0,
    maxY: 2,
    minZ: -33.89,
    maxZ: -33.69,
    source: "test-clearance-box",
  };
  const lines: string[] = [];
  planPath(graph, from, to, gate, {
    view: { ...baseView, aabbs: [...baseView.aabbs, box] },
    cabs: [],
    regions,
    clearance: 0.06,
    dag,
    trace: (line) => lines.push(line),
  });
  assert.ok(lines.some((line) => line.includes("region=blocked")), lines.join(" | "));
});

test("the shared planLegs with a DAG uses the 488 place route", () => {
  const from = { x: -35.46, y: 0, z: -32.87 };
  const openDoors = baseView.doors.map((door) => ({ ...door, open: true, locked: false }));
  const view = { ...baseView, doors: openDoors };
  const route = planRoute(graph, from, "outside", gate, { cabs: [] });
  assert.equal(route.ok, true, route.ok ? "" : route.reason);
  if (!route.ok) return;
  const lines: string[] = [];
  const legs = planLegs(graph, view, route, from, {
    cabs: [],
    regions,
    clearance: 0.06,
    dag,
    doorsShut: new Set(),
    trace: (line) => lines.push(line),
  });
  assert.equal(legs.ok, true, legs.ok ? "" : `step ${legs.step}`);
  assert.ok(legs.ok && legs.points.length >= 2, "the place route must return points");
  assert.ok(lines.some((line) => line.startsWith("DAGPATH")), lines.join(" | "));
});
