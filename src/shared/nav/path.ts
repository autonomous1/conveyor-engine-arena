// ARCHITECTURE: A complete point-to-point plan: portal routing, both local
//   approaches, and a reason for every failure.
// Wiring: the bot brain's walkToPoint and drivers use it; it composes route.ts
//   and legs.ts without changing their public shapes.
// Order: route, then legs, then the route-start check and the destination-place
//   grid, all at `pawnRadius + clearance`.
// Invariants: the route start and the destination local start are clear at the
//   planning radius; a blocked start is `start-blocked` and is never snapped.
import type { ArenaView } from "../arena-view.js";
import { capsuleOverlapsAabb } from "../pickups.js";
import { buildGrid, findLocalPath, navBoxes, specForPlace } from "./grid.js";
import { createNavCache, planLegs, type NavCache } from "./legs.js";
import { planRoute, type Gate, type Vec3Like } from "./route.js";
import { Vector3 } from "three";
import { placeAt, type CabState, type SceneGraph, type Vec3 } from "../scene-graph.js";
import { nodeAt, type SpatialDAG } from "../spatial-dag.js";
import type { BakedRegionsFile } from "./regions.js";

/** Why a point-to-point plan failed. */
export type PathReason = "no-portal" | "start-blocked" | "target-blocked" | "no-floor" | "no-cell";

/** A complete polyline, or the named failure. */
export type PathPlan = { ok: true; points: Vec3[]; placeId: string } | { ok: false; reason: PathReason };

type PathView = Pick<ArenaView, "aabbs" | "doors" | "pawnRadius" | "pawnHeight">;

const EMPTY_VIEW: PathView = { aabbs: [], doors: [], pawnRadius: 0.5, pawnHeight: 1.8 };

/**
 * Plan a complete walk from `from` to a coordinate.
 * @pre `opts.clearance` is the follower's extra margin; the route start, legs,
 *      and destination grid are checked at `pawnRadius + clearance`.
 * @post On success the route start and the local destination start are clear
 *       at `pawnRadius + clearance`; the returned first point is clear and the
 *       path ends at `to` or a free cell within 1 m. Every failure names a
 *       PathReason; a blocked start is `start-blocked` and is never snapped.
 * @invariant The local destination start is never returned unclear at the
 *            planning radius (test: plan_path_returns_start_blocked_for_a_start_inside_the_clearance).
 * @invariant The route start is never returned unclear at the planning radius
 *            (test: plan_path_returns_start_blocked_for_an_unclear_route_start).
 * @why 392: `CLAMP ... clear=0` showed the follower handed a path whose first
 *      point sat at/inside a wall; 396 repeated it on the route start (64
 *      CLAMP, 229 retries); the planner must refuse either start.
 */
