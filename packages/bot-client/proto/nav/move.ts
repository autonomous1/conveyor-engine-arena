// ARCHITECTURE: The R2 low-level movement helpers: the walk/stand/thread constants, the moved geometry/pure
//   helpers, `createWalker`, and the R2d bot-local follower at the walker's `makeFollow` site (the 351
//   migration wires the per-run velocity book and the `doctrine.nav.*` tunables).
// Wiring: `service.ts` wraps `createWalker` in `LowLevelNav`, creates one `VelocityBook` per run and passes
//   it in; the walker's `makeFollow` calls `createBotFollower` with the doctrine.nav tunables; `navigate.ts`
//   imports the seam helpers; `brain.ts` imports the attack/loop helpers and re-exports the test surface.
// Order: `createWalker(state)` captures the per-run state; the helpers are stateless except for the passed
//   state/portals; no walk is started here.
// Invariants: the R2d functional R2 exit rows (2-bot 2/2/0.714, 8-bot door 6/8/0.34, 8-bot cover 6/8, 16-bot
//   30 s 16/16/25 s 15/16) are the R2 baseline; the R1 final rows are the R1 baseline; the 344 fallback
//   deletion removed the chooseStand fallback and the walkToPlace special cases; the 327/328/267 constants
//   remain; no new planner/fallback/tunable beyond the `doctrine.nav` schema keys.
import type { BotSession } from "../connection.js";
import { shutDoorBoxes, type BrainDoctrine } from "../brain-json.js";
import { doorPassage, doorStand, type FollowInput, type FollowPawn, type Passage, type Pose } from "../../../../src/shared/nav/follow.js";
import { createBotFollower, type BotFollower, type FollowerBox } from "./follow.js";
import type { VelocityBook } from "./velocity.js";
import { createNavCache } from "../../../../src/shared/nav/legs.js";
import type { PathPlan } from "../../../../src/shared/nav/path.js";
import { findRegionPath, overlayShutDoors, regionsOf } from "../../../../src/shared/nav/regions.js";
import { pullString } from "../../../../src/shared/nav/funnel.js";
import type { BakedRegionsFile } from "../../../../src/shared/nav/regions.js";
import { planRoute, type Gate } from "../../../../src/shared/nav/route.js";
import { capsuleOverlapsAabb, pickupBoxSource, type PickupPlacement } from "../../../../src/shared/pickups.js";
import { placeAt, type SceneGraph, type ScenePortal } from "../../../../src/shared/scene-graph.js";
import { nodeAt, type SpatialDAG, type SpatialNode } from "../../../../src/shared/spatial-dag.js";
import { dagColliderFor, exceptionAabbs, noteCollisionBoxes, noteExceptionTest, noteNavView, noteStandFree } from "./dag-collision.js";
import type { Triple, Walk, DoorThreadGeometry, DoorThreadStep } from "./types.js";

// ---------------------------------------------------------------------------
// 515/516: the DAG macro/query counters and the DAG macro cache. The 516
// removed the AABB navigation/static-box/outside-visibility caches; the DAG
// is the navigation, and the DAG macro cache is the retained 515 query cache.
// ---------------------------------------------------------------------------
export type DagQueryStats = {
  planPointDag: number;
  planDagLegs: number;
  dagMacroCalls: number;
  dagMacroCacheHits: number;
  dagMacroCacheMisses: number;
  dagMacroScanned: number;
};
/** 515: the cache POC is the default; CE_DAG_CACHE=0 is the 514 no-cache control. */
const DAG_CACHE = process.env.CE_DAG_CACHE !== "0";
const DAG_STATS: DagQueryStats = {
  planPointDag: 0,
  planDagLegs: 0,
  dagMacroCalls: 0,
  dagMacroCacheHits: 0,
  dagMacroCacheMisses: 0,
  dagMacroScanned: 0,
};
/** 515: a cumulative snapshot for the per-seat `DAGSTATS` log (no reset). */
export function dagStatsSnapshot(): DagQueryStats {
  return { ...DAG_STATS };
}
type DagMacroCacheEntry = { sequence: string[] };
const DAG_MACRO_CACHE = new Map<string, DagMacroCacheEntry>();
const DAG_MACRO_CACHE_MAX = 256;

export function staticDagKey(session: BotSession): string {
  return session.world.spatialDagHash() ?? session.world.sceneGraphHash() ?? "local";
}

/** 267: the thread's lookahead to the centerline point (research §6). */
export const THREAD_LOOKAHEAD = 0.4;
/** 267: the threading input scale inside the door aperture. */
export const THREAD_SPEED_SCALE = 0.27;

/** 267: the distance to the wall plane at which threading engages. */
export const THREAD_ENTER_M = 1.5;

/** 267: the distance past the wall plane at which threading completes. */
export const THREAD_EXIT_M = 0.25;

/** 267: the per-step re-thread cap. */
export const THREAD_MAX_RETHREAD = 3;

/** 267: the minimum free half-width for a threadable passage. */
export const THREAD_MIN_HALF = 0.025;

/**
 * 267: the clear wall gap at the portal line (the review's 1.070 vs the 1.073
 * portal width). Projects the wall boxes near the wall plane onto the portal's
 * lateral axis and takes the nearest pair on either side; min with the width.
 * @internal Exported for test/nav-passage.test.ts.
 * @post The exact gap when the two wall boxes give a plausible (> 0.3 m) pair,
 *       min with the portal width; otherwise the width and a `GAP fallback`
 *       line when a logger is supplied (a missed gap is a data note, not a
 *       silent pass).
 * @why 267's live portalGap returned the portal width; the exact physical gap is
 *      the input to the 5 mm-inset passage.
 * @invariant The gap is the wall gap, not the portal width
 *            (test: portalGap_returns_the_wall_gap_not_the_width).
 */
