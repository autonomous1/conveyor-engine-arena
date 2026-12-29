/**
 * Walks each leg of a portal route. Elevator portals are left out: riding the
 * cab is a later task. With a DAG the 490 additive 488 place route is used
 * (the DAG point route/the baked regions/the open-door straight); without one
 * a place uses a string-pulled region path when it has one, and the occupancy
 * grid otherwise. Both are reused until a door or a cab touches the area.
 */
// ARCHITECTURE: Walks each portal leg of a route — the 490 DAG place route when
//   a DAG is given, the cached grid/region legs otherwise.
// Wiring: server/game.ts plans legs; server/bot-brain.ts uses the same cache.
//   The 491 migrates the follower/server and removes the grid legs.
import type { ArenaView } from "../arena-view.js";
import { doorLeafBox } from "../doors.js";
import type { FloorBox } from "../movements.js";
import type { CabState, SceneGraph, ScenePortal, Vec3 } from "../scene-graph.js";
import type { SpatialDAG } from "../spatial-dag.js";
import { pullString, type DoorAxis } from "./funnel.js";
import { planDagPoint } from "./path.js";
import type { Gate, Route, RouteStep, Vec3Like } from "./route.js";
import {
  createRegionCache,
  findRegionPath,
  indexRegions,
  overlayShutDoors,
  type BakedRegionsFile,
  type RegionCache,
  type RegionGraph,
} from "./regions.js";
import {
  buildGrid,
  findLocalPath,
  type Grid,
} from "./grid.js";
import {
  navBoxes,
  specForCrossing,
  specForPlace,
  type GridArea,
  type PlaceGridSpec,
} from "./nav-boxes.js";

/**
 * Leg Plan type.
 */
export type LegPlan =
  | { ok: true; points: Vec3[] }
  | { ok: false; step: number };

/**
 * Reused occupancy grids and the region overlays beside them.
 */
export type NavCache = {
  /** Live grid, or undefined. Does not create a row. */
  get(key: string): Grid | undefined;
  /** Stores `grid` by reference. `misses` increments only the first time this key is stored. */
  set(key: string, grid: Grid): void;
  /** First-time `set` count. A later `set` of the same key does not increment. */
  misses: number;
  /** Region graphs, keyed like the grids (door-state hash and cab stop). */
  regions: RegionCache;
};

/**
 * Plan Legs Options type.
 */
export type PlanLegsOptions = {
  doorsShut?: ReadonlySet<string>;
  cabs?: readonly CabState[];
  cache?: NavCache;
  cell?: number;
  /** Baked region file. Absent: every place falls back to the occupancy grid. */
  regions?: BakedRegionsFile;
  /**
   * 490: the additive 488 DAG place route. Absent: the grid legs below are
   * retained for the shared follower/server and the bot probePath until the 491.
   */
  dag?: SpatialDAG;
  /** 490: the plan clearance the DAG route re-checks the baked regions at. */
  clearance?: number;
  /** 490: the DAG route's evidence. */
  trace?: (line: string) => void;
};

type NavView = Pick<ArenaView, "aabbs" | "doors" | "pawnRadius" | "pawnHeight">;

/**
 * 490: the shared 488 DAG place route. `planRoute` names the portals; each
 * within-place leg uses the shared DAG point route, and an open door is the
 * baked straight enter/exit segment. The grid legs below are unchanged.
 */