export function planPath(
  graph: SceneGraph,
  from: Vec3Like,
  to: Vec3Like,
  gate: (portal: import("../scene-graph.js").ScenePortal) => Gate,
  opts: {
    view?: PathView;
    cabs?: readonly CabState[];
    regions?: BakedRegionsFile;
    cache?: NavCache;
    elevators?: boolean;
    dag?: SpatialDAG;
    /**
     * 395: the follower's extra margin. The legs and the destination grid use
     * `pawnRadius + clearance`; the default 0 keeps existing callers' behavior.
     */
    clearance?: number;
    /**
     * 324: the plan-time pawn cost. Each pawn's cells (its capsule plus a
     * 0.2 m clearance) are blocked in the grid, so the local path detours
     * around a teammate instead of orbiting it. The caller passes the live
     * others; the plan is a snapshot and the walk replans on a pawn move.
     */
    pawns?: readonly { x: number; z: number; radius: number }[];
  } = {},
): PathPlan {
  if (opts.dag) return planDagPath(opts.dag, from, to, placeAt(graph, to.x, to.y, to.z, opts.cabs).id);
  const view = opts.view ?? EMPTY_VIEW;
  const clearance = opts.clearance ?? 0;
  // 324: a pawn-inflated view is what both the legs and the destination grid
  // see; with no pawns the object is the original view (no behaviour change).
  const planView = opts.pawns === undefined || opts.pawns.length === 0
    ? view
    : { ...view, aabbs: [...view.aabbs, ...opts.pawns.map((pawn, index) => {
      const r = pawn.radius + 0.2;
      // A synthetic negative id: the pawn boxes are not scene AABBs.
      return { id: -(index + 1), minX: pawn.x - r, maxX: pawn.x + r, minZ: pawn.z - r, maxZ: pawn.z + r, minY: 0, maxY: 2.2 };
    })] };
  // 395: the legs and the destination grid use the follower's clearance, not
  // the bare pawn radius; the grid cache key includes pawnRadius.
  const inflated = { ...planView, pawnRadius: planView.pawnRadius + clearance };
  const cache = opts.cache ?? createNavCache();
  const targetPlace = placeAt(graph, to.x, to.y, to.z, opts.cabs).id;
  const route = planRoute(graph, from, to, gate, { elevators: opts.elevators, cabs: opts.cabs });
  if (!route.ok) return { ok: false, reason: "no-portal" };
  const legs = planLegs(graph, inflated, route, from, { cache, cabs: opts.cabs, regions: opts.regions });
  if (!legs.ok) return { ok: false, reason: "no-portal" };
  const points = legs.points.map((point) => [point[0], point[1], point[2]] as Vec3);
  const spec = specForPlace(graph, targetPlace);
  if (!spec) return { ok: false, reason: "no-floor" };
  const shut = new Set(inflated.doors.filter((door) => !door.open).map((door) => door.id));
  const boxes = navBoxes(inflated, graph, shut, opts.cabs);
  // 397: the route start (from / points[0]) must be clear too; the 395 local
  // check below only covers the destination local start. Use the follower's
  // exact capsule clearance, not a destination-grid cell.
  const blockedAt = (x: number, y: number, z: number): boolean =>
    boxes.some((box) => capsuleOverlapsAabb(x, y, z, inflated.pawnRadius, inflated.pawnHeight, {
      minX: box.minX,
      maxX: box.maxX,
      // A FloorBox without Y blocks at every height; the capsule helper rejects
      // non-finite bounds, so use a finite stand-in.
      minY: box.minY ?? -1e9,
      maxY: box.maxY ?? 1e9,
      minZ: box.minZ,
      maxZ: box.maxZ,
    }));
  const routeStart = points[0];
  if (blockedAt(from.x, from.y, from.z) || (routeStart !== undefined && blockedAt(routeStart[0], routeStart[1], routeStart[2]))) {
    return { ok: false, reason: "start-blocked" };
  }
  const grid = buildGrid(spec.area, boxes, {
    cell: 0.25,
    radius: inflated.pawnRadius,
    height: inflated.pawnHeight,
    baseY: spec.baseY,
    block: spec.block,
  });
  const last = points.length > 1 ? points[points.length - 1]! : [from.x, from.y, from.z];
  let goal = { x: to.x, z: to.z };
  if (cellBlocked(grid, goal.x, goal.z) !== 0) {
    const snapped = freeCellNear(grid, goal.x, goal.z, 1);
    if (!snapped) return { ok: false, reason: "target-blocked" };
    goal = snapped;
  }
  const start = { x: last[0], z: last[2] };
  if (cellBlocked(grid, start.x, start.z) !== 0) return { ok: false, reason: "start-blocked" };
  let local = findLocalPath(grid, start, goal);
  if (!local) return { ok: false, reason: "target-blocked" };
  if (local.length === 1 && Math.hypot(local[0]![0] - goal.x, local[0]![2] - goal.z) > 0.05) {
    local = [[goal.x, local[0]![1], goal.z]];
  }
  for (const point of local) {
    const tail = points[points.length - 1];
    if (tail && Math.abs(tail[0] - point[0]) < 1e-4 && Math.abs(tail[2] - point[2]) < 1e-4) {
      tail[1] = point[1];
      continue;
    }
    points.push([point[0], point[1], point[2]]);
  }
  return { ok: true, points, placeId: targetPlace };
}

/**
 * True when a moving target has drifted more than `driftM` from the plan's
 * destination or changed place.
 * @pre `plan` came from `planPath`, or the caller supplies `plannedPlace`.
 * @post A missing or empty plan always re-plans; a place change re-plans when
 *       the planned place is supplied.
 */