export function portalGap(
  aabbs: ReadonlyArray<{ minX: number; maxX: number; minZ: number; maxZ: number; minY?: number; maxY?: number }>,
  portal: ScenePortal,
  wall: { x: number; z: number },
  log?: (line: string) => void,
): number {
  const ax = portal.at.a[0];
  const az = portal.at.a[2];
  const bx = portal.at.b[0];
  const bz = portal.at.b[2];
  const len = Math.hypot(bx - ax, bz - az);
  if (!(len > 1e-6)) return portal.width;
  const ux = (bx - ax) / len;
  const uz = (bz - az) / len;
  const nx = -uz;
  const nz = ux;
  let neg = -Infinity;
  let pos = Infinity;
  for (const box of aabbs) {
    if ((box.maxY ?? 0) < 1.0) continue;
    const dx = Math.max(box.minX - wall.x, 0, wall.x - box.maxX);
    const dz = Math.max(box.minZ - wall.z, 0, wall.z - box.maxZ);
    if (Math.hypot(dx, dz) > 2.5) continue;
    let mn = Infinity;
    let mx = -Infinity;
    for (const [x, z] of [
      [box.minX, box.minZ],
      [box.maxX, box.minZ],
      [box.minX, box.maxZ],
      [box.maxX, box.maxZ],
    ] as const) {
      const n = (x - wall.x) * nx + (z - wall.z) * nz;
      mn = Math.min(mn, n);
      mx = Math.max(mx, n);
    }
    if (mx < -0.01) neg = Math.max(neg, mx);
    else if (mn > 0.01) pos = Math.min(pos, mn);
  }
  const gap = pos - neg;
  if (gap > 0.3 && Number.isFinite(gap)) return Math.min(gap, portal.width);
  log?.(`GAP fallback portal=${portal.door ?? portal.id} width=${portal.width.toFixed(3)}`);
  return portal.width;
}

/**
 * Is the point capsule-clear of the static scene?
 * @internal Exported for test/nav-stand.test.ts and test/bot-brain-team.test.ts.
 * @post True when no static DAG triangle and no exception AABB overlaps the pawn
 *       capsule at (x, z, y); a box's missing y bounds use 0/pawnHeight;
 *       `clearance` widens the radius.
 * @invariant The s1 default stand is on a step
 *            (test: standFree_rejects_the_s1_step_point).
 * @why 287: the door approach checks the stand at `pawnRadius + walkClearanceM`,
 *      the landing fallback still at the bare radius.
 * @why 520: the static buildings/rooms source is the spatialDAG (the same 2.5D
 *      capsule as capsuleOverlapsAabb); only the props/pickups/lifts/generic
 *      AABB exception stays a box test. The rooms/slabs are not in the current
 *      DAG chunk — that is the measured 520 gap, not a reason to keep the
 *      static placement AABBs.
 */
export function standFree(session: BotSession, x: number, z: number, y: number, clearance = 0): boolean {
  noteStandFree();
  const radius = session.world.pawnRadius + clearance;
  // capsuleOverlapsAabb adds its 1e-3 touch slop; mirror it on the DAG query so
  // the static source is the same capsule the old AABB test measured.
  if (dagColliderFor(session.world).staticBlocked(x, y, z, radius + 1e-3, session.world.pawnHeight, 0)) return false;
  for (const box of exceptionAabbs(session.world)) {
    const hit = capsuleOverlapsAabb(x, y, z, radius, session.world.pawnHeight, {
      minX: box.minX,
      maxX: box.maxX,
      minY: box.minY ?? 0,
      maxY: box.maxY ?? session.world.pawnHeight,
      minZ: box.minZ,
      maxZ: box.maxZ,
    });
    noteExceptionTest(hit);
    if (hit) return false;
  }
  return true;
}

/**
 * A capsule-free stand on `place`'s landing, stepping 0.2 m from the default
 * door stand toward the leaf until free.
 * @internal Exported for test/nav-stand.test.ts.
 * @post Undefined when the door/scene graph is missing or no side is on the
 *       place; otherwise a capsule-free point on the requested place.
 * @why 261: the s1 default inward stand sits on the first step; the landing is
 *      1.43 m deep and the direct crossing ends on it.
 * @invariant The s1 landing stand is capsule-free
 *            (test: landingStand_returns_a_free_s1_landing).
 */
export function landingStand(session: BotSession, doorId: string, place: string): { x: number; y: number; z: number } | undefined {
  const body = session.world.doorBody(doorId);
  const graph = session.world.sceneGraph();
  if (!body || !graph) return undefined;
  for (const side of ["in", "out"] as const) {
    const stand = doorStand(body, side);
    if (placeAt(graph, stand.x, stand.y, stand.z).id !== place) continue;
    const dx = body.position[0] - stand.x;
    const dz = body.position[2] - stand.z;
    const len = Math.hypot(dx, dz) || 1;
    for (let t = 0; t <= len; t += 0.2) {
      const x = stand.x + (dx / len) * t;
      const z = stand.z + (dz / len) * t;
      if (standFree(session, x, z, stand.y)) return { x, y: stand.y, z };
    }
  }
  return undefined;
}

/**
 * The 269 shut-leaf stand override: a shut door whose named stand is on the far
 * side must be approached from the pawn's side.
 * @internal Exported for test/nav-stand.test.ts.
 * @post undefined (keep the named stand) unless the door is shut, both places
 *       are known and differ, and the re-chosen near stand is on the pawn's
 *       place; otherwise the pawn-side stand.
 * @why 269: the -0-7 step names the hall side while the pawn is outside; the
 *      walk to that stand is planLegs `no-portal` and wedges.
 * @invariant A shut door's stand is on the pawn's side
 *            (test: shutNearStand_picks_the_pawn_side_on_a_shut_door).
 */
export function shutNearStand(
  shut: boolean,
  herePlace: string | undefined,
  standPlace: string | undefined,
  near: { x: number; y: number; z: number } | undefined,
  nearPlace: string | undefined,
): { x: number; y: number; z: number } | undefined {
  if (!shut || herePlace === undefined || standPlace === undefined || standPlace === herePlace) return undefined;
  if (near === undefined || nearPlace !== herePlace) return undefined;
  return near;
}

/**
 * The compiled door wins: a shut leaf gates its portal, locked beats closed.
 * 307: the portal's `door` is the door-SET base id (`…-22`, a locked row); the
 * crossing leaf is `…-22-0`. Reading only the base made every closed-door plan
 * refuse `door-locked` on an arena whose leaves are all unlocked (307-match7).
 */
