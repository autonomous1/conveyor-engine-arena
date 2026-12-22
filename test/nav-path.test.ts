import assert from "node:assert/strict";
import { test } from "node:test";
import { planPath, planWedge, replanNeeded } from "../src/shared/nav/path.ts";
import { capsuleOverlapsAabb } from "../src/shared/pickups.ts";
import { loadArena } from "../src/server/world-loader.ts";
import { placeAt } from "../src/shared/scene-graph.ts";

const loaded = loadArena();
const graph = loaded.sceneGraph!;
const view = { aabbs: loaded.view.aabbs, doors: loaded.view.doors, pawnRadius: loaded.view.pawnRadius, pawnHeight: loaded.view.pawnHeight };
const gate = () => "open" as const;
const from = { x: 0.54, y: 0, z: -1.78 };

const CLEARANCE_WALL = { id: 997, minX: 1.12, maxX: 2, minY: 0, maxY: 2, minZ: -2, maxZ: 2 };
const clearanceView = { ...view, aabbs: [...view.aabbs, CLEARANCE_WALL] };
const WALK_CLEARANCE = 0.06;

function clearsBox(x: number, z: number, box: { minX: number; maxX: number; minZ: number; maxZ: number }, radius: number): boolean {
  return !(x > box.minX - radius && x < box.maxX + radius && z > box.minZ - radius && z < box.maxZ + radius);
}

test("plan_wedge_returns_a_contiguous_escape_from_the_host_face", () => {
  const hostFrom = { x: 0.72, y: 0, z: 0 };
  const target = { x: 5, y: 0, z: 0 };
  const normal = planPath(graph, hostFrom, target, gate, { view: clearanceView, clearance: WALK_CLEARANCE });
  assert.equal(normal.ok, false);
  assert.equal(normal.reason, "start-blocked");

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
  const normal = planPath(graph, clearFrom, { x: 5, y: 0, z: 0 }, gate, {
    view: clearanceView,
    clearance: WALK_CLEARANCE,
  });
  assert.ok(normal.ok, normal.ok ? "" : normal.reason);
  const wedge = planWedge(graph, clearFrom, gate, {
    view: clearanceView,
    clearance: WALK_CLEARANCE,
    maxM: 1,
  });
  assert.equal(wedge.ok, false);
  assert.equal(wedge.reason, "already-clear");
});

test("plan_path_returns_start_blocked_for_a_start_inside_the_clearance", () => {
  const plan = planPath(graph, { x: 0.7, y: 0, z: 0 }, { x: 5, y: 0, z: 0 }, gate, {
    view: clearanceView,
    clearance: WALK_CLEARANCE,
  });
  assert.equal(plan.ok, false, plan.ok ? `unexpected plan starting at ${plan.points[0]?.join(",")}` : "");
  assert.equal(plan.reason, "start-blocked");
});

test("plan_path_keeps_a_clear_start_at_the_clearance", () => {
  const plan = planPath(graph, { x: 0.4, y: 0, z: 0 }, { x: 5, y: 0, z: 0 }, gate, {
    view: clearanceView,
    clearance: WALK_CLEARANCE,
  });
  assert.ok(plan.ok, plan.ok ? "" : plan.reason);
  const first = plan.points[0]!;
  assert.ok(
    clearsBox(first[0], first[2], CLEARANCE_WALL, view.pawnRadius + WALK_CLEARANCE),
    `first point ${first[0]},${first[2]} is not clear at the planning radius`,
  );
  assert.ok(plan.points.length >= 2);
  const last = plan.points.at(-1)!;
  assert.ok(Math.hypot(last[0] - 5, last[2]) < 0.35, `ended ${last[0]},${last[2]}`);
});

const ROUTE_HALL = graph.placeById.get("brutalist-building-1-cbake.floor-1.hall")!;
const ROUTE_START = {
  x: ROUTE_HALL.polygon.reduce((sum, point) => sum + point[0], 0) / ROUTE_HALL.polygon.length,
  y: ROUTE_HALL.y + 0.1,
  z: ROUTE_HALL.polygon.reduce((sum, point) => sum + point[1], 0) / ROUTE_HALL.polygon.length,
};
const ROUTE_TARGET = { x: 0.7, y: 0, z: 0 };
const ROUTE_DOOR_ID = "brutalist-building-1-cbake.door-1-1-9-22-0";
const routeDoors = view.doors.map((door) => String(door.id) === ROUTE_DOOR_ID ? { ...door, open: true } : door);

function routeWall(face: number): { id: number; minX: number; maxX: number; minY: number; maxY: number; minZ: number; maxZ: number } {
  return {
    id: 996,
    minX: ROUTE_START.x + face,
    maxX: ROUTE_START.x + face + 1,
    minY: 0,
    maxY: 2,
    minZ: ROUTE_START.z - 0.5,
    maxZ: ROUTE_START.z + 0.5,
  };
}

function routeView(face: number) {
  return { ...view, doors: routeDoors, aabbs: [...view.aabbs, routeWall(face)] };
}