function planDagLegs(
  graph: SceneGraph,
  view: NavView,
  dag: SpatialDAG,
  route: Route,
  from: Vec3Like,
  shut: ReadonlySet<string>,
  opts: PlanLegsOptions,
): LegPlan {
  if (!route.ok) return { ok: false, step: -1 };
  const clearance = opts.clearance ?? 0;
  const points: Vec3[] = [];
  const append = (point: readonly [number, number, number]): void => {
    const tail = points[points.length - 1];
    if (tail && Math.hypot(tail[0] - point[0], tail[2] - point[2]) < 1e-4) return;
    points.push([point[0], point[1], point[2]]);
  };
  const gate = (portal: ScenePortal): Gate => {
    if (portal.kind !== "door") return "open";
    const id = portal.door ?? portal.id;
    if (shut.has(id)) return "closed-unlocked";
    const live = view.doors.find((door) => door.id === id);
    if (live && !live.open) return live.locked === true ? "locked" : "closed-unlocked";
    return "open";
  };
  const localOpts = {
    view,
    cabs: opts.cabs,
    regions: opts.regions,
    clearance,
    trace: opts.trace,
  };
  let prev = { x: from.x, y: from.y, z: from.z };
  for (let index = 0; index < route.steps.length; index += 1) {
    const step = route.steps[index]!;
    if (step.portal.kind === "elevator") continue;
    const local = planDagPoint(
      graph,
      dag,
      prev,
      { x: step.enter[0], y: step.enter[1], z: step.enter[2] },
      gate,
      localOpts,
    );
    if (!local.ok) return { ok: false, step: index };
    for (const point of local.points) append(point);
    if (step.portal.kind === "door" && gate(step.portal) !== "open") return { ok: false, step: index };
    if (step.portal.kind === "door") {
      append([step.enter[0], step.enter[1], step.enter[2]]);
      append([step.exit[0], step.exit[1], step.exit[2]]);
    } else {
      const cross = planDagPoint(
        graph,
        dag,
        { x: step.enter[0], y: step.enter[1], z: step.enter[2] },
        { x: step.exit[0], y: step.exit[1], z: step.exit[2] },
        gate,
        localOpts,
      );
      if (!cross.ok) return { ok: false, step: index };
      for (const point of cross.points) append(point);
    }
    prev = { x: step.exit[0], y: step.exit[1], z: step.exit[2] };
  }
  if (points.length === 0) points.push([from.x, from.y, from.z]);
  return { ok: true, points };
}

/**
 * Creates Nav Cache.
 */
export function createNavCache(): NavCache {
  const grids = new Map<string, Grid>();
  const cache: NavCache = {
    misses: 0,
    regions: createRegionCache(),
    get(key) {
      return grids.get(key);
    },
    set(key, grid) {
      if (!grids.has(key)) cache.misses += 1;
      grids.set(key, grid);
    },
  };
  return cache;
}

/**
 * plan Legs.
 */
export function planLegs(
  graph: SceneGraph,
  view: NavView,
  route: Route,
  from: Vec3Like,
  opts: PlanLegsOptions = {},
): LegPlan {
  if (!route.ok) return { ok: false, step: -1 };
  const shut = opts.doorsShut ?? shutDoors(view);
  if (opts.dag) return planDagLegs(graph, view, opts.dag, route, from, shut, opts);
  const cache = opts.cache ?? createNavCache();
  const cell = opts.cell ?? 0.25;
  const regions = opts.regions ? indexRegions(opts.regions) : undefined;
  let boxes: FloorBox[] | undefined;
  const obstacles = (): readonly FloorBox[] => (boxes ??= navBoxes(view, graph, shut, opts.cabs));
  const points: Vec3[] = [];
  let prevX = from.x;
  let prevY = from.y;
  let prevZ = from.z;

  for (let stepIndex = 0; stepIndex < route.steps.length; stepIndex += 1) {
    const step = route.steps[stepIndex]!;
    if (step.portal.kind === "elevator") continue;
    const axis = doorFreeAxis(step);
    const inside = walk(
      cache,
      graph,
      view,
      obstacles,
      shut,
      opts.cabs,
      cell,
      regions,
      specForPlace(graph, step.from),
      step.from,
      prevX,
      prevY,
      prevZ,
      step.enter[0],
      step.enter[1],
      step.enter[2],
      axis,
    );
    if (!inside) return { ok: false, step: stepIndex };
    append(points, inside);
    const crossed = doorStraight(step, shut) ?? walk(
      cache,
      graph,
      view,
      obstacles,
      shut,
      opts.cabs,
      cell,
      regions,
      specForCrossing(graph, step.from, step.to),
      undefined,
      step.enter[0],
      step.enter[1],
      step.enter[2],
      step.exit[0],
      step.exit[1],
      step.exit[2],
      undefined,
    );
    if (!crossed) return { ok: false, step: stepIndex };
    append(points, crossed);
    prevX = step.exit[0];
    prevY = step.exit[1];
    prevZ = step.exit[2];
  }
  if (points.length === 0) points.push([from.x, from.y, from.z]);
  return { ok: true, points };
}