export function doorGate(session: BotSession): (portal: ScenePortal) => Gate {
  return (portal) => {
    if (portal.kind !== "door") return "open";
    const base = portal.door ?? portal.id;
    const door = session.world.door(base) ?? session.world.door(`${base}-0`);
    if (!door) {
      // No door row at all: the leaf governs when the world knows one.
      if (session.world.door(`${base}-0`) !== undefined) return "closed-unlocked";
      return portal.locked === true ? "locked" : "closed-unlocked";
    }
    if (door.open) return "open";
    if (door.locked) return "locked";
    return "closed-unlocked";
  };
}

/** The current pose's other pawns in the follower's input shape. */
export function otherPawns(session: BotSession): FollowPawn[] {
  const radius = session.world.pawnRadius;
  return session.world.others().map((pawn) => ({ id: pawn.id, x: pawn.x, z: pawn.z, radius }));
}

/** The session's baked regions file, when the world exposes one. */
export function bakedRegions(session: BotSession): BakedRegionsFile | undefined {
  const read = (session.world as { regions?: () => BakedRegionsFile | undefined }).regions;
  return read ? read() : undefined;
}

/** The navigation view: the exception AABBs and doors with the omitted sources filtered. */
export function navView(session: BotSession, omit: ReadonlySet<string>) {
  noteNavView();
  const bodies = session.world.doors();
  const byId = new Map(bodies.map((door) => [door.id, door]));
  // 481: the pickup trigger boxes are not walls. The 488 narrows the 481
  // all-`-box` skip to the actual pickup trigger sources: a building/prop
  // `-box` (the crate-top stand) stays a wall/floor, while the pickup trigger
  // box does not false-block the arm/reload.
  // 520: the static buildings/rooms source is the spatialDAG; only the
  // exception list (props/pickups, lifts, generic) is filtered here.
  const pickupTriggers = new Set((session.world.pickupPlacements?.() ?? []).map((item) => pickupBoxSource(item.id)));
  return {
    aabbs: exceptionAabbs(session.world).filter((box) => {
      const source = box.source ?? "";
      if (pickupTriggers.has(source) || source === "aabb") return false;
      return !source || !omit.has(source);
    }),
    doors: doorList(session).map((door) => {
      const live = byId.get(door.id);
      return live ? { ...door, open: live.open, locked: live.locked } : door;
    }),
    pawnRadius: session.world.pawnRadius,
    pawnHeight: session.world.pawnHeight,
  };
}

/**
 * Resolve a point to the canonical DAG node: the smallest containing node,
 * followed by the byId canonical entry (the outside parent/leaf duplicate
 * resolves to the leaf with the adjacency), and a nearest-adjacent fallback
 * when the point is just outside every node's bounds.
 */
function resolveDagNode(dag: SpatialDAG, point: { x: number; y: number; z: number }, prefer?: string): SpatialNode | undefined {
  if (prefer !== undefined) {
    const node = dag.byId.get(prefer);
    if (node) return node;
  }
  const at = nodeAt(dag, point);
  if (at) {
    const canonical = dag.byId.get(at.id);
    if (canonical) return canonical;
    return at;
  }
  const distance = (node: SpatialNode): number => {
    const b = node.bounds;
    const dx = point.x < b.min.x ? b.min.x - point.x : point.x > b.max.x ? point.x - b.max.x : 0;
    const dy = point.y < b.min.y ? b.min.y - point.y : point.y > b.max.y ? point.y - b.max.y : 0;
    const dz = point.z < b.min.z ? b.min.z - point.z : point.z > b.max.z ? point.z - b.max.z : 0;
    return Math.hypot(dx, dy, dz);
  };
  const rank = (node: SpatialNode): number => {
    const b = node.bounds;
    return Math.hypot(b.max.x - b.min.x, b.max.y - b.min.y, b.max.z - b.min.z);
  };
  let best: { node: SpatialNode; d: number; size: number } | undefined;
  for (const node of dag.byId.values()) {
    if (node.adjacency.length === 0) continue;
    const d = distance(node);
    const size = rank(node);
    if (!best || d < best.d - 1e-9 || (Math.abs(d - best.d) <= 1e-9 && size < best.size)) best = { node, d, size };
  }
  if (best) return best.node;
  for (const node of dag.byId.values()) {
    const d = distance(node);
    const size = rank(node);
    if (!best || d < best.d - 1e-9 || (Math.abs(d - best.d) <= 1e-9 && size < best.size)) best = { node, d, size };
  }
  return best?.node;
}

/** The macro DAG path between two nodes (the place-graph adjacency). */
function dagMacroPath(dag: SpatialDAG, start: string, goal: string, cacheKey?: string): string[] | undefined {
  DAG_STATS.dagMacroCalls += 1;
  const key = cacheKey === undefined ? undefined : `${cacheKey}|${start}|${goal}`;
  if (key !== undefined) {
    const hit = DAG_MACRO_CACHE.get(key);
    if (hit !== undefined) {
      DAG_STATS.dagMacroCacheHits += 1;
      return [...hit.sequence];
    }
    DAG_STATS.dagMacroCacheMisses += 1;
  }
  const result = ((): string[] | undefined => {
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
      DAG_STATS.dagMacroScanned += 1;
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
  })();
  if (key !== undefined && result !== undefined) {
    DAG_MACRO_CACHE.set(key, { sequence: [...result] });
    if (DAG_MACRO_CACHE.size > DAG_MACRO_CACHE_MAX) {
      const first = DAG_MACRO_CACHE.keys().next().value;
      if (first !== undefined) DAG_MACRO_CACHE.delete(first);
    }
  }
  return result;
}


/** The 488 inside-place route: reuse the baked region graph (grid-free). */
function regionPointPath(
  session: BotSession,
  graph: SceneGraph,
  placeId: string,
  from: { x: number; y: number; z: number },
  goal: { x: number; y: number; z: number },
  view: ReturnType<typeof navView>,
  shut: ReadonlySet<string>,
): Array<[number, number, number]> | undefined {
  const file = bakedRegions(session);
  if (!file) return undefined;
  const base = regionsOf(file, placeId);
  if (!base) return undefined;
  const region = overlayShutDoors(base, view.doors, shut);
  const found = findRegionPath(region, [from.x, from.y, from.z], [goal.x, goal.y, goal.z]);
  if (!found) return undefined;
  const points = pullString(found, undefined).map((p) => [p[0], p[1], p[2]] as [number, number, number]);
  if (points.length === 0) return undefined;
  if (Math.hypot(points[0]![0] - from.x, points[0]![2] - from.z) > 1e-4) points.unshift([from.x, from.y, from.z]);
  return points;
}

