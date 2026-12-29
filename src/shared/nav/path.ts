// ARCHITECTURE: A complete point-to-point plan — the 490 additive 488 DAG route
//   when a DAG is supplied, the occupancy-grid fallback otherwise — plus the
//   bounded same-place start wedge for a collision-blocked host face.
// Wiring: the bot brain's walkToPoint and drivers use planPath; the bot nav
//   caller (403) uses planWedge; it composes route.ts and legs.ts. The shared
//   follower/server and the bot probePath keep the no-DAG grid fallback until
//   the 491.
// Order: with a DAG: the DAG resolver, then the region/outside visibility route
//   at `pawnRadius + clearance`; without: route, legs, the route-start check and
//   the destination-place grid. The wedge is a separate start-only local search
//   and never runs through planPath.
// Invariants: the route start and the destination local start are clear at the
//   planning radius; a blocked start is `start-blocked` and is never snapped; a
//   wedge starts at the actual pose and ends at a same-place clear start.
import type { ArenaView } from "../arena-view.js";
import { capsuleOverlapsAabb } from "../pickups.js";
import { floorHeight, STEP_HEIGHT } from "../movements.js";
import { buildGrid, findLocalPath } from "./grid.js";
import { navBoxes, specForPlace } from "./nav-boxes.js";
import { createNavCache, planLegs, type NavCache } from "./legs.js";
import { pullString } from "./funnel.js";
import { findRegionPath, overlayShutDoors, regionsOf, type BakedRegionsFile } from "./regions.js";
import { dagMacroPath, planRoute, resolveDagNode, type Gate, type Vec3Like } from "./route.js";
import { placeAt, type CabState, type SceneGraph, type Vec3 } from "../scene-graph.js";
import type { SpatialDAG } from "../spatial-dag.js";

/** Why a point-to-point plan failed. */
export type PathReason = "no-portal" | "start-blocked" | "target-blocked" | "no-floor" | "no-cell";

/** A complete polyline, or the named failure. */
export type PathPlan = { ok: true; points: Vec3[]; placeId: string } | { ok: false; reason: PathReason };

/** Why a start wedge was not returned. */
export type WedgeReason = "already-clear" | "no-clear-start";