/**
 * An open door's gap is only about a capsule wide, so the occupancy grid often
 * has no cell path through it, and when another gap is open it can find a long
 * way round instead. The enter and exit points are baked door pockets, so the
 * straight segment between them is the walk through the gap. A shut door gets
 * nothing: the route gate has already refused it.
 */
function doorStraight(step: RouteStep, shut: ReadonlySet<string>): Vec3[] | undefined {
  if (step.portal.kind !== "door") return undefined;
  if (shut.has(step.portal.door ?? step.portal.id)) return undefined;
  return [
    [step.enter[0], step.enter[1], step.enter[2]],
    [step.exit[0], step.exit[1], step.exit[2]],
  ];
}

function doorFreeAxis(step: RouteStep): DoorAxis {
  const dx = Math.abs(step.enter[0] - step.exit[0]);
  const dz = Math.abs(step.enter[2] - step.exit[2]);
  return dx >= dz ? "z" : "x";
}

function walk(
  cache: NavCache,
  graph: SceneGraph,
  view: NavView,
  obstacles: () => readonly FloorBox[],
  shut: ReadonlySet<string>,
  cabs: readonly CabState[] | undefined,
  cell: number,
  regions: Map<string, RegionGraph> | undefined,
  spec: PlaceGridSpec | undefined,
  placeId: string | undefined,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  doorAxis: DoorAxis | undefined,
): Vec3[] | undefined {
  if (!spec) return undefined;
  if (placeId) {
    const pulled = pullPlace(cache, view, regions, shut, placeId, spec, x0, y0, z0, x1, y1, z1, doorAxis);
    if (pulled) return pulled;
  }
  const grid = cachedGrid(cache, graph, view, obstacles, shut, cabs, cell, spec);
  return findLocalPath(grid, { x: x0, z: z0 }, { x: x1, z: z1 });
}

/**
 * True when a polyline enters a vertical block polygon. Endpoints are tested
 * with a ray cast and segments with a proper edge-crossing test; y is ignored.
 * @post True for an endpoint inside a block and for a chord that crosses one
 *       with both endpoints outside.
 */
export function polylineHitsBlocks(
  points: ReadonlyArray<readonly [number, number, number]>,
  blocks: ReadonlyArray<ReadonlyArray<readonly [number, number]>>,
): boolean {
  for (const poly of blocks) {
    if (poly.length < 3) continue;
    for (const point of points) {
      if (pointInPolygon(point[0], point[2], poly)) return true;
    }
    for (let i = 0; i < points.length - 1; i += 1) {
      const a = points[i]!;
      const b = points[i + 1]!;
      for (let j = 0; j < poly.length; j += 1) {
        const c = poly[j]!;
        const d = poly[(j + 1) % poly.length]!;
        if (segmentsCross(a[0], a[2], b[0], b[2], c[0], c[1], d[0], d[1])) return true;
      }
    }
  }
  return false;
}