/**
 * 488: the proto place route. `planRoute` names the portals; each within-place
 * leg uses the baked regions/outside route (`planPointDag`), and an open door
 * is the baked straight enter/exit segment. The shared grid `planLegs` is the
 * 489's migration; this route is the POC design.
 */
/**
 * 516: the DAG-only point planner. No AABB start/target/wedge/outside
 * visibility: the spatial DAG's region path (the 488 baked place/outside
 * route) or the DAG macro is the route; the follower's exact capsule/AABB
 * collision and the DAG sensor/gap are the local (the 509/510 contract).
 * The 515 DAG macro cache stays; the 515 outside AABB cache and the 486 AABB
 * view/static-box cache are removed.
 *
 * @post The returned points start at `from`; a same-place route uses the
 *       baked region path; otherwise the DAG macro (the outside DAG node has
 *       no subgoals); no occupancy grid and no AABB route/plan is built.
 */
export function planPointDag(
  session: BotSession,
  graph: SceneGraph,
  from: { x: number; y: number; z: number },
  to: { x: number; y: number; z: number },
  gate: (portal: ScenePortal) => Gate,
  opts: { omit?: ReadonlySet<string>; clearance?: number; trace?: (line: string) => void } = {},
): PathPlan {
  DAG_STATS.planPointDag += 1;
  const dag = session.world.spatialDag();
  if (!dag) return { ok: false, reason: "no-cell" };
  const omit = opts.omit ?? new Set<string>();
  const cabs = session.world.cabs?.() ?? [];
  const view = navView(session, omit);
  const shut = new Set(view.doors.filter((door) => !door.open).map((door) => door.id));
  const startPlace = placeAt(graph, from.x, from.y, from.z, cabs).id;
  const targetPlace = placeAt(graph, to.x, to.y, to.z, cabs).id;
  const samePlace = startPlace === targetPlace;
  const regionPoints = samePlace
    ? regionPointPath(session, graph, targetPlace, from, to, view, shut)
    : undefined;
  if (regionPoints) {
    const last = regionPoints[regionPoints.length - 1]!;
    if (Math.hypot(last[0] - to.x, last[2] - to.z) > 1e-4 &&
        Math.hypot(last[0] - to.x, last[2] - to.z) <= 2 &&
        placeAt(graph, to.x, to.y, to.z, cabs).id === targetPlace) {
      regionPoints.push([to.x, to.y, to.z]);
    }
    opts.trace?.(`DAGPATH start=${startPlace} goal=${targetPlace} region=1 from=${from.x.toFixed(2)},${from.z.toFixed(2)} to=${to.x.toFixed(2)},${to.z.toFixed(2)} points=${regionPoints.length}`);
    return { ok: true, points: regionPoints, placeId: targetPlace };
  }
  const start = resolveDagNode(dag, from, startPlace);
  const end = resolveDagNode(dag, to, targetPlace);
  if (!start || !end) {
    opts.trace?.(`DAGPATH start=${start?.id ?? "none"} goal=${end?.id ?? "none"} no-cell`);
    return { ok: false, reason: "no-cell" };
  }
  const sequence = dagMacroPath(dag, start.id, end.id, DAG_CACHE ? staticDagKey(session) : undefined);
  if (!sequence) {
    opts.trace?.(`DAGPATH start=${start.id} goal=${end.id} no-portal`);
    return { ok: false, reason: "no-portal" };
  }
  const points: Array<[number, number, number]> = [[from.x, from.y, from.z]];
  for (const id of sequence.slice(1, -1)) {
    const node = dag.byId.get(id)!;
    const b = node.bounds;
    points.push([(b.min.x + b.max.x) / 2, (b.min.y + b.max.y) / 2, (b.min.z + b.max.z) / 2]);
  }
  points.push([to.x, to.y, to.z]);
  opts.trace?.(
    `DAGPATH start=${start.id} goal=${end.id} seq=${sequence.length} from=${from.x.toFixed(2)},${from.z.toFixed(2)} to=${to.x.toFixed(2)},${to.z.toFixed(2)} points=${points.length}`,
  );
  return { ok: true, points, placeId: targetPlace };
}

function planDagLegs(
  session: BotSession,
  graph: SceneGraph,
  route: ReturnType<typeof planRoute>,
  from: { x: number; y: number; z: number },
  clearance: number,
  gate: (portal: ScenePortal) => Gate,
  trace?: (line: string) => void,
): { ok: true; points: Array<[number, number, number]> } | { ok: false; step: number } {
  DAG_STATS.planDagLegs += 1;
  if (!route.ok) return { ok: false, step: -1 };
  const points: Array<[number, number, number]> = [];
  const append = (point: [number, number, number]): void => {
    const tail = points[points.length - 1];
    if (tail && Math.hypot(tail[0] - point[0], tail[2] - point[2]) < 1e-4) return;
    points.push(point);
  };
  let prev = from;
  for (let index = 0; index < route.steps.length; index += 1) {
    const step = route.steps[index]!;
    if (step.portal.kind === "elevator") continue;
    const local = planPointDag(session, graph, prev, { x: step.enter[0], y: step.enter[1], z: step.enter[2] }, gate, {
      clearance,
      trace,
    });
    if (!local.ok) return { ok: false, step: index };
    for (const point of local.points) append(triple(point));
    if (step.portal.kind === "door" && gate(step.portal) !== "open") return { ok: false, step: index };
    if (step.portal.kind === "door") {
      append([step.enter[0], step.enter[1], step.enter[2]]);
      append([step.exit[0], step.exit[1], step.exit[2]]);
    } else {
      const cross = planPointDag(session, graph, { x: step.enter[0], y: step.enter[1], z: step.enter[2] }, {
        x: step.exit[0],
        y: step.exit[1],
        z: step.exit[2],
      }, gate, { clearance, trace });
      if (!cross.ok) return { ok: false, step: index };
      for (const point of cross.points) append(triple(point));
    }
    prev = { x: step.exit[0], y: step.exit[1], z: step.exit[2] };
  }
  if (points.length === 0) points.push([from.x, from.y, from.z]);
  return { ok: true, points };
}