/** A contiguous start-escape polyline, or the typed no-wedge. */
export type WedgePlan = { ok: true; points: Vec3[]; placeId: string } | { ok: false; reason: WedgeReason };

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
    /** 488: the DAG route's evidence; the grid fallback ignores it. */
    trace?: (line: string) => void;
  } = {},
): PathPlan {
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
  // 490: the additive 488 DAG route. Callers that supply a DAG use it; the
  // no-DAG grid fallback below is retained for the shared follower/server and
  // the bot probePath until the 491.
  if (opts.dag) {
    return planDagPoint(graph, opts.dag, from, to, gate, {
      view: planView,
      cabs: opts.cabs,
      regions: opts.regions,
      clearance,
      trace: opts.trace,
    });
  }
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
 * Plan a bounded contiguous escape from the actual collision-blocked start to
 * a point clear at `pawnRadius + clearance`, in the same place and crossing no
 * portal. The normal `planPath` still rejects the blocked start; this seam is
 * only the caller's de-wedge. The gate/cache/regions options are accepted for
 * the caller's plan shape; the wedge is same-place and uses the view/clearance
 * capsules directly.
 * @pre `from` is the actual host pose; the normal `planPath` still returns
 *      `start-blocked` for it. `maxM > 0` (the 403 caller passes the doctrine
 *      `movement.dewedgeM`; the 2 m default is pure-test only).
 * @post On success the polyline starts at `from`, is contiguous, stays in
 *       `from`'s place, crosses no portal, and its endpoint is clear at
 *       `pawnRadius + clearance` within `maxM`; the first leg is clear at the
 *       body radius except the actual host-face touch. A start already clear at
 *       clearance is `already-clear`; no clear endpoint within `maxM` is
 *       `no-clear-start`.
 * @invariant The wedge starts at the actual pose and ends at a same-place clear
 *            start (test: plan_wedge_returns_a_contiguous_escape_from_the_host_face).
 * @why 396/400: the host collision leaves the body at 0.4 m and the 1 mm touch
 *      slop makes the 0.46 m start check reject the face; the normal plan
 *      correctly refuses it, so the bounded wedge is the caller's escape rather
 *      than a start snap or a host bypass.
 */
export function planWedge(
  graph: SceneGraph,
  from: Vec3Like,
  gate: (portal: import("../scene-graph.js").ScenePortal) => Gate,
  opts: {
    view?: PathView;
    cabs?: readonly CabState[];
    regions?: BakedRegionsFile;
    cache?: NavCache;
    clearance?: number;
    /** Bounded endpoint distance; the 403 caller passes the doctrine dewedgeM. */
    maxM?: number;
  } = {},
): WedgePlan {
  void gate;
  const view = opts.view ?? EMPTY_VIEW;
  const clearance = opts.clearance ?? 0;
  const inflated = { ...view, pawnRadius: view.pawnRadius + clearance };
  const shut = new Set(inflated.doors.filter((door) => !door.open).map((door) => door.id));
  const boxes = navBoxes(inflated, graph, shut, opts.cabs);
  const blockedAt = (x: number, y: number, z: number, radius: number): boolean =>
    boxes.some((box) => capsuleOverlapsAabb(x, y, z, radius, inflated.pawnHeight, {
      minX: box.minX,
      maxX: box.maxX,
      // A FloorBox without Y blocks at every height; the capsule helper rejects
      // non-finite bounds, so use a finite stand-in.
      minY: box.minY ?? -1e9,
      maxY: box.maxY ?? 1e9,
      minZ: box.minZ,
      maxZ: box.maxZ,
    }));
  const startPlace = placeAt(graph, from.x, from.y, from.z, opts.cabs).id;
  if (!blockedAt(from.x, from.y, from.z, inflated.pawnRadius)) return { ok: false, reason: "already-clear" };
  const maxM = opts.maxM ?? 2;
  if (!(maxM > 0) || !Number.isFinite(maxM)) return { ok: false, reason: "no-clear-start" };

  const step = 0.05;
  const angles = 16;
  for (let distance = step; distance <= maxM + 1e-9; distance += step) {
    for (let index = 0; index < angles; index += 1) {
      const angle = (index / angles) * Math.PI * 2;
      const x = from.x + Math.cos(angle) * distance;
      const z = from.z + Math.sin(angle) * distance;
      if (placeAt(graph, x, from.y, z, opts.cabs).id !== startPlace) continue;
      if (blockedAt(x, from.y, z, inflated.pawnRadius)) continue;
      const samples = Math.max(1, Math.ceil(distance / step));
      let clear = true;
      for (let sample = 1; sample <= samples; sample += 1) {
        const t = sample / samples;
        const sx = from.x + (x - from.x) * t;
        const sz = from.z + (z - from.z) * t;
        if (blockedAt(sx, from.y, sz, view.pawnRadius)) {
          clear = false;
          break;
        }
        if (placeAt(graph, sx, from.y, sz, opts.cabs).id !== startPlace) {
          clear = false;
          break;
        }
      }
      if (!clear) continue;
      return { ok: true, points: [[from.x, from.y, from.z], [x, from.y, z]], placeId: startPlace };
    }
  }
  return { ok: false, reason: "no-clear-start" };
}

/** 488: the inside-place route — reuse the baked region graph (grid-free). */
function regionPointPath(
  regions: BakedRegionsFile | undefined,
  placeId: string,
  from: Vec3Like,
  goal: Vec3Like,
  view: PathView,
  shut: ReadonlySet<string>,
): Array<[number, number, number]> | undefined {
  if (!regions) return undefined;
  const base = regionsOf(regions, placeId);
  if (!base) return undefined;
  const region = overlayShutDoors(base, view.doors, shut);
  const found = findRegionPath(region, [from.x, from.y, from.z], [goal.x, goal.y, goal.z]);
  if (!found) return undefined;
  const points = pullString(found, undefined).map((p) => [p[0], p[1], p[2]] as [number, number, number]);
  if (points.length === 0) return undefined;
  if (Math.hypot(points[0]![0] - from.x, points[0]![2] - from.z) > 1e-4) points.unshift([from.x, from.y, from.z]);
  return points;
}

/** True when a baked region polyline is clear at the plan clearance. */
function regionClear(
  points: ReadonlyArray<readonly [number, number, number]>,
  floorY: number,
  boxes: ReadonlyArray<{ minX: number; maxX: number; minY?: number; maxY?: number; minZ: number; maxZ: number }>,
  radius: number,
  height: number,
): boolean {
  const active = boxes.filter((box) => {
    const lo = box.minY ?? -Infinity;
    const hi = box.maxY ?? Infinity;
    return hi > floorY + STEP_HEIGHT && lo < floorY + height;
  });
  for (let p = 1; p < points.length; p += 1) {
    const a = points[p - 1]!;
    const b = points[p]!;
    for (const box of active) {
      if (segmentRectDistance(a[0], a[2], b[0], b[2], box) <= radius) return false;
    }
  }
  return true;
}

/** True when the 2D segment meets an axis-aligned rectangle (Liang-Barsky). */
function segmentHitsRect(
  ax: number,
  az: number,
  bx: number,
  bz: number,
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
): boolean {
  let t0 = 0;
  let t1 = 1;
  const dx = bx - ax;
  const dz = bz - az;
  const p = [-dx, dx, -dz, dz];
  const q = [ax - minX, maxX - ax, az - minZ, maxZ - az];
  for (let i = 0; i < 4; i += 1) {
    const pi = p[i]!;
    const qi = q[i]!;
    if (Math.abs(pi) < 1e-12) {
      if (qi < 0) return false;
      continue;
    }
    const t = qi / pi;
    if (pi < 0) {
      if (t > t1) return false;
      if (t > t0) t0 = t;
    } else {
      if (t < t0) return false;
      if (t < t1) t1 = t;
    }
  }
  return t0 <= t1;
}

/** 2D point-to-segment distance. */
function pointSegmentDistance(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  const len2 = dx * dx + dz * dz;
  if (!(len2 > 1e-12)) return Math.hypot(px - ax, pz - az);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / len2));
  return Math.hypot(px - (ax + dx * t), pz - (az + dz * t));
}