test("plan_path_returns_start_blocked_for_an_unclear_route_start", () => {
  assert.equal(placeAt(graph, ROUTE_START.x, ROUTE_START.y, ROUTE_START.z).id, ROUTE_HALL.id);
  assert.equal(placeAt(graph, ROUTE_TARGET.x, ROUTE_TARGET.y, ROUTE_TARGET.z).id, "outside");
  assert.ok(
    !clearsBox(ROUTE_START.x, ROUTE_START.z, routeWall(0.42), view.pawnRadius + WALK_CLEARANCE),
    "the route start must be inside the follower clearance",
  );
  const plan = planPath(graph, ROUTE_START, ROUTE_TARGET, gate, {
    view: routeView(0.42),
    clearance: WALK_CLEARANCE,
  });
  if (plan.ok) {
    assert.fail(`unexpected plan starting at ${plan.points[0]?.join(",")}; the route start is inside the follower clearance`);
  }
  assert.equal(plan.reason, "start-blocked");
});

test("plan_path_keeps_a_clear_route_start_at_the_clearance", () => {
  const wall = routeWall(0.6);
  const plan = planPath(graph, ROUTE_START, ROUTE_TARGET, gate, {
    view: routeView(0.6),
    clearance: WALK_CLEARANCE,
  });
  assert.ok(plan.ok, plan.ok ? "" : plan.reason);
  const first = plan.points[0]!;
  assert.ok(
    clearsBox(first[0], first[2], wall, view.pawnRadius + WALK_CLEARANCE),
    `first point ${first[0]},${first[2]} is not clear at the planning radius`,
  );
  assert.equal(plan.placeId, "outside");
  const last = plan.points.at(-1)!;
  assert.ok(Math.hypot(last[0] - ROUTE_TARGET.x, last[2] - ROUTE_TARGET.z) < 0.35, `ended ${last[0]},${last[2]}`);
});

test("path_reaches_the_centre_of_each_place_kind", () => {
  const kinds = new Map<string, string>();
  for (const place of graph.placeById.values()) if (!kinds.has(place.kind) && place.kind !== "outside") kinds.set(place.kind, place.id);
  for (const [kind, id] of kinds) {
    const place = graph.placeById.get(id)!;
    const center = place.polygon.length
      ? { x: place.polygon.reduce((s, p) => s + p[0], 0) / place.polygon.length, y: place.y + 0.1, z: place.polygon.reduce((s, p) => s + p[1], 0) / place.polygon.length }
      : { x: from.x, y: place.y, z: from.z };
    const plan = planPath(graph, from, center, gate, { view });
    if (!plan.ok) assert.ok(["start-blocked", "no-portal", "no-floor"].includes(plan.reason), `${kind}: ${plan.reason}`);
    else {
      assert.ok(plan.points.length > 0, kind);
      const last = plan.points.at(-1)!;
      assert.ok(Math.hypot(last[0] - center.x, last[2] - center.z) < 0.35, `${kind} ended ${last[0]},${last[2]}`);
    }
  }
  assert.ok(kinds.size >= 3);
});

test("path_reports_a_blocked_target_and_start", () => {
  const box = { id: 999, minX: 10, maxX: 11, minY: 0, maxY: 2, minZ: 10, maxZ: 11 };
  const inside = { x: 10.5, y: 0.4, z: 10.5 };
  const plan = planPath(graph, from, inside, gate, { view: { ...view, aabbs: [...view.aabbs, box] } });
  if (plan.ok) {
    const last = plan.points.at(-1)!;
    assert.ok(Math.hypot(last[0] - inside.x, last[2] - inside.z) <= 1.05);
  } else assert.ok(["target-blocked", "no-cell", "no-floor"].includes(plan.reason));
  assert.equal(replanNeeded([[0, 0, 0]], { x: 0.5, y: 0, z: 0 }, "outside"), false);
  assert.equal(replanNeeded([[0, 0, 0]], { x: 4, y: 0, z: 0 }, "outside"), true);
});

test("floor_five_coordinate_uses_the_upper_model", () => {
  const place = [...graph.placeById.values()].find((item) => item.kind === "hall" && item.y > 4);
  assert.ok(place, "no floor-5 hall");
  const center = { x: place.polygon.reduce((s, p) => s + p[0], 0) / place.polygon.length, y: place.y + 0.1, z: place.polygon.reduce((s, p) => s + p[1], 0) / place.polygon.length };
  const plan = planPath(graph, from, center, gate, { view });
  if (plan.ok) {
    assert.equal(plan.placeId, place.id);
    const last = plan.points.at(-1)!;
    assert.ok(Math.abs(last[1] - center.y) < 1, `floor ${last[1]} vs ${center.y}`);
  } else assert.ok(["no-portal", "no-floor", "start-blocked"].includes(plan.reason));
});

test("a_nook_start_is_unstuck_or_reported", () => {
  const box = { id: 998, minX: -1, maxX: 1, minY: 0, maxY: 2, minZ: -1, maxZ: 1 };
  const plan = planPath(graph, { x: 0, y: 0.5, z: 0 }, { x: 10, y: 0.1, z: 10 }, gate, {
    view: { ...view, aabbs: [...view.aabbs, box] },
  });
  if (plan.ok) assert.ok(plan.points.length > 1);
  else assert.ok(["start-blocked", "no-portal", "target-blocked"].includes(plan.reason));
});