function doorList(session: BotSession): Array<{
  id: string;
  model: string;
  position: [number, number, number];
  yaw: number;
  hinge: "left" | "right";
  size: [number, number, number];
  open: boolean;
  locked: boolean;
  key?: string;
}> {
  const out = [];
  for (const state of session.world.doors()) {
    const body = session.world.doorBody(state.id);
    if (!body) continue;
    out.push({
      ...body,
      open: state.open,
      locked: state.locked,
    });
  }
  if (out.length > 0) return out;
  return [];
}

/**
 * 391: the live exception collision boxes for the follower's exact capsule probe. The static
 * buildings/rooms source is the spatialDAG (520); the filter keeps the 516 shell sampler: pickup
 * trigger boxes and generic aabb metadata are not walls, and the props were already excluded.
 */
export function collisionBoxes(session: BotSession): FollowerBox[] {
  // 516: the follower's collision-box list (the 509/510 contract); no static
  // box cache. The exact capsule/AABB probes remain in follow.ts.
  noteCollisionBoxes();
  const out: FollowerBox[] = [];
  for (const box of exceptionAabbs(session.world)) {
    const source = (box as { source?: string }).source ?? "";
    if (source.endsWith("-box") || source === "aabb") continue;
    out.push({
      minX: box.minX,
      maxX: box.maxX,
      minY: box.minY ?? 0,
      maxY: box.maxY ?? 0,
      minZ: box.minZ,
      maxZ: box.maxZ,
      // 485: carry the wall/source id to the follower's contact telemetry.
      source,
    });
  }
  return out;
}

/** Normalize a path point (tuple or named) to the triple form. */
export function triple(point: Triple | { x: number; y: number; z: number }): Triple {
  if (Array.isArray(point)) return [point[0], point[1], point[2]];
  return [point.x, point.y, point.z];
}

/**
 * 267: build the corridor from the portal `at` line and the wall gap.
 * @internal Exported for test/bot-brain-team.test.ts and the matrix probe.
 * @post The half-width is `(gap - 2·radius)/2 - 0.005`; undefined when it is
 *       ≤ THREAD_MIN_HALF (a too-narrow door is
 *       not traversable; the caller fails the route once, no point nav).
 * @why 267's live root cause: the aperture needs a centerline controller, not
 *      the follower's 1.2 m pure pursuit.
 * @invariant The thread enters and exits on the wall-plane progress
 *            (test: doorThreadGeometry_enters_and_exits_the_wall_plane).
 */
export function doorThreadGeometry(args: {
  doorId: string;
  atA: readonly [number, number, number];
  atB: readonly [number, number, number];
  wall: { x: number; z: number };
  gap: number;
  radius: number;
  from: { x: number; z: number };
}): DoorThreadGeometry | undefined {
  const dx = args.atB[0] - args.atA[0];
  const dz = args.atB[2] - args.atA[2];
  const len = Math.hypot(dx, dz);
  if (!(len > 1e-6)) return undefined;
  const ux = dx / len;
  const uz = dz / len;
  const half = (args.gap - 2 * args.radius) / 2 - 0.005;
  if (!(half > THREAD_MIN_HALF)) return undefined;
  const side: 1 | -1 = (args.from.x - args.wall.x) * ux + (args.from.z - args.wall.z) * uz <= 0 ? 1 : -1;
  return {
    doorId: args.doorId,
    gap: args.gap,
    half,
    ax: args.atA[0],
    az: args.atA[2],
    ux,
    uz,
    nx: -uz,
    nz: ux,
    wallX: args.wall.x,
    wallZ: args.wall.z,
    side,
  };
}

/**
 * 267: the thread controller. `tick` is called at the brain's input cadence; it
 * returns the wish (centerline lookahead + the lateral correction the lookahead
 * encodes), the lateral error, and the re-thread count.
 * @internal Exported for test/bot-brain-team.test.ts and the matrix probe.
 * @post No side probes/slide/avoid: the corridor is the plan. A stall (no
 *       wall-plane progress for 20 ticks) backs off 0.5 m and re-threads; after
 *       THREAD_MAX_RETHREAD it fails, never falls back to point nav.
 * @invariant The thread enters and exits on the wall-plane progress
 *            (test: doorThreadGeometry_enters_and_exits_the_wall_plane).
 */
export function createDoorThread(g: DoorThreadGeometry): { tick(pose: { x: number; z: number }): DoorThreadStep } {
  let entered = false;
  let done = false;
  let rethreads = 0;
  let stallTicks = 0;
  let backoffTicks = 0;
  let lastSigned = Infinity;
  const signedOf = (p: { x: number; z: number }): number => ((p.x - g.wallX) * g.ux + (p.z - g.wallZ) * g.uz) * g.side;
  const idle: DoorThreadStep = { entered: false, done: false, moveX: 0, moveZ: 0, yaw: 0, lat: 0, strafe: 0, scale: THREAD_SPEED_SCALE, rethread: 0 };
  return {
    tick(pose) {
      if (done) return { ...idle, entered: true, done: true, rethread: rethreads };
      const signed = signedOf(pose);
      const dx = pose.x - g.ax;
      const dz = pose.z - g.az;
      const along = dx * g.ux + dz * g.uz;
      const lat = dx * g.nx + dz * g.nz;
      if (!entered) {
        if (!(signed <= 0 && signed > -THREAD_ENTER_M)) return idle;
        entered = true;
        lastSigned = signed;
      }
      if (signed > THREAD_EXIT_M) {
        done = true;
        return { ...idle, entered: true, done: true, rethread: rethreads };
      }
      // Progress toward the wall plane; a stall backs off and re-threads.
      if (signed < lastSigned - 0.01) {
        lastSigned = signed;
        stallTicks = 0;
      } else if (backoffTicks === 0) {
        stallTicks += 1;
        if (stallTicks > 20) {
          if (rethreads >= THREAD_MAX_RETHREAD) {
            return { ...idle, entered: true, failed: `stalled at ${signed.toFixed(2)}`, rethread: rethreads };
          }
          rethreads += 1;
          backoffTicks = 10;
          stallTicks = 0;
          lastSigned = Infinity;
        }
      }
      let targetAlong: number;
      if (backoffTicks > 0) {
        backoffTicks -= 1;
        targetAlong = along - g.side * 0.5;
      } else {
        targetAlong = along + g.side * THREAD_LOOKAHEAD;
      }
      const tx = g.ax + g.ux * targetAlong;
      const tz = g.az + g.uz * targetAlong;
      const ex = tx - pose.x;
      const ez = tz - pose.z;
      const len = Math.hypot(ex, ez);
      if (!(len > 1e-6)) return { ...idle, entered: true, rethread: rethreads };
      const scale = THREAD_SPEED_SCALE;
      const moveX = (ex / len) * scale;
      const moveZ = (ez / len) * scale;
      return {
        entered: true,
        done: false,
        moveX,
        moveZ,
        yaw: Math.atan2(moveX, moveZ),
        lat,
        strafe: moveX * g.nx + moveZ * g.nz,
        scale,
        rethread: rethreads,
      };
    },
  };
}