/** 2D point-to-rectangle distance. */
function pointRectDistance(x: number, z: number, box: { minX: number; maxX: number; minZ: number; maxZ: number }): number {
  const dx = x < Math.min(box.minX, box.maxX) ? Math.min(box.minX, box.maxX) - x : x > Math.max(box.minX, box.maxX) ? x - Math.max(box.minX, box.maxX) : 0;
  const dz = z < Math.min(box.minZ, box.maxZ) ? Math.min(box.minZ, box.maxZ) - z : z > Math.max(box.minZ, box.maxZ) ? z - Math.max(box.minZ, box.maxZ) : 0;
  return Math.hypot(dx, dz);
}

/** The exact 2D segment-to-rectangle distance (0 when they intersect). */
function segmentRectDistance(
  ax: number,
  az: number,
  bx: number,
  bz: number,
  box: { minX: number; maxX: number; minZ: number; maxZ: number },
): number {
  const minX = Math.min(box.minX, box.maxX);
  const maxX = Math.max(box.minX, box.maxX);
  const minZ = Math.min(box.minZ, box.maxZ);
  const maxZ = Math.max(box.minZ, box.maxZ);
  if (segmentHitsRect(ax, az, bx, bz, minX, maxX, minZ, maxZ)) return 0;
  let best = Math.min(pointRectDistance(ax, az, box), pointRectDistance(bx, bz, box));
  for (const [cx, cz] of [[minX, minZ], [maxX, minZ], [minX, maxZ], [maxX, maxZ]] as Array<[number, number]>) {
    best = Math.min(best, pointSegmentDistance(cx, cz, ax, az, bx, bz));
  }
  return best;
}

type OutsideNode = { x: number; z: number; y: number };

/**
 * 488: the grid-free outside route. The DAG outside node is one node; the
 * route is a visibility graph over the floor's interior place polygons (the
 * building/room footprints) plus the non-building AABB props, with the
 * retained navBoxes as the capsule-clearance test.
 */