test("replan_needed_uses_the_explicit_planned_place", () => {
  assert.equal(replanNeeded([[0, 0, 0]], { x: 0.5, y: 0, z: 0 }, "b", 3, "a"), true);
  assert.equal(replanNeeded([[0, 0, 0]], { x: 0.5, y: 0, z: 0 }, "a", 3, "a"), false);
  assert.equal(replanNeeded([[0, 0, 0]], { x: 4, y: 0, z: 0 }, "a", 3, "a"), true);
});

const probeFrom = { x: -2.79, y: 0, z: 2.16 };
function endsNear(plan: ReturnType<typeof planPath>, to: { x: number; z: number }, tolerance = 0.35): void {
  assert.ok(plan.ok, plan.ok ? "" : plan.reason);
  const last = plan.points.at(-1)!;
  assert.ok(Math.hypot(last[0] - to.x, last[2] - to.z) < tolerance, `ended ${last[0]},${last[2]} vs ${to.x},${to.z}`);
}

test("the_five_probe_cases", () => {
  endsNear(planPath(graph, probeFrom, { x: -2.9, y: 0, z: 2.3 }, gate, { view }), { x: -2.9, z: 2.3 });
  endsNear(planPath(graph, probeFrom, { x: 2, y: 0, z: 2 }, gate, { view }), { x: 2, z: 2 }, 1.05);
  endsNear(planPath(graph, probeFrom, { x: 10, y: 0, z: 2 }, gate, { view }), { x: 10, z: 2 });
  endsNear(planPath(graph, probeFrom, { x: -13.9, y: 0, z: 16.5 }, gate, { view }), { x: -13.9, z: 16.5 });

  const reverse = planPath(graph, { x: -29.43, y: 0, z: -7.45 }, { x: -2.79, y: 0, z: 2.16 }, gate, { view });
  assert.ok(reverse.ok || ["target-blocked", "start-blocked", "no-portal", "no-floor"].includes(reverse.reason));
});

test("a_short_move_does_not_stop_at_the_start", () => {
  const plan = planPath(graph, probeFrom, { x: -2.9, y: 0, z: 2.3 }, gate, { view });
  assert.ok(plan.ok);
  assert.ok(plan.points.length >= 2);
  const last = plan.points.at(-1)!;
  assert.ok(Math.hypot(last[0] + 2.9, last[2] - 2.3) < 0.35);
});

test("an_open_point_snaps_within_one_metre", () => {
  const plan = planPath(graph, probeFrom, { x: 2, y: 0, z: 2 }, gate, { view });
  assert.ok(plan.ok);
  const last = plan.points.at(-1)!;
  assert.ok(Math.hypot(last[0] - 2, last[2] - 2) <= 1.05);
  assert.equal(plan.placeId, "outside");
});

test("a_reverse_route_is_a_plan_or_a_named_reason", () => {
  const plan = planPath(graph, { x: -29.43, y: 0, z: -7.45 }, probeFrom, gate, { view });
  if (plan.ok) assert.ok(plan.points.length > 0);
  else assert.ok(["target-blocked", "start-blocked", "no-portal", "no-floor"].includes(plan.reason));
});

test("probe_ten_metres_east", () => {
  endsNear(planPath(graph, probeFrom, { x: 10, y: 0, z: 2 }, gate, { view }), { x: 10, z: 2 });
});

test("probe_far_corner", () => {
  endsNear(planPath(graph, probeFrom, { x: -13.9, y: 0, z: 16.5 }, gate, { view }), { x: -13.9, z: 16.5 });
});

test("probe_two_metres_snaps", () => {
  const plan = planPath(graph, probeFrom, { x: 2, y: 0, z: 2 }, gate, { view });
  assert.ok(plan.ok);
  const last = plan.points.at(-1)!;
  assert.ok(Math.hypot(last[0] - 2, last[2] - 2) <= 1.05);
});

test("probe_reverse_route_is_named", () => {
  const plan = planPath(graph, { x: -29.43, y: 0, z: -7.45 }, probeFrom, gate, { view });
  if (!plan.ok) assert.ok(["target-blocked", "start-blocked", "no-portal", "no-floor"].includes(plan.reason));
});

test("dag_macro_path_reaches_a_building_node", () => {
  const dag = loaded.spatialDag;
  assert.ok(dag);
  const place = [...graph.placeById.values()].find((item) => item.kind === "hall" && item.building);
  assert.ok(place);
  const center = {
    x: place.polygon.reduce((sum, point) => sum + point[0], 0) / place.polygon.length,
    y: place.y + 0.1,
    z: place.polygon.reduce((sum, point) => sum + point[1], 0) / place.polygon.length,
  };
  const plan = planPath(graph, probeFrom, center, gate, { view, dag });
  assert.ok(plan.ok, plan.ok ? "" : plan.reason);
  assert.equal(plan.placeId, place.id);
  assert.ok(plan.points.length >= 2);
});