/**
 * The rank gate for the door claim: rank 0 passes; rank r passes once it has
 * seen rank r−1 own and then release the key. The hold branches return `pass:false`.
 * @internal Exported for test/bot-brain-team.test.ts.
 * @post The two hold branches are distinct (`prev-never-claimed` and
 *       `prev-not-released`); the returned state carries the seen/wait progress.
 *       A timeout returns `pass:false` and only names the reason for the log.
 * @why The host claim table is cross-process; a position test misfires when the
 *      previous rank walks near the door early (245). 285: a follower must never
 *      cross out of rank on the clock — if the previous rank never claims, the
 *      ordered mission times out loudly rather than the queue silently inverting.
 * @invariant A follower defers to the previous rank via the host claim table
 *            (test: queueGate_defers_until_the_previous_rank_releases).
 * @invariant A follower never crosses on the hold clock
 *            (test: queueGate_holds_instead_of_passing_at_12s).
 */
export function queueGate(
  rank: number,
  prevId: number | undefined,
  owner: number | undefined,
  prevSeen: boolean,
  gateWait: number,
  now: number,
  holdMs: number,
): { pass: boolean; prevSeen: boolean; gateWait: number; timeout?: "prev-never-claimed" | "prev-not-released" } {
  if (rank === 0 || prevId === undefined) return { pass: true, prevSeen, gateWait };
  const seen = prevSeen || owner === prevId;
  const gone = owner === undefined || owner !== prevId;
  if (seen && gone) return { pass: true, prevSeen: seen, gateWait };
  if (!seen && gone && gateWait !== 0 && now - gateWait >= holdMs) {
    return { pass: false, prevSeen: seen, gateWait, timeout: "prev-never-claimed" };
  }
  const waited = gateWait === 0 ? now : gateWait;
  if (now - waited >= holdMs) return { pass: false, prevSeen: seen, gateWait: waited, timeout: "prev-not-released" };
  return { pass: false, prevSeen: seen, gateWait: waited };
}

/**
 * The crossing's release marker: `<team's door claim>:done:<rank>`.
 * @internal Exported for test/bot-brain-team.test.ts.
 * @post The key is stable per team + door + rank; the seat that crossed writes
 *       it with `team.doneClaimTtlMs` and the next rank reads the previous one.
 * @why 287: the host claim table survives a step re-creation and a follower that
 *      starts late, where the 285 position check reset (421.7 s -> 27.9 s).
 * @invariant The done claim is per team + door + rank, never the reader's own
 *            (test: done_claim_key_is_per_team_door_rank).
 */
export function doneClaimKey(team: string | undefined, doorId: string, rank: number): string {
  return `door:${team ?? "-"}:${doorId}:done:${rank}`;
}

/**
 * 307: the pursuit's no-progress rule on the pawn's PATH/NET ratio. A corner
 * oscillation walks several metres (path) while going nowhere (net), whatever its
 * amplitude — a 6 m-amplitude slide still nets <0.5 of its path; a real approach
 * (however curved) nets most of its path. `samples` is the (x, z, at) window.
 * @post True once the window spans `windowMs`, the path exceeded `minPathM`, and the
 *       net displacement stayed under `ratio` of the path.
 * @invariant A corner slide trips the rule and a straight approach does not
 *            (test: pursuitStalled_fires_on_a_corner_slide).
 */
export function pursuitStalled(
  samples: readonly { x: number; z: number; at: number }[],
  now: number,
  windowMs: number,
  minPathM: number,
  ratio: number,
): boolean {
  if (samples.length < 2) return false;
  const first = samples[0]!;
  if (now - first.at < windowMs) return false;
  let path = 0;
  for (let k = 1; k < samples.length; k += 1) {
    path += Math.hypot(samples[k]!.x - samples[k - 1]!.x, samples[k]!.z - samples[k - 1]!.z);
  }
  const last = samples[samples.length - 1]!;
  const net = Math.hypot(last.x - first.x, last.z - first.z);
  return path > minPathM && net < ratio * path;
}

/**
 * 308: the fixed-target approach stall. The door stand does not move, so the
 * metric is DISTANCE CLOSURE (not path — the wall slide is ~0.3 m/s, a 3 m path
 * floor never trips): the best distance must improve by `improvementM` within
 * `windowMs`.
 * @invariant A stalled approach trips the rule and a closing one does not
 *            (test: approachStalled_fires_when_the_distance_stops_closing).
 */
export function approachStalled(
  samples: readonly { d: number; at: number }[],
  now: number,
  windowMs: number,
  improvementM: number,
): boolean {
  if (samples.length === 0) return false;
  const first = samples[0]!;
  // Within arrival tolerance of the stand: the jamb is the stand point, not a stall.
  if (first.d <= 1) return false;
  if (now - first.at < windowMs) return false;
  const best = Math.min(...samples.map((sample) => sample.d));
  return best > first.d - improvementM;
}

/** A pickup is gone: it left the pickups list, or a taken key left the keys list. */
export function pickupTaken(session: BotSession, item: PickupPlacement): boolean {
  if (session.world.pickups().includes(item.id)) return false;
  if (item.kind === "key" && !session.world.keys().includes(item.id)) return false;
  return true;
}