function planOutsideVisibility(
  graph: SceneGraph,
  view: PathView,
  from: Vec3Like,
  to: Vec3Like,
  floorY: number,
  boxes: ReadonlyArray<{ minX: number; maxX: number; minY?: number; maxY?: number; minZ: number; maxZ: number }>,
  radius: number,
  height: number,
  blockedAt: (x: number, y: number, z: number) => boolean,
): Array<[number, number, number]> | undefined {
  const active = boxes.filter((box) => {
    const lo = box.minY ?? -Infinity;
    const hi = box.maxY ?? Infinity;
    return hi > floorY + STEP_HEIGHT && lo < floorY + height;
  });
  const segmentClear = (a: OutsideNode, b: OutsideNode): boolean => {
    if (Math.hypot(a.x - b.x, a.z - b.z) < 1e-6) return true;
    for (const box of active) {
      if (segmentRectDistance(a.x, a.z, b.x, b.z, box) <= radius) return false;
    }
    const len = Math.hypot(b.x - a.x, b.z - a.z);
    const samples = Math.max(1, Math.ceil(len / 0.25));
    for (let i = 0; i <= samples; i += 1) {
      const t = i / samples;
      const x = a.x + (b.x - a.x) * t;
      const z = a.z + (b.z - a.z) * t;
      if (placeAt(graph, x, floorY, z).id !== "outside") return false;
    }
    return true;
  };
  const start: OutsideNode = { x: from.x, z: from.z, y: from.y };
  const goal: OutsideNode = { x: to.x, z: to.z, y: to.y };
  if (segmentClear(start, goal)) return [[from.x, from.y, from.z], [to.x, to.y, to.z]];

  const nodes: OutsideNode[] = [];
  const seen = new Set<string>();
  const addNode = (x: number, z: number, y = floorY): void => {
    const key = `${Math.round(x * 50)}:${Math.round(z * 50)}`;
    if (seen.has(key)) return;
    if (placeAt(graph, x, floorY, z).id !== "outside" || blockedAt(x, floorY, z)) return;
    seen.add(key);
    nodes.push({ x, z, y });
  };
  nodes.push(start);
  seen.add(`${Math.round(from.x * 50)}:${Math.round(from.z * 50)}`);
  nodes.push(goal);
  seen.add(`${Math.round(to.x * 50)}:${Math.round(to.z * 50)}`);

  const bboxMargin = 8;
  const minX = Math.min(from.x, to.x) - bboxMargin;
  const maxX = Math.max(from.x, to.x) + bboxMargin;
  const minZ = Math.min(from.z, to.z) - bboxMargin;
  const maxZ = Math.max(from.z, to.z) + bboxMargin;
  const offset = radius + 0.25;
  for (const place of graph.places) {
    if (place.id === "outside" || Math.abs(place.y - floorY) > 0.5) continue;
    if (place.bounds.maxX < minX || place.bounds.minX > maxX || place.bounds.maxZ < minZ || place.bounds.minZ > maxZ) continue;
    const poly = place.polygon;
    if (!poly || poly.length < 3) continue;
    let area2 = 0;
    for (let i = 0; i < poly.length; i += 1) {
      const a = poly[i]!;
      const b = poly[(i + 1) % poly.length]!;
      area2 += a[0] * b[1] - b[0] * a[1];
    }
    const ccw = area2 >= 0;
    const outward = (ex: number, ez: number): [number, number] => {
      const len = Math.hypot(ex, ez);
      if (!(len > 1e-9)) return [0, 0];
      return ccw ? [ez / len, -ex / len] : [-ez / len, ex / len];
    };
    for (let i = 0; i < poly.length; i += 1) {
      const prev = poly[(i - 1 + poly.length) % poly.length]!;
      const cur = poly[i]!;
      const next = poly[(i + 1) % poly.length]!;
      const n1 = outward(cur[0] - prev[0], cur[1] - prev[1]);
      const n2 = outward(next[0] - cur[0], next[1] - cur[1]);
      const bx = n1[0] + n2[0];
      const bz = n1[1] + n2[1];
      const bl = Math.hypot(bx, bz);
      const candidates: Array<[number, number]> = [];
      if (bl > 1e-6) candidates.push([cur[0] + (bx / bl) * offset, cur[1] + (bz / bl) * offset]);
      candidates.push([cur[0] + n1[0] * offset, cur[1] + n1[1] * offset]);
      candidates.push([cur[0] + n2[0] * offset, cur[1] + n2[1] * offset]);
      for (const [x, z] of candidates) addNode(x, z);
    }
  }
  const cornerOffset = radius + 0.05;
  for (const box of view.aabbs) {
    const source = box.source ?? "";
    if (source.startsWith("brutalist-") || source.startsWith("rect")) continue;
    const lo = box.minY ?? -Infinity;
    const hi = box.maxY ?? Infinity;
    if (!(hi > floorY + STEP_HEIGHT && lo < floorY + height)) continue;
    const cx = (box.minX + box.maxX) / 2;
    const cz = (box.minZ + box.maxZ) / 2;
    if (placeAt(graph, cx, floorY, cz).id !== "outside") continue;
    if (box.maxX < minX || box.minX > maxX || box.maxZ < minZ || box.minZ > maxZ) continue;
    for (const [x, z] of [
      [box.minX - cornerOffset, box.minZ - cornerOffset],
      [box.maxX + cornerOffset, box.minZ - cornerOffset],
      [box.minX - cornerOffset, box.maxZ + cornerOffset],
      [box.maxX + cornerOffset, box.maxZ + cornerOffset],
    ] as Array<[number, number]>) addNode(x, z);
  }
  const n = nodes.length;
  const distances = new Array<number>(n).fill(Infinity);
  const previous = new Array<number>(n).fill(-1);
  const done = new Array<boolean>(n).fill(false);
  distances[0] = 0;
  for (let iteration = 0; iteration < n; iteration += 1) {
    let u = -1;
    let best = Infinity;
    for (let i = 0; i < n; i += 1) {
      if (!done[i] && distances[i]! < best) {
        best = distances[i]!;
        u = i;
      }
    }
    if (u < 0 || u === 1) break;
    done[u] = true;
    const here = nodes[u]!;
    for (let v = 0; v < n; v += 1) {
      if (done[v] || v === u) continue;
      const there = nodes[v]!;
      if (!segmentClear(here, there)) continue;
      const cost = distances[u]! + Math.hypot(here.x - there.x, here.z - there.z);
      if (cost < distances[v]!) {
        distances[v] = cost;
        previous[v] = u;
      }
    }
  }
  if (!Number.isFinite(distances[1]!)) return undefined;
  const path: OutsideNode[] = [];
  for (let at = 1; at >= 0; at = previous[at]!) {
    path.push(nodes[at]!);
    if (at === 0) break;
    if (previous[at] === -1) return undefined;
  }
  path.reverse();
  return path.map((p) => [p.x, p.y, p.z] as [number, number, number]);
}