function pointInPolygon(x: number, z: number, poly: ReadonlyArray<readonly [number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i, i += 1) {
    const xi = poly[i]![0];
    const zi = poly[i]![1];
    const xj = poly[j]![0];
    const zj = poly[j]![1];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

function segmentsCross(
  ax: number, az: number, bx: number, bz: number,
  cx: number, cz: number, dx: number, dz: number,
): boolean {
  const orient = (px: number, pz: number, qx: number, qz: number, rx: number, rz: number): number =>
    (qx - px) * (rz - pz) - (qz - pz) * (rx - px);
  const d1 = orient(ax, az, bx, bz, cx, cz);
  const d2 = orient(ax, az, bx, bz, dx, dz);
  const d3 = orient(cx, cz, dx, dz, ax, az);
  const d4 = orient(cx, cz, dx, dz, bx, bz);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

function pullPlace(
  cache: NavCache,
  view: NavView,
  regions: Map<string, RegionGraph> | undefined,
  shut: ReadonlySet<string>,
  placeId: string,
  spec: PlaceGridSpec,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  doorAxis: DoorAxis | undefined,
): Vec3[] | undefined {
  const base = regions?.get(placeId);
  if (!base || base.regions.length === 0) return undefined;
  const key = `${placeId}|${[...shut].sort().join(",")}`;
  let graph = cache.regions.get(key);
  if (!graph) {
    graph = overlayShutDoors(base, view.doors, shut);
    cache.regions.set(key, graph);
  }
  const found = findRegionPath(graph, [x0, y0, z0], [x1, y1, z1]);
  if (!found) return undefined;
  const points = pullString(found, doorAxis);
  if (points.length === 0) return undefined;
  if (polylineHitsBlocks(points, spec.block)) return undefined;
  return points;
}

function cachedGrid(
  cache: NavCache,
  graph: SceneGraph,
  view: NavView,
  obstacles: () => readonly FloorBox[],
  shut: ReadonlySet<string>,
  cabs: readonly CabState[] | undefined,
  cell: number,
  spec: PlaceGridSpec,
): Grid {
  const key = gridKey(graph, view, shut, cabs, cell, spec);
  const hit = cache.get(key);
  if (hit) return hit;
  const grid = buildGrid(spec.area, obstacles(), {
    cell,
    radius: view.pawnRadius,
    height: view.pawnHeight,
    baseY: spec.baseY,
    block: spec.block,
  });
  cache.set(key, grid);
  return grid;
}

function gridKey(
  graph: SceneGraph,
  view: NavView,
  shut: ReadonlySet<string>,
  cabs: readonly CabState[] | undefined,
  cell: number,
  spec: PlaceGridSpec,
): string {
  const area = spec.area;
  return [
    area.minX,
    area.maxX,
    area.minZ,
    area.maxZ,
    spec.baseY,
    cell,
    view.pawnRadius,
    view.pawnHeight,
    doorKey(view, shut, area),
    cabStamp(graph, area, cabs),
    polygonKey(spec.block),
  ].join("|");
}

function doorKey(view: NavView, shut: ReadonlySet<string>, area: GridArea): string {
  const ids: string[] = [];
  for (const door of view.doors) {
    if (!shut.has(door.id)) continue;
    if (!hitsArea(doorLeafBox(door), area, view.pawnRadius)) continue;
    ids.push(door.id);
  }
  ids.sort();
  return ids.join(",");
}

function cabStamp(graph: SceneGraph, area: GridArea, cabs: readonly CabState[] | undefined): string {
  if (!cabs || cabs.length === 0) return "";
  const parts: string[] = [];
  for (const shaft of graph.shafts) {
    if (shaft.bounds.maxX < area.minX || shaft.bounds.minX > area.maxX) continue;
    if (shaft.bounds.maxZ < area.minZ || shaft.bounds.minZ > area.maxZ) continue;
    const cab = cabs.find((item) => item.id === shaft.id);
    if (!cab) {
      parts.push(`${shaft.id}:none`);
      continue;
    }
    parts.push(`${shaft.id}@${cab.at}:${Math.round(cab.y * 1000)}`);
  }
  parts.sort();
  return parts.join(",");
}

function polygonKey(blocks: ReadonlyArray<ReadonlyArray<readonly [number, number]>>): string {
  return blocks.map((poly) => poly.map((point) => `${point[0]},${point[1]}`).join(";")).join("|");
}

function hitsArea(box: { minX: number; maxX: number; minZ: number; maxZ: number }, area: GridArea, pad: number): boolean {
  const minX = Math.min(box.minX, box.maxX);
  const maxX = Math.max(box.minX, box.maxX);
  const minZ = Math.min(box.minZ, box.maxZ);
  const maxZ = Math.max(box.minZ, box.maxZ);
  return maxX >= area.minX - pad && minX <= area.maxX + pad && maxZ >= area.minZ - pad && minZ <= area.maxZ + pad;
}

function shutDoors(view: NavView): ReadonlySet<string> {
  const shut = new Set<string>();
  for (const door of view.doors) {
    if (!door.open) shut.add(door.id);
  }
  return shut;
}

function append(out: Vec3[], extra: readonly Vec3[]): void {
  for (const point of extra) {
    const last = out[out.length - 1];
    if (last && Math.abs(last[0] - point[0]) < 1e-4 && Math.abs(last[2] - point[2]) < 1e-4) {
      last[1] = point[1];
      continue;
    }
    out.push([point[0], point[1], point[2]]);
  }
}