/** The elevator exit point: a room door stand, or the point past the landing when there is none. */
export function rideExitTarget(
  session: BotSession,
  shaftPlace: object,
  shaft: string,
  landing: { x: number; y: number; z: number },
  destination: { x: number; y: number; z: number },
  cabY: number,
): { x: number; y: number; z: number } {
  const room = (shaftPlace as { room?: string }).room;
  if (room) {
    for (const state of session.world.doors()) {
      if (!state.id.startsWith(`${room}.`)) continue;
      const body = session.world.doorBody(state.id);
      if (!body) continue;
      for (const side of ["out", "in"] as const) {
        const stand = doorStand(body, side);
        const point = { x: stand.x, y: cabY, z: stand.z };
        const place = session.world.placeOf(point)?.id;
        if (place && place !== shaft) return point;
      }
    }
  }
  // No usable room door: step past the in-cab landing, away from its centre.
  const dx = destination.x - landing.x;
  const dz = destination.z - landing.z;
  const len = Math.hypot(dx, dz);
  if (len > 1e-6) return { x: destination.x + (dx / len) * 2, y: cabY, z: destination.z + (dz / len) * 2 };
  return { x: destination.x, y: cabY, z: destination.z };
}

/** The centre of an elevator cab polygon at a y. */
export function cabCentre(polygon: ReadonlyArray<readonly [number, number]>, y: number): { x: number; y: number; z: number } {
  if (polygon.length === 0) return { x: 0, y, z: 0 };
  let x = 0;
  let z = 0;
  for (const point of polygon) {
    x += point[0];
    z += point[1];
  }
  return { x: x / polygon.length, y, z: z / polygon.length };
}

/** The low-level state the walk helpers capture; the brain supplies it per run. */
export type LowLevelState = {
  session: BotSession;
  doctrine: BrainDoctrine;
  clock: () => number;
  log: (line: string) => void;
  send: (input: FollowInput) => void;
  here: () => string | undefined;
  gate: (portal: ScenePortal) => Gate;
  cache: ReturnType<typeof createNavCache>;
  velocityBook?: VelocityBook;
};

/**
 * The four low-level walk helpers the brain's `begin*` adapters call. They are
 * moved verbatim; the state is the explicit subset of the 338 `NavState`.
 */
