import assert from "node:assert/strict";
import { test } from "node:test";
import { planWedge } from "../src/shared/nav/path.ts";
import { capsuleOverlapsAabb } from "../src/shared/pickups.ts";
import { loadArena } from "../src/server/world-loader.ts";
import { placeAt } from "../src/shared/scene-graph.ts";

const loaded = loadArena();
const graph = loaded.sceneGraph!;
const view = { aabbs: loaded.view.aabbs, doors: loaded.view.doors, pawnRadius: loaded.view.pawnRadius, pawnHeight: loaded.view.pawnHeight };
const gate = () => "open" as const;

const CLEARANCE_WALL = { id: 997, minX: 1.12, maxX: 2, minY: 0, maxY: 2, minZ: -2, maxZ: 2 };
const clearanceView = { ...view, aabbs: [...view.aabbs, CLEARANCE_WALL] };
const WALK_CLEARANCE = 0.06;

test("plan_wedge_returns_a_contiguous_escape_from_the_host_face", () => {
  const hostFrom = { x: 0.72, y: 0, z: 0 };
  const wedge = planWedge(graph, hostFrom, gate, { view: clearanceView, clearance: WALK_CLEARANCE, maxM: 1 });
  assert.ok(wedge.ok, wedge.ok ? "" : wedge.reason);
  const placeId = placeAt(graph, hostFrom.x, hostFrom.y, hostFrom.z).id;
  assert.equal(wedge.placeId, placeId);
  assert.deepEqual(wedge.points[0], [hostFrom.x, hostFrom.y, hostFrom.z]);

  const endpoint = wedge.points.at(-1)!;
  const distance = Math.hypot(endpoint[0] - hostFrom.x, endpoint[2] - hostFrom.z);
  assert.ok(distance > 0 && distance <= 1 + 1e-9, `the wedge endpoint must be within the bound: ${distance}`);
  assert.equal(placeAt(graph, endpoint[0], endpoint[1], endpoint[2]).id, placeId);
  assert.ok(
    !capsuleOverlapsAabb(endpoint[0], endpoint[1], endpoint[2], view.pawnRadius + WALK_CLEARANCE, view.pawnHeight, CLEARANCE_WALL),
    "the wedge endpoint must clear the follower clearance",
  );

  const steps = 10;
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    const x = hostFrom.x + (endpoint[0] - hostFrom.x) * t;
    const z = hostFrom.z + (endpoint[2] - hostFrom.z) * t;
    assert.equal(placeAt(graph, x, hostFrom.y, z).id, placeId, "the wedge must stay in one place");
    assert.ok(
      !capsuleOverlapsAabb(x, hostFrom.y, z, view.pawnRadius, view.pawnHeight, CLEARANCE_WALL),
      `the first leg must be clear at the body radius (sample ${i}/${steps})`,
    );
  }
});

test("plan_wedge_reports_when_no_clear_start_is_within_the_bound", () => {
  const wedge = planWedge(graph, { x: 0.72, y: 0, z: 0 }, gate, {
    view: clearanceView,
    clearance: WALK_CLEARANCE,
    maxM: 0.05,
  });
  assert.equal(wedge.ok, false);
  assert.equal(wedge.reason, "no-clear-start");
});

test("plan_wedge_leaves_a_clear_start_to_the_normal_plan", () => {
  const clearFrom = { x: 0.4, y: 0, z: 0 };
  const wedge = planWedge(graph, clearFrom, gate, {
    view: clearanceView,
    clearance: WALK_CLEARANCE,
    maxM: 1,
  });
  assert.equal(wedge.ok, false);
  assert.equal(wedge.reason, "already-clear");
});