function macroPath(dag: SpatialDAG, start: string, goal: string): string[] | undefined {
  if (start === goal) return [start];
  const open = new Set([start]);
  const cameFrom = new Map<string, string>();
  const cost = new Map<string, number>([[start, 0]]);
  while (open.size > 0) {
    let current: string | undefined;
    let best = Infinity;
    for (const id of open) {
      const c = cost.get(id) ?? Infinity;
      if (c < best) { best = c; current = id; }
    }
    if (current === undefined) break;
    if (current === goal) {
      const out = [goal];
      let at = goal;
      while (at !== start) { const prev = cameFrom.get(at); if (!prev) return undefined; out.unshift(prev); at = prev; }
      return out;
    }
    open.delete(current);
    for (const next of dag.byId.get(current)?.adjacency ?? []) {
      if (!dag.byId.has(next)) continue;
      const nextCost = (cost.get(current) ?? Infinity) + 1;
      if (nextCost >= (cost.get(next) ?? Infinity)) continue;
      cost.set(next, nextCost);
      cameFrom.set(next, current);
      open.add(next);
    }
  }
  return undefined;
}

function planDagPath(dag: SpatialDAG, from: Vec3Like, to: Vec3Like, targetPlace: string): PathPlan {
  const start = nodeAt(dag, from);
  const goal = dag.byId.get(targetPlace) ?? nodeAt(dag, to);
  if (!start || !goal) return { ok: false, reason: "no-cell" };
  const sequence = macroPath(dag, start.id, goal.id);
  if (!sequence) return { ok: false, reason: "no-portal" };
  const points: Vec3[] = [[from.x, from.y, from.z]];
  for (const id of sequence.slice(1, -1)) {
    const node = dag.byId.get(id)!;
    const center = node.bounds.getCenter(new Vector3());
    points.push([center.x, center.y, center.z]);
  }
  points.push([to.x, to.y, to.z]);
  return { ok: true, points, placeId: goal.id };
}

function cellBlocked(grid: ReturnType<typeof buildGrid>, x: number, z: number): number {
  const i = Math.floor((x - grid.minX) / grid.cell);
  const j = Math.floor((z - grid.minZ) / grid.cell);
  if (i < 0 || j < 0 || i >= grid.w || j >= grid.h) return 2;
  return grid.blocked[j * grid.w + i] ?? 2;
}

function freeCellNear(grid: ReturnType<typeof buildGrid>, x: number, z: number, metres: number): { x: number; z: number } | undefined {
  const reach = Math.ceil(metres / grid.cell);
  let best: { x: number; z: number; d: number } | undefined;
  const ci = Math.floor((x - grid.minX) / grid.cell);
  const cj = Math.floor((z - grid.minZ) / grid.cell);
  for (let j = cj - reach; j <= cj + reach; j += 1) {
    for (let i = ci - reach; i <= ci + reach; i += 1) {
      if (i < 0 || j < 0 || i >= grid.w || j >= grid.h) continue;
      if ((grid.blocked[j * grid.w + i] ?? 1) !== 0) continue;
      const px = grid.minX + (i + 0.5) * grid.cell;
      const pz = grid.minZ + (j + 0.5) * grid.cell;
      const d = Math.hypot(px - x, pz - z);
      if (d <= metres && (!best || d < best.d)) best = { x: px, z: pz, d };
    }
  }
  return best ? { x: best.x, z: best.z } : undefined;
}

/**
 * True when a moving target has drifted more than `driftM` from the plan's
 * destination or changed place.
 * @pre `plan` came from `planPath`, or the caller supplies `plannedPlace`.
 * @post A missing or empty plan always re-plans; a place change re-plans when
 *       the planned place is supplied.
 */
export function replanNeeded(plan: readonly Vec3[], target: Vec3Like, placeId: string, driftM = 3, plannedPlace?: string): boolean {
  if (plan.length === 0) return true;
  if (plannedPlace !== undefined && plannedPlace !== placeId) return true;
  const last = plan[plan.length - 1]!;
  return Math.hypot(last[0] - target.x, last[2] - target.z) > driftM;
}