export function createWalker(state: LowLevelState) {
  const { session, doctrine: D, clock, log, here, gate, cache } = state;
  const walkToPlace = (place: string, pose: Pose): Walk | undefined => {
    const graph = session.world.sceneGraph();
    if (!graph) return undefined;
    log(`PLANSTART what=place at=${pose.x.toFixed(2)},${pose.y.toFixed(2)},${pose.z.toFixed(2)} place=${place}`);
    const route = planRoute(graph, pose, place, gate);
    log(`PLANRESULT what=place at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} place=${place} route=${route.ok ? "ok" : "none"} steps=${route.ok ? route.steps.length : 0}`);
    if (!route.ok) {
      log(`PLANEND what=place kind=none reason=route at=${pose.x.toFixed(2)},${pose.z.toFixed(2)}`);
      return undefined;
    }
    if (route.steps.length > 0 && route.steps.every((step) => step.portal.kind === "elevator")) {
      log(`PLANEND what=place kind=none reason=elevator at=${pose.x.toFixed(2)},${pose.z.toFixed(2)}`);
      return undefined;
    }
    if (route.steps.length === 0) {
      if (here() === place) {
        const points: Triple[] = [[pose.x, pose.y, pose.z]];
        log(`PLANEND what=place kind=here points=1 len=0.00`);
        return { points };
      }
      log(`PLANEND what=place kind=none reason=here at=${pose.x.toFixed(2)},${pose.z.toFixed(2)}`);
      return undefined;
    }
    const legs = planDagLegs(session, graph, route, pose, D.movement.walkClearanceM, gate, log);
    log(`PLANRESULT what=place at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} place=${place} legs=${legs.ok ? "ok" : "none"} points=${legs.ok ? legs.points.length : 0}`);
    if (!legs.ok) {
      log(`PLANEND what=place kind=none reason=legs at=${pose.x.toFixed(2)},${pose.z.toFixed(2)}`);
      return undefined;
    }
    const points = legs.points.map(triple);
    const passages = route.steps
      .filter((step) => step.portal.kind === "door" && gate(step.portal) === "open")
      .map((step) => {
        const body = session.world.doorBody(step.portal.door ?? step.portal.id);
        const gap = body ? portalGap(session.world.aabbs, step.portal, { x: body.position[0], z: body.position[2] }, log) : step.portal.width;
        return doorPassage(step.portal, session.world.pawnRadius, gap);
      })
      .filter((passage): passage is Passage => passage !== undefined);
    // 267: an open door on the route gets a threading corridor.
    let thread: DoorThreadGeometry | undefined;
    const openDoor = route.steps.find((step) => step.portal.kind === "door" && gate(step.portal) === "open");
    if (openDoor !== undefined) {
      const body = session.world.doorBody(openDoor.portal.door ?? openDoor.portal.id);
      if (body) {
        const gap = portalGap(session.world.aabbs, openDoor.portal, { x: body.position[0], z: body.position[2] }, log);
        thread = doorThreadGeometry({
          doorId: openDoor.portal.door ?? openDoor.portal.id,
          atA: openDoor.portal.at.a,
          atB: openDoor.portal.at.b,
          wall: { x: body.position[0], z: body.position[2] },
          gap,
          radius: session.world.pawnRadius,
          from: { x: pose.x, z: pose.z },
        });
      }
    }
    // 259: the cell is per route — a door route pays the 0.1 m approach cell
    // (the rank-2 steering case at 0.25), a doorless long walk keeps 0.25.
    let placeLen = 0;
    for (let i = 1; i < points.length; i += 1) {
      placeLen += Math.hypot(points[i]![0] - points[i - 1]![0], points[i]![2] - points[i - 1]![2]);
    }
    log(`PLANEND what=place kind=legs points=${points.length} len=${placeLen.toFixed(2)}`);
    return { points, passages, ...(thread ? { thread } : {}) };
  };

  const walkToPoint = (
    pose: Pose,
    target: { x: number; y: number; z: number },
    omit: ReadonlySet<string>,
  ): Walk | undefined => {
    const graph = session.world.sceneGraph();
    if (!graph) return undefined;
    // 516: the DAG-only planner; no AABB start/target/wedge resolution.
    const goal = target;
    // 214: the main nav's `planLegs` may cross a shut-unlocked exit door and
    // return points; the point walk owns the press. Read the place route first:
    // a shut door on it means walk to its near pocket, press, then re-plan.
    // 475: the walk plan summary (the pickup's safe-stand leg, the door/slot legs,
    // the outside routes). The follower's rem/scale is the existing FOLLOWER trace.
    const logWalkPlan = (kind: string, points: readonly Triple[], doorId?: string, reason?: string): void => {
      let len = 0;
      for (let i = 1; i < points.length; i += 1) {
        len += Math.hypot(points[i]![0] - points[i - 1]![0], points[i]![2] - points[i - 1]![2]);
      }
      log(`WALKPLAN kind=${kind} from=${pose.x.toFixed(2)},${pose.z.toFixed(2)} goal=${goal.x.toFixed(2)},${goal.z.toFixed(2)} points=${points.length} len=${len.toFixed(2)} door=${doorId ?? "-"}${reason ? ` reason=${reason}` : ""}`);
    };
    const herePlace = placeAt(graph, pose.x, pose.y, pose.z).id;
    const goalPlace = placeAt(graph, goal.x, goal.y, goal.z).id;
    log(`PLANSTART what=point at=${pose.x.toFixed(2)},${pose.y.toFixed(2)},${pose.z.toFixed(2)} place=${herePlace} goal=${goal.x.toFixed(2)},${goal.z.toFixed(2)} goalPlace=${goalPlace} target=${target.x.toFixed(2)},${target.z.toFixed(2)}`);
    if (goalPlace !== herePlace) {
      const routeCheck = planRoute(graph, pose, goalPlace, gate);
      const shut = routeCheck.ok
        ? routeCheck.steps.find((row) => row.portal.kind === "door" && gate(row.portal) !== "open")
        : undefined;
      if (shut) {
        const near = shut.from === herePlace ? shut.enter : shut.exit;
        const started = clock();
        const toDoor = planPointDag(session, graph, pose, { x: near[0], y: near[1], z: near[2] }, gate, {
          omit,
          clearance: D.movement.walkClearanceM,
          trace: log,
        });
        if (toDoor.ok) {
          const doorId = shut.portal.door ?? shut.portal.id;
          log(`DOOROPEN id=${doorId} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} reason=route ms=${clock() - started}`);
          const points = toDoor.points.map(triple);
          logWalkPlan("dooropen", points, doorId);
          return {
            points,
            door: { id: doorId, target: goal },
          };
        }
      }
    }
    const plan = planPointDag(session, graph, pose, goal, gate, {
      omit,
      clearance: D.movement.walkClearanceM,
      trace: log,
    });
    log(`PLANRESULT what=point at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} place=${herePlace} goal=${goal.x.toFixed(2)},${goal.z.toFixed(2)} ok=${plan.ok ? 1 : 0} reason=${plan.ok ? "ok" : plan.reason} points=${plan.ok ? plan.points.length : 0}`);
    if (!plan.ok) {
      if (plan.reason === "no-portal") {
        // 214: the exit doors are shut. There is a route: walk to the near side
        // of the first shut-unlocked door on it, press it, then re-plan once.
        const here = placeAt(graph, pose.x, pose.y, pose.z).id;
        const goalPlace = placeAt(graph, goal.x, goal.y, goal.z).id;
        const started = clock();
        const route = planRoute(graph, pose, goalPlace, gate);
        const step = route.ok
          ? route.steps.find((row) => row.portal.kind === "door" && gate(row.portal) !== "open")
          : undefined;
        if (step) {
          const near = step.from === here ? step.enter : step.exit;
          const toDoor = planPointDag(session, graph, pose, { x: near[0], y: near[1], z: near[2] }, gate, {
            omit,
            clearance: D.movement.walkClearanceM,
            trace: log,
          });
          if (toDoor.ok) {
            const doorId = step.portal.door ?? step.portal.id;
            log(`DOOROPEN id=${doorId} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} reason=no-portal ms=${clock() - started}`);
            const points = toDoor.points.map(triple);
            logWalkPlan("dooropen", points, doorId);
            return {
              points,
              door: { id: doorId, target: goal },
            };
          }
        }
      }
      logWalkPlan("none", [], undefined, plan.reason);
      log(`no plan: ${plan.reason}`);
      return undefined;
    }
    const points = plan.points.map(triple);
    logWalkPlan("plan", points);
    return { points };
  };

  const chooseStand = (
    doorId: string,
    want: string | undefined,
    pose: Pose,
  ): { x: number; y: number; z: number } | undefined => {
    const body = session.world.doorBody(doorId);
    const graph = session.world.sceneGraph();
    if (!body || !graph || want === undefined) return undefined;
    for (const side of ["in", "out"] as const) {
      const stand = doorStand(body, side);
      const place = placeAt(graph, stand.x, stand.y, stand.z).id;
      if (place !== want) continue;
      const route = planRoute(graph, pose, place, gate);
      if (!route.ok) return undefined;
      if (route.steps.some((step) => step.portal.kind === "door" && gate(step.portal) !== "open")) return undefined;
      return { x: stand.x, y: stand.y, z: stand.z };
    }
    return undefined;
  };

  function makeFollow(walked: Walk): BotFollower {
    return createBotFollower(walked.points, {
      radius: session.world.pawnRadius,
      height: session.world.pawnHeight,
      boxes: [...collisionBoxes(session), ...shutDoorBoxes(session)],
      world: session.world,
      collider: dagColliderFor(session.world),
      clearance: D.movement.walkClearanceM,
      passages: walked.passages,
      selfId: session.world.self()?.id,
      velocityBook: state.velocityBook,
      log,
      neighborDistM: D.nav.neighborDistM,
      timeHorizonS: D.nav.timeHorizonS,
      portalZoneM: D.nav.portalZoneM,
      portalSpeedScale: D.nav.portalSpeedScale,
      stuckTicks: D.nav.stuckTicks,
      creepFloor: D.nav.creepFloor,
    });
  }
  return { walkToPlace, walkToPoint, chooseStand, makeFollow };
}