/**
 * 490: the shared 488 DAG point route. The 488's resolver (the 489 bot src) is
 * the reference; this shared form takes the view/regions/cabs via options, so
 * the shared `planPath`/`planLegs` add it additively. The start/target resolve
 * to a canonical DAG node/clear endpoint; a blocked start is `start-blocked`;
 * a blocked target is moved to a same-place same-floor clear point or the
 * 402/403 `planWedge`. The baked regions are re-checked at the plan clearance
 * (the 0.45 bake vs the 0.51 plan) and fall back to the 488 visibility/direct.
 * @post the returned points start at `from` and end at the resolved goal.
 */
export function planDagPoint(
  graph: SceneGraph,
  dag: SpatialDAG,
  from: Vec3Like,
  to: Vec3Like,
  gate: (portal: import("../scene-graph.js").ScenePortal) => Gate,
  opts: {
    view: PathView;
    cabs?: readonly CabState[];
    regions?: BakedRegionsFile;
    clearance?: number;
    trace?: (line: string) => void;
  },
): PathPlan {
  const view = opts.view;
  const clearance = opts.clearance ?? 0;
  const cabs = opts.cabs ?? [];
  const inflated = { ...view, pawnRadius: view.pawnRadius + clearance };
  const shut = new Set(view.doors.filter((door) => !door.open).map((door) => door.id));
  const boxes = navBoxes(inflated, graph, shut, cabs);
  const blockedAt = (x: number, y: number, z: number): boolean =>
    boxes.some((box) => capsuleOverlapsAabb(x, y, z, inflated.pawnRadius, inflated.pawnHeight, {
      minX: box.minX,
      maxX: box.maxX,
      minY: box.minY ?? -1e9,
      maxY: box.maxY ?? 1e9,
      minZ: box.minZ,
      maxZ: box.maxZ,
    }));
  if (blockedAt(from.x, from.y, from.z)) {
    opts.trace?.(`DAGPATH start=blocked at=${from.x.toFixed(2)},${from.z.toFixed(2)}`);
    return { ok: false, reason: "start-blocked" };
  }
  const startPlace = placeAt(graph, from.x, from.y, from.z, cabs).id;
  const requestedPlace = placeAt(graph, to.x, to.y, to.z, cabs).id;
  const startFloor = floorHeight(boxes, from.x, from.z, inflated.pawnRadius, from.y, STEP_HEIGHT);
  let goal = { x: to.x, y: to.y, z: to.z };
  let snapped = false;
  if (blockedAt(to.x, to.y, to.z)) {
    // 488: the feet-floor target resolution. A stand above the plan's floor
    // still fails at the start; a same-place blocked target snaps to a clear
    // point on the pawn's floor within 1 m (the old grid's free-cell snap).
    let clearPoint: { x: number; z: number } | undefined;
    if (requestedPlace === startPlace) {
      for (let rad = 0; rad <= 1.0 + 1e-9 && clearPoint === undefined; rad += 0.1) {
        const count = rad < 1e-9 ? 1 : 16;
        for (let k = 0; k < count; k += 1) {
          const angle = (k / count) * Math.PI * 2;
          const x = to.x + Math.cos(angle) * rad;
          const z = to.z + Math.sin(angle) * rad;
          if (placeAt(graph, x, startFloor, z, cabs).id !== requestedPlace) continue;
          if (blockedAt(x, startFloor, z)) continue;
          clearPoint = { x, z };
          break;
        }
      }
    }
    if (clearPoint) {
      goal = { x: clearPoint.x, y: startFloor, z: clearPoint.z };
      snapped = true;
    } else {
      const wedge = planWedge(graph, to, gate, { view, cabs, clearance, maxM: 1.0 });
      if (!wedge.ok) {
        opts.trace?.(`DAGPATH target=blocked at=${to.x.toFixed(2)},${to.z.toFixed(2)} wedge=${wedge.reason}`);
        return { ok: false, reason: "target-blocked" };
      }
      if (wedge.placeId !== requestedPlace) {
        opts.trace?.(`DAGPATH target=blocked at=${to.x.toFixed(2)},${to.z.toFixed(2)} wedge=place:${wedge.placeId}`);
        return { ok: false, reason: "target-blocked" };
      }
      const clear = wedge.points[wedge.points.length - 1]!;
      goal = { x: clear[0], y: clear[1], z: clear[2] };
      snapped = true;
    }
  }
  const targetPlace = placeAt(graph, goal.x, goal.y, goal.z, cabs).id;
  const samePlace = startPlace === targetPlace;
  const regionPoints = samePlace
    ? regionPointPath(opts.regions, targetPlace, from, goal, view, shut)
    : undefined;
  if (regionPoints && targetPlace !== "outside") {
    // 488: the 486 point nav's direct leg is still the right leg when it is
    // clear; the baked inside region at 0.45 can pick a detour.
    const directLen = Math.hypot(goal.x - from.x, goal.z - from.z);
    let directClear = true;
    const samples = Math.max(1, Math.ceil(directLen / 0.25));
    for (let i = 1; i <= samples; i += 1) {
      const t = i / samples;
      const x = from.x + (goal.x - from.x) * t;
      const z = from.z + (goal.z - from.z) * t;
      if (blockedAt(x, startFloor, z) || placeAt(graph, x, startFloor, z, cabs).id !== targetPlace) {
        directClear = false;
        break;
      }
    }
    if (directClear) {
      opts.trace?.(`DAGPATH start=${startPlace} goal=${targetPlace} seq=1 snap=${snapped ? 1 : 0} from=${from.x.toFixed(2)},${from.z.toFixed(2)} to=${goal.x.toFixed(2)},${goal.z.toFixed(2)} points=2 direct=1`);
      return { ok: true, points: [[from.x, from.y, from.z], [goal.x, goal.y, goal.z]], placeId: targetPlace };
    }
  }
  if (regionPoints) {
    const last = regionPoints[regionPoints.length - 1]!;
    if (Math.hypot(last[0] - goal.x, last[2] - goal.z) > 1e-4 &&
        Math.hypot(last[0] - goal.x, last[2] - goal.z) <= 2 &&
        !blockedAt(goal.x, goal.y, goal.z) &&
        placeAt(graph, goal.x, goal.y, goal.z, cabs).id === targetPlace) {
      regionPoints.push([goal.x, goal.y, goal.z]);
    }
    // 490: the 0.45 baked regions are re-checked at the plan clearance (0.51).
    // A blocked region falls back to the outside visibility / the clear-direct
    // / the DAG macro; no rebake of the regions.
    const clear = regionClear(regionPoints, startFloor, boxes, inflated.pawnRadius, inflated.pawnHeight);
    if (clear) {
      opts.trace?.(`DAGPATH start=${startPlace} goal=${targetPlace} region=1 snap=${snapped ? 1 : 0} from=${from.x.toFixed(2)},${from.z.toFixed(2)} to=${goal.x.toFixed(2)},${goal.z.toFixed(2)} points=${regionPoints.length}`);
      return { ok: true, points: regionPoints, placeId: targetPlace };
    }
    opts.trace?.(`DAGPATH start=${startPlace} goal=${targetPlace} region=blocked snap=${snapped ? 1 : 0} from=${from.x.toFixed(2)},${from.z.toFixed(2)} to=${goal.x.toFixed(2)},${goal.z.toFixed(2)} points=${regionPoints.length}`);
  }
  const outsidePoints = samePlace && targetPlace === "outside"
    ? planOutsideVisibility(graph, view, from, goal, startFloor, boxes, inflated.pawnRadius, inflated.pawnHeight, blockedAt)
    : undefined;
  if (outsidePoints) {
    opts.trace?.(`DAGPATH start=${targetPlace} goal=${targetPlace} outside=1 snap=${snapped ? 1 : 0} from=${from.x.toFixed(2)},${from.z.toFixed(2)} to=${goal.x.toFixed(2)},${goal.z.toFixed(2)} points=${outsidePoints.length}`);
    return { ok: true, points: outsidePoints, placeId: targetPlace };
  }
  const start = resolveDagNode(dag, from, startPlace);
  const end = resolveDagNode(dag, goal, targetPlace);
  if (!start || !end) {
    opts.trace?.(`DAGPATH start=${start?.id ?? "none"} goal=${end?.id ?? "none"} no-cell`);
    return { ok: false, reason: "no-cell" };
  }
  const sequence = dagMacroPath(dag, start.id, end.id);
  if (!sequence) {
    opts.trace?.(`DAGPATH start=${start.id} goal=${end.id} no-portal`);
    return { ok: false, reason: "no-portal" };
  }
  const points: Vec3[] = [[from.x, from.y, from.z]];
  for (const id of sequence.slice(1, -1)) {
    const node = dag.byId.get(id)!;
    const b = node.bounds;
    points.push([(b.min.x + b.max.x) / 2, (b.min.y + b.max.y) / 2, (b.min.z + b.max.z) / 2]);
  }
  points.push([goal.x, goal.y, goal.z]);
  opts.trace?.(
    `DAGPATH start=${start.id} goal=${end.id} seq=${sequence.length} snap=${snapped ? 1 : 0} ` +
      `from=${from.x.toFixed(2)},${from.z.toFixed(2)} to=${goal.x.toFixed(2)},${goal.z.toFixed(2)} points=${points.length}`,
  );
  return { ok: true, points, placeId: targetPlace };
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
