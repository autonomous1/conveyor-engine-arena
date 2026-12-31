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
import { navBoxes } from "../../../../src/shared/nav/grid.js";
import { createNavCache } from "../../../../src/shared/nav/legs.js";
import { planWedge, type PathPlan, type WedgePlan } from "../../../../src/shared/nav/path.js";
import { findRegionPath, overlayShutDoors, regionsOf } from "../../../../src/shared/nav/regions.js";
import { pullString } from "../../../../src/shared/nav/funnel.js";
import { floorHeight, STEP_HEIGHT } from "../../../../src/shared/movements.js";
import type { BakedRegionsFile } from "../../../../src/shared/nav/regions.js";
import { planRoute, type Gate } from "../../../../src/shared/nav/route.js";
import { capsuleOverlapsAabb, pickupBoxSource, type PickupPlacement } from "../../../../src/shared/pickups.js";
import { placeAt, type SceneGraph, type ScenePortal } from "../../../../src/shared/scene-graph.js";
import { nodeAt, type SpatialDAG, type SpatialNode } from "../../../../src/shared/spatial-dag.js";
import type { Triple, Walk, DoorThreadGeometry, DoorThreadStep } from "./types.js";

/**
 * 403: a wedge walk has a body-radius first leg and its own follower clearance.
 * The `Walk` public shape stays unchanged; the step callers detect `wedge`.
 */
type WedgeWalk = Walk & { wedge?: true; clearance?: number };

// ---------------------------------------------------------------------------
// 515: the DAG/route query counters and the static-DAG query caches.
// The static DAG (world.spatialDagHash) + the clearance/cab/omit key scope
// a per-process cache; the shut-door leaf boxes are the per-query dynamic
// overlay and the cab signature invalidates the room-shift static boxes.
// ---------------------------------------------------------------------------
export type DagQueryStats = {
  planPointDag: number;
  planDagLegs: number;
  planOutsideVisibility: number;
  outsideCacheHits: number;
  outsideCacheMisses: number;
  outsideCacheBuilds: number;
  outsideCacheSize: number;
  outsideNodes: number;
  outsidePairs: number;
  outsideQueries: number;
  outsideGraphBuildMs: number;
  staticBoxCacheHits: number;
  staticBoxCacheMisses: number;
  staticBoxCacheSize: number;
  navBoxesCalls: number;
  segmentStaticChecks: number;
  segmentDynamicChecks: number;
  segmentPlaceChecks: number;
  dagMacroCalls: number;
  dagMacroCacheHits: number;
  dagMacroCacheMisses: number;
  dagMacroScanned: number;
  collisionBoxCacheHits: number;
  collisionBoxCacheMisses: number;
};
/** 515: the cache POC is the default; CE_DAG_CACHE=0 is the 514 no-cache control. */
const DAG_CACHE = process.env.CE_DAG_CACHE !== "0";
const DAG_STATS: DagQueryStats = {
  planPointDag: 0,
  planDagLegs: 0,
  planOutsideVisibility: 0,
  outsideCacheHits: 0,
  outsideCacheMisses: 0,
  outsideCacheBuilds: 0,
  outsideCacheSize: 0,
  outsideNodes: 0,
  outsidePairs: 0,
  outsideQueries: 0,
  outsideGraphBuildMs: 0,
  staticBoxCacheHits: 0,
  staticBoxCacheMisses: 0,
  staticBoxCacheSize: 0,
  navBoxesCalls: 0,
  segmentStaticChecks: 0,
  segmentDynamicChecks: 0,
  segmentPlaceChecks: 0,
  dagMacroCalls: 0,
  dagMacroCacheHits: 0,
  dagMacroCacheMisses: 0,
  dagMacroScanned: 0,
  collisionBoxCacheHits: 0,
  collisionBoxCacheMisses: 0,
};
/** 515: a cumulative snapshot for the per-seat `DAGSTATS` log (no reset). */
export function dagStatsSnapshot(): DagQueryStats {
  return { ...DAG_STATS };
}

type StaticBoxCacheEntry = { boxes: ReturnType<typeof navBoxes> };
const STATIC_BOX_CACHE = new Map<string, StaticBoxCacheEntry>();
const STATIC_BOX_CACHE_MAX = 8;
type CollisionBoxCacheEntry = { boxes: FollowerBox[] };
const COLLISION_BOX_CACHE = new Map<string, CollisionBoxCacheEntry>();
const COLLISION_BOX_CACHE_MAX = 8;
type DagMacroCacheEntry = { sequence: string[] };
const DAG_MACRO_CACHE = new Map<string, DagMacroCacheEntry>();
const DAG_MACRO_CACHE_MAX = 256;

/** 515: the dynamic cab signature (room-shift / lift positions invalidate the static boxes). */
function cabSignature(cabs: Parameters<typeof navBoxes>[3]): string {
  const rows = cabs ?? [];
  return rows.map((cab) => `${cab.id}:${cab.y.toFixed(2)}:${String((cab as { phase?: string }).phase ?? "")}`).join(",");
}

/** 515: the omit-set signature; the static view/aabbs depend on it. */
function omitSignature(omit: ReadonlySet<string>): string {
  return [...omit].sort().join(",");
}

export function staticDagKey(session: BotSession): string {
  return session.world.spatialDagHash() ?? session.world.sceneGraphHash() ?? "local";
}

/** 515: the static (no shut-door) nav boxes, keyed by the static DAG + clearance + cabs + omit. */
function staticNavBoxes(
  session: BotSession,
  view: ReturnType<typeof navView>,
  graph: SceneGraph,
  cabs: Parameters<typeof navBoxes>[3],
  omit: ReadonlySet<string>,
): ReturnType<typeof navBoxes> {
  if (!DAG_CACHE) {
    DAG_STATS.staticBoxCacheMisses += 1;
    DAG_STATS.navBoxesCalls += 1;
    return navBoxes(view, graph, new Set<string>(), cabs);
  }
  const key = `${staticDagKey(session)}|${view.pawnRadius}|${view.pawnHeight}|${cabSignature(cabs)}|${omitSignature(omit)}`;
  const hit = STATIC_BOX_CACHE.get(key);
  if (hit !== undefined) {
    DAG_STATS.staticBoxCacheHits += 1;
    return hit.boxes;
  }
  DAG_STATS.staticBoxCacheMisses += 1;
  DAG_STATS.navBoxesCalls += 1;
  const boxes = navBoxes(view, graph, new Set<string>(), cabs);
  STATIC_BOX_CACHE.set(key, { boxes });
  if (STATIC_BOX_CACHE.size > STATIC_BOX_CACHE_MAX) {
    const first = STATIC_BOX_CACHE.keys().next().value;
    if (first !== undefined) STATIC_BOX_CACHE.delete(first);
  }
  DAG_STATS.staticBoxCacheSize = STATIC_BOX_CACHE.size;
  return boxes;
}

/** Log one 402 planWedge outcome at the actual pose. */
/**
 * 403: the 402 wedge ends at the nearest clear start (sometimes only 0.08 m from
 * the host face); the follower's ARRIVE_XZ is 0.2 m, so a two-point walk shorter
 * than that is "arrived" without moving. Extend the follower's goal beyond the
 * clear start by the arrival radius, still same-place and clear at the follower
 * clearance, with a body-radius segment; the follower then stops at the clear
 * start and the original target re-plan runs there.
 */
export function extendWedgeGoal(
  session: BotSession,
  graph: SceneGraph,
  pose: Pose,
  wedge: WedgePlan,
  omit: ReadonlySet<string>,
  maxM: number,
  clearance: number,
  diag?: string[],
): { clear: Triple; goal: Triple } | undefined {
  if (!wedge.ok) return undefined;
  const from: Triple = [pose.x, pose.y, pose.z];
  const clear = wedge.points[wedge.points.length - 1]!;
  const dx = clear[0] - from[0];
  const dz = clear[2] - from[2];
  const len = Math.hypot(dx, dz);
  if (len <= 1e-6) return { clear, goal: clear };
  const ux = dx / len;
  const uz = dz / len;
  const view = navView(session, omit);
  const cabs = session.world.cabs?.() ?? [];
  const shut = new Set(view.doors.filter((door) => !door.open).map((door) => door.id));
  const inflated = { ...view, pawnRadius: view.pawnRadius + clearance };
  const boxes = navBoxes(inflated, graph, shut, cabs);
  const bodyBoxes = navBoxes(view, graph, shut, cabs);
  const blocked = (x: number, z: number, bs: typeof boxes, radius: number): boolean =>
    bs.some((box) => capsuleOverlapsAabb(x, pose.y, z, radius, view.pawnHeight, {
      minX: box.minX,
      maxX: box.maxX,
      minY: box.minY ?? -1e9,
      maxY: box.maxY ?? 1e9,
      minZ: box.minZ,
      maxZ: box.maxZ,
    }));
  const startPlace = placeAt(graph, from[0], from[1], from[2]).id;
  // The follower declares arrival inside 0.2 m; put the goal 0.2 m beyond the
  // clear start so the body actually reaches it.
  const arrive = 0.2;
  for (let distance = len + arrive; distance <= maxM + 1e-9; distance += 0.05) {
    const gx = from[0] + ux * distance;
    const gz = from[2] + uz * distance;
    const goalPlace = placeAt(graph, gx, pose.y, gz).id;
    const goalBlocked = blocked(gx, gz, boxes, inflated.pawnRadius);
    if (goalPlace !== startPlace || goalBlocked) {
      diag?.push(`d=${distance.toFixed(2)} place=${goalPlace === startPlace ? "ok" : goalPlace} blk=${goalBlocked ? 1 : 0}`);
      continue;
    }
    let clearSeg = true;
    let firstBad = "";
    for (let t = 0.05; t <= distance + 1e-9; t += 0.05) {
      const sx = from[0] + ux * t;
      const sz = from[2] + uz * t;
      const segPlace = placeAt(graph, sx, pose.y, sz).id;
      const segBlocked = blocked(sx, sz, bodyBoxes, view.pawnRadius);
      if (segBlocked || segPlace !== startPlace) {
        clearSeg = false;
        firstBad = `${segBlocked ? "body" : "place"}@${t.toFixed(2)}${segBlocked ? "" : `:${segPlace}`}`;
        break;
      }
    }
    diag?.push(`d=${distance.toFixed(2)} place=ok blk=0 clearSeg=${clearSeg ? 1 : 0}${firstBad ? ` first=${firstBad}` : ""}`);
    if (clearSeg) return { clear, goal: [gx, pose.y, gz] };
  }
  diag?.push(`none len=${len.toFixed(2)} clear=${clear[0].toFixed(2)},${clear[2].toFixed(2)} start=${startPlace}`);
  return { clear, goal: clear };
}

function logWedge(log: (line: string) => void, pose: Pose, wedge: WedgePlan, maxM: number, goal?: Triple): void {
  if (!wedge.ok) {
    // The normal clear start is every ordinary walk; only a blocked start is
    // 403 evidence (a wedge or a no-clear-start).
    if (wedge.reason !== "already-clear") log(`WEDGE none at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} why=${wedge.reason} maxM=${maxM.toFixed(2)}`);
    return;
  }
  const end = wedge.points[wedge.points.length - 1]!;
  const extra = goal && (Math.abs(goal[0] - end[0]) > 1e-6 || Math.abs(goal[2] - end[2]) > 1e-6)
    ? ` goal=${goal[0].toFixed(2)},${goal[2].toFixed(2)}`
    : "";
  log(`WEDGE at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} to=${end[0].toFixed(2)},${end[2].toFixed(2)}${extra} place=${wedge.placeId} maxM=${maxM.toFixed(2)} leg=body`);
}

/** 479: the wall/prop boxes overlapping the start at pawnRadius + clearance (the plan start check). */
function startBoxes(session: BotSession, pose: Pose, omit: ReadonlySet<string>, clearance: number): string {
  const radius = session.world.pawnRadius + clearance;
  const out: string[] = [];
  for (const box of session.world.aabbs) {
    const source = box.source ?? "";
    if (source.endsWith("-box") || source === "aabb") continue;
    if (omit.has(source)) continue;
    if (!capsuleOverlapsAabb(pose.x, pose.y, pose.z, radius, session.world.pawnHeight, {
      minX: box.minX, maxX: box.maxX, minY: box.minY ?? 0, maxY: box.maxY ?? 0, minZ: box.minZ, maxZ: box.maxZ,
    })) continue;
    out.push(`${source}#${box.id ?? "-"}`);
  }
  return out.length > 0 ? out.join(",") : "-";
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
 * Is the point capsule-clear of the static scene boxes?
 * @internal Exported for test/nav-stand.test.ts and test/bot-brain-team.test.ts.
 * @post True when no AABB overlaps the pawn capsule at (x, z, y); a box's
 *       missing y bounds use 0/pawnHeight; `clearance` widens the radius.
 * @invariant The s1 default stand is on a step
 *            (test: standFree_rejects_the_s1_step_point).
 * @why 287: the door approach checks the stand at `pawnRadius + walkClearanceM`,
 *      the landing fallback still at the bare radius.
 */
export function standFree(session: BotSession, x: number, z: number, y: number, clearance = 0): boolean {
  const radius = session.world.pawnRadius + clearance;
  return !session.world.aabbs.some((box) =>
    capsuleOverlapsAabb(x, y, z, radius, session.world.pawnHeight, {
      minX: box.minX,
      maxX: box.maxX,
      minY: box.minY ?? 0,
      maxY: box.maxY ?? session.world.pawnHeight,
      minZ: box.minZ,
      maxZ: box.maxZ,
    }),
  );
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

/** The navigation view: the world AABBs and doors with the omitted sources filtered. */
export function navView(session: BotSession, omit: ReadonlySet<string>) {
  const bodies = session.world.doors();
  const byId = new Map(bodies.map((door) => [door.id, door]));
  // 481: the pickup trigger boxes are not walls. The 488 narrows the 481
  // all-`-box` skip to the actual pickup trigger sources: a building/prop
  // `-box` (the crate-top stand) stays a wall/floor, while the pickup trigger
  // box does not false-block the arm/reload.
  const pickupTriggers = new Set((session.world.pickupPlacements?.() ?? []).map((item) => pickupBoxSource(item.id)));
  return {
    aabbs: session.world.aabbs.filter((box) => {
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

/** True when the baked region polyline is clear at the plan clearance. */
function outsideRegionClear(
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

type OutsideBox = { minX: number; maxX: number; minY?: number; maxY?: number; minZ: number; maxZ: number };
type OutsideGraphCache = {
  nodes: OutsideNode[];
  clear: Uint8Array;
  n: number;
  staticActive: OutsideBox[];
};
const OUTSIDE_GRAPH_CACHE = new Map<string, OutsideGraphCache>();
const OUTSIDE_GRAPH_CACHE_MAX = 4;
type OutsideVisibilityOptions = {
  cacheKey?: string;
  staticBoxes?: readonly OutsideBox[];
  doorBoxes?: readonly OutsideBox[];
};

/** 515: the static/cached outside visibility graph (global obstacle nodes + static clear matrix). */
function buildOutsideGraph(
  graph: SceneGraph,
  view: ReturnType<typeof navView>,
  floorY: number,
  staticBoxes: readonly OutsideBox[],
  radius: number,
  height: number,
): OutsideGraphCache {
  const staticActive = staticBoxes.filter((box) => {
    const lo = box.minY ?? -Infinity;
    const hi = box.maxY ?? Infinity;
    return hi > floorY + STEP_HEIGHT && lo < floorY + height;
  });
  const blockedStatic = (x: number, y: number, z: number): boolean =>
    staticActive.some((box) => capsuleOverlapsAabb(x, y, z, radius, height, {
      minX: box.minX,
      maxX: box.maxX,
      minY: box.minY ?? -1e9,
      maxY: box.maxY ?? 1e9,
      minZ: box.minZ,
      maxZ: box.maxZ,
    }));
  const nodes: OutsideNode[] = [];
  const seen = new Set<string>();
  const addNode = (x: number, z: number, y = floorY): void => {
    const key = `${Math.round(x * 50)}:${Math.round(z * 50)}`;
    if (seen.has(key)) return;
    if (placeAt(graph, x, floorY, z).id !== "outside" || blockedStatic(x, floorY, z)) return;
    seen.add(key);
    nodes.push({ x, z, y });
  };
  const offset = radius + 0.25;
  for (const place of graph.places) {
    if (place.id === "outside" || Math.abs(place.y - floorY) > 0.5) continue;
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
    for (const [x, z] of [
      [box.minX - cornerOffset, box.minZ - cornerOffset],
      [box.maxX + cornerOffset, box.minZ - cornerOffset],
      [box.minX - cornerOffset, box.maxZ + cornerOffset],
      [box.maxX + cornerOffset, box.maxZ + cornerOffset],
    ] as Array<[number, number]>) addNode(x, z);
  }
  const n = nodes.length;
  const clear = new Uint8Array(n * n);
  const segmentStatic = (a: OutsideNode, b: OutsideNode): boolean => {
    DAG_STATS.segmentStaticChecks += 1;
    if (Math.hypot(a.x - b.x, a.z - b.z) < 1e-6) return true;
    for (const box of staticActive) {
      if (segmentRectDistance(a.x, a.z, b.x, b.z, box) <= radius) return false;
    }
    const len = Math.hypot(b.x - a.x, b.z - a.z);
    const samples = Math.max(1, Math.ceil(len / 0.25));
    for (let i = 0; i <= samples; i += 1) {
      DAG_STATS.segmentPlaceChecks += 1;
      const t = i / samples;
      const x = a.x + (b.x - a.x) * t;
      const z = a.z + (b.z - a.z) * t;
      if (placeAt(graph, x, floorY, z).id !== "outside") return false;
    }
    return true;
  };
  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      if (segmentStatic(nodes[i]!, nodes[j]!)) {
        clear[i * n + j] = 1;
        clear[j * n + i] = 1;
      }
    }
  }
  return { nodes, clear, n, staticActive };
}

/** 515: one cached outside visibility query; the static matrix + the shut-door dynamic overlay. */
function planOutsideVisibilityCached(
  graph: SceneGraph,
  from: { x: number; y: number; z: number },
  to: { x: number; y: number; z: number },
  floorY: number,
  radius: number,
  height: number,
  cache: OutsideGraphCache,
  doorBoxes: readonly OutsideBox[],
): Array<[number, number, number]> | undefined {
  const doorActive = doorBoxes.filter((box) => {
    const lo = box.minY ?? -Infinity;
    const hi = box.maxY ?? Infinity;
    return hi > floorY + STEP_HEIGHT && lo < floorY + height;
  });
  const start: OutsideNode = { x: from.x, z: from.z, y: from.y };
  const goal: OutsideNode = { x: to.x, z: to.z, y: to.y };
  const segmentStatic = (a: OutsideNode, b: OutsideNode): boolean => {
    DAG_STATS.segmentStaticChecks += 1;
    if (Math.hypot(a.x - b.x, a.z - b.z) < 1e-6) return true;
    for (const box of cache.staticActive) {
      if (segmentRectDistance(a.x, a.z, b.x, b.z, box) <= radius) return false;
    }
    const len = Math.hypot(b.x - a.x, b.z - a.z);
    const samples = Math.max(1, Math.ceil(len / 0.25));
    for (let i = 0; i <= samples; i += 1) {
      DAG_STATS.segmentPlaceChecks += 1;
      const t = i / samples;
      const x = a.x + (b.x - a.x) * t;
      const z = a.z + (b.z - a.z) * t;
      if (placeAt(graph, x, floorY, z).id !== "outside") return false;
    }
    return true;
  };
  const segmentDynamic = (a: OutsideNode, b: OutsideNode): boolean => {
    if (doorActive.length === 0) return true;
    DAG_STATS.segmentDynamicChecks += 1;
    for (const box of doorActive) {
      if (segmentRectDistance(a.x, a.z, b.x, b.z, box) <= radius) return false;
    }
    return true;
  };
  const nodes: OutsideNode[] = [start, goal, ...cache.nodes];
  const n = nodes.length;
  const obstacleCount = cache.n;
  const segmentQuery = (i: number, j: number): boolean => {
    if (i >= 2 && j >= 2) {
      const a = i - 2;
      const b = j - 2;
      if (cache.clear[a * obstacleCount + b] !== 1) return false;
      return segmentDynamic(nodes[i]!, nodes[j]!);
    }
    if (!segmentStatic(nodes[i]!, nodes[j]!)) return false;
    return segmentDynamic(nodes[i]!, nodes[j]!);
  };
  if (segmentStatic(start, goal) && segmentDynamic(start, goal)) {
    return [[from.x, from.y, from.z], [to.x, to.y, to.z]];
  }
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
      if (!segmentQuery(u, v)) continue;
      const there = nodes[v]!;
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
  const out: Array<[number, number, number]> = [];
  for (const p of path) {
    const last = out[out.length - 1];
    if (last && Math.hypot(last[0] - p.x, last[2] - p.z) < 1e-4) continue;
    out.push([p.x, p.y, p.z]);
  }
  return out;
}

/**
 * 488: the grid-free outside route. The DAG outside node is one node; the
 * route is a visibility graph over the floor's interior place polygons (the
 * building/room footprints) plus the non-building AABB props, with the
 * retained navBoxes as the capsule-clearance test. The place polygon vertices
 * are offset outward; the start/target connect directly when clear.
 */
function planOutsideVisibility(
  graph: SceneGraph,
  view: ReturnType<typeof navView>,
  from: { x: number; y: number; z: number },
  to: { x: number; y: number; z: number },
  floorY: number,
  boxes: ReadonlyArray<{ minX: number; maxX: number; minY?: number; maxY?: number; minZ: number; maxZ: number }>,
  radius: number,
  height: number,
  blockedAt: (x: number, y: number, z: number) => boolean,
  opts: OutsideVisibilityOptions = {},
): Array<[number, number, number]> | undefined {
  DAG_STATS.planOutsideVisibility += 1;
  if (opts.cacheKey !== undefined && opts.staticBoxes !== undefined && opts.doorBoxes !== undefined) {
    let cache = OUTSIDE_GRAPH_CACHE.get(opts.cacheKey);
    if (cache !== undefined) {
      DAG_STATS.outsideCacheHits += 1;
    } else {
      DAG_STATS.outsideCacheMisses += 1;
      DAG_STATS.outsideCacheBuilds += 1;
      const at = performance.now();
      cache = buildOutsideGraph(graph, view, floorY, opts.staticBoxes, radius, height);
      DAG_STATS.outsideGraphBuildMs += performance.now() - at;
      DAG_STATS.outsideNodes = cache.n;
      DAG_STATS.outsidePairs = cache.n * cache.n;
      OUTSIDE_GRAPH_CACHE.set(opts.cacheKey, cache);
      if (OUTSIDE_GRAPH_CACHE.size > OUTSIDE_GRAPH_CACHE_MAX) {
        const first = OUTSIDE_GRAPH_CACHE.keys().next().value;
        if (first !== undefined) OUTSIDE_GRAPH_CACHE.delete(first);
      }
      DAG_STATS.outsideCacheSize = OUTSIDE_GRAPH_CACHE.size;
    }
    DAG_STATS.outsideQueries += 1;
    return planOutsideVisibilityCached(
      graph,
      from,
      to,
      floorY,
      radius,
      height,
      cache,
      opts.doorBoxes,
    );
  }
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
 * 486: the proto's grid-free point planner. The shared `planDagPath` resolves
 * both ends through `nodeAt` only; the proto resolves the start and target to a
 * canonical DAG node/clear endpoint, refuses a blocked start (the caller's
 * 402/403 planWedge owns it), and keeps the shared planner read-only.
 *
 * @post The returned points start at `from`; a blocked `from` is
 *       `start-blocked`; a blocked target is moved to a same-place clear
 *       endpoint, or `target-blocked`; no occupancy grid is built.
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
  const clearance = opts.clearance ?? 0;
  const view = navView(session, omit);
  const cabs = session.world.cabs?.() ?? [];
  const inflated = { ...view, pawnRadius: view.pawnRadius + clearance };
  const shut = new Set(view.doors.filter((door) => !door.open).map((door) => door.id));
  // 515: the static boxes are cached by static-DAG/clearance/cabs/omit; the
  // shut-door leaf boxes are the per-query dynamic overlay (shutDoorBoxes is
  // already signature-cached). The full box set is the same as navBoxes().
  const staticBoxes = DAG_CACHE ? staticNavBoxes(session, inflated, graph, cabs, omit) : [];
  const doorBoxes = DAG_CACHE ? shutDoorBoxes(session) : [];
  const boxes = DAG_CACHE ? [...staticBoxes, ...doorBoxes] : navBoxes(inflated, graph, shut, cabs);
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
  let goal = to;
  let snapped = false;
  if (blockedAt(to.x, to.y, to.z)) {
    // 488: the feet-floor target resolution. The 481 filter exposed the raw
    // target on the crate floor; snap to a clear point on the *pawn's* floor
    // within 1 m (the old grid's free-cell snap), so the stand fact and the
    // walk agree and a stand above the plan's floor still fails at the start.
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
    ? regionPointPath(session, graph, targetPlace, from, goal, view, shut)
    : undefined;
  if (regionPoints && targetPlace !== "outside") {
    // 488: the 486 point nav's direct leg is still the right leg when it is
    // clear. The baked inside region at 0.45 can pick a detour (the 486 arm
    // seat-1 direct was 3.6 m; the region detour was 12 m through the lift).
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
    const clear = targetPlace !== "outside" || outsideRegionClear(
      regionPoints,
      startFloor,
      boxes,
      inflated.pawnRadius,
      inflated.pawnHeight,
    );
    if (clear) {
      opts.trace?.(`DAGPATH start=${startPlace} goal=${targetPlace} region=1 snap=${snapped ? 1 : 0} from=${from.x.toFixed(2)},${from.z.toFixed(2)} to=${goal.x.toFixed(2)},${goal.z.toFixed(2)} points=${regionPoints.length}`);
      return { ok: true, points: regionPoints, placeId: targetPlace };
    }
    opts.trace?.(`DAGPATH start=${startPlace} goal=${targetPlace} region=blocked snap=${snapped ? 1 : 0} from=${from.x.toFixed(2)},${from.z.toFixed(2)} to=${goal.x.toFixed(2)},${goal.z.toFixed(2)} points=${regionPoints.length}`);
  }
  const outsideKey = DAG_CACHE && samePlace && targetPlace === "outside"
    ? `${staticDagKey(session)}|${startFloor}|${inflated.pawnRadius}|${inflated.pawnHeight}|${cabSignature(cabs)}|${omitSignature(omit)}`
    : undefined;
  const outsidePoints = samePlace && targetPlace === "outside"
    ? planOutsideVisibility(graph, view, from, goal, startFloor, boxes, inflated.pawnRadius, inflated.pawnHeight, blockedAt, {
      ...(outsideKey === undefined ? {} : { cacheKey: outsideKey }),
      ...(DAG_CACHE ? { staticBoxes, doorBoxes } : {}),
    })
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
  points.push([goal.x, goal.y, goal.z]);
  opts.trace?.(
    `DAGPATH start=${start.id} goal=${end.id} seq=${sequence.length} snap=${snapped ? 1 : 0} ` +
      `from=${from.x.toFixed(2)},${from.z.toFixed(2)} to=${goal.x.toFixed(2)},${goal.z.toFixed(2)} points=${points.length}`,
  );
  return { ok: true, points, placeId: targetPlace };
}

/**
 * 488: the proto place route. `planRoute` names the portals; each within-place
 * leg uses the baked regions/outside route (`planPointDag`), and an open door
 * is the baked straight enter/exit segment. The shared grid `planLegs` is the
 * 489's migration; this route is the POC design.
 */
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
 * 391: the live collision boxes for the follower's exact capsule probe. The
 * source filter matches the shell's collision sampler: pickup trigger boxes
 * and generic aabb metadata are not walls.
 */
export function collisionBoxes(session: BotSession): FollowerBox[] {
  // 515: the static follower boxes are keyed by the world hashes; the
  // shut-door leaf boxes are the per-walk dynamic overlay (shutDoorBoxes).
  const key = `${session.world.spatialDagHash() ?? "dag"}|${session.world.sceneGraphHash() ?? "graph"}`;
  if (!DAG_CACHE) {
    DAG_STATS.collisionBoxCacheMisses += 1;
    const out: FollowerBox[] = [];
    for (const box of session.world.aabbs) {
      const source = (box as { source?: string }).source ?? "";
      if (source.endsWith("-box") || source === "aabb") continue;
      out.push({ minX: box.minX, maxX: box.maxX, minY: box.minY ?? 0, maxY: box.maxY ?? 0, minZ: box.minZ, maxZ: box.maxZ, source });
    }
    return out;
  }
  const hit = COLLISION_BOX_CACHE.get(key);
  if (hit !== undefined) {
    DAG_STATS.collisionBoxCacheHits += 1;
    return hit.boxes;
  }
  DAG_STATS.collisionBoxCacheMisses += 1;
  const out: FollowerBox[] = [];
  for (const box of session.world.aabbs) {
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
  COLLISION_BOX_CACHE.set(key, { boxes: out });
  if (COLLISION_BOX_CACHE.size > COLLISION_BOX_CACHE_MAX) {
    const first = COLLISION_BOX_CACHE.keys().next().value;
    if (first !== undefined) COLLISION_BOX_CACHE.delete(first);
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
  // 396: the nav place walk must not start inside the follower clearance; the
  // shared planPath enforces this for point walks, this is the place-walk guard.
  const walkStartClear = (pose: Pose): boolean => {
    const clearance = D.movement.walkClearanceM;
    if (!standFree(session, pose.x, pose.z, pose.y, clearance)) return false;
    const radius = session.world.pawnRadius + clearance;
    const height = session.world.pawnHeight;
    for (const box of shutDoorBoxes(session)) {
      if (box.maxY <= pose.y + 0.05 || box.minY >= pose.y + height) continue;
      if (capsuleOverlapsAabb(pose.x, pose.y, pose.z, radius, height, box)) return false;
    }
    return true;
  };
  const walkToPlace = (place: string, pose: Pose): Walk | undefined => {
    const graph = session.world.sceneGraph();
    if (!graph) return undefined;
    log(`PLANSTART what=place at=${pose.x.toFixed(2)},${pose.y.toFixed(2)},${pose.z.toFixed(2)} place=${place} near=${startBoxes(session, pose, new Set(), D.movement.walkClearanceM)}`);
    // 403: no bot pre-plan gate. The 402 planWedge is the caller's escape from
    // the host face; a clear start falls through to the normal place route.
    const wedge = planWedge(graph, pose, gate, {
      view: navView(session, new Set()),
      cache,
      regions: bakedRegions(session),
      clearance: D.movement.walkClearanceM,
      maxM: D.movement.dewedgeM,
    });
    const extDiag: string[] = [];
    const ext = extendWedgeGoal(session, graph, pose, wedge, new Set(), D.movement.dewedgeM, D.movement.walkClearanceM, extDiag);
    log(`PLANWEDGE what=place at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} place=${place} wedge=${wedge.ok ? "ok" : wedge.reason} ext=${ext ? `clear=${ext.clear[0].toFixed(2)},${ext.clear[2].toFixed(2)} goal=${ext.goal[0].toFixed(2)},${ext.goal[2].toFixed(2)}` : "none"} maxM=${D.movement.dewedgeM.toFixed(2)} diag=${extDiag.slice(0, 6).join(";")} v=${(globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.CE_480_VARIANT ?? "-"}`);
    logWedge(log, pose, wedge, D.movement.dewedgeM, ext?.goal);
    if (wedge.ok && ext) {
      const points: Triple[] = [[pose.x, pose.y, pose.z], ext.goal];
      log(`PLANEND what=place kind=wedge points=${points.length} len=${Math.hypot(points[1]![0] - points[0]![0], points[1]![2] - points[0]![2]).toFixed(2)}`);
      const walked: WedgeWalk = {
        points,
        wedge: true,
        clearance: 0,
      };
      return walked;
    }
    if (!wedge.ok && wedge.reason === "no-clear-start") {
      log(`PLANEND what=place kind=none reason=no-clear-start at=${pose.x.toFixed(2)},${pose.z.toFixed(2)}`);
      log(`no plan: start-blocked at=${pose.x.toFixed(2)},${pose.z.toFixed(2)}`);
      return undefined;
    }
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
    // 486: the DAG planner resolves a blocked target to a same-place clear
    // endpoint (planWedge); no feet-floor occupancy grid is built.
    const goal = target;
    // 214: the main nav's `planLegs` may cross a shut-unlocked exit door and
    // return points; the point walk owns the press. Read the place route first:
    // a shut door on it means walk to its near pocket, press, then re-plan.
    // 475: the walk plan summary (the pickup's safe-stand leg, the door/slot legs,
    // the outside routes). The follower's rem/scale is the existing FOLLOWER trace.
    const logWalkPlan = (kind: string, points: readonly Triple[], doorId?: string, wedge = false, reason?: string): void => {
      let len = 0;
      for (let i = 1; i < points.length; i += 1) {
        len += Math.hypot(points[i]![0] - points[i - 1]![0], points[i]![2] - points[i - 1]![2]);
      }
      log(`WALKPLAN kind=${kind} from=${pose.x.toFixed(2)},${pose.z.toFixed(2)} goal=${goal.x.toFixed(2)},${goal.z.toFixed(2)} points=${points.length} len=${len.toFixed(2)} wedge=${wedge ? 1 : 0} door=${doorId ?? "-"}${reason ? ` reason=${reason}` : ""}`);
    };
    const herePlace = placeAt(graph, pose.x, pose.y, pose.z).id;
    const goalPlace = placeAt(graph, goal.x, goal.y, goal.z).id;
    log(`PLANSTART what=point at=${pose.x.toFixed(2)},${pose.y.toFixed(2)},${pose.z.toFixed(2)} place=${herePlace} goal=${goal.x.toFixed(2)},${goal.z.toFixed(2)} goalPlace=${goalPlace} target=${target.x.toFixed(2)},${target.z.toFixed(2)} near=${startBoxes(session, pose, omit, D.movement.walkClearanceM)}`);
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
      // 403: the 402 shared bounded wedge replaces the 320 phantom 1.2 m
      // alt-start. It starts at the actual host face; the follower moves the
      // body to the clear start, and the step's re-plan owns the target.
      if (plan.reason === "start-blocked") {
        const wedge = planWedge(graph, pose, gate, {
          view: navView(session, omit),
          cache,
          regions: bakedRegions(session),
          clearance: D.movement.walkClearanceM,
          maxM: D.movement.dewedgeM,
        });
        const extDiag: string[] = [];
        const ext = extendWedgeGoal(session, graph, pose, wedge, omit, D.movement.dewedgeM, D.movement.walkClearanceM, extDiag);
        log(`PLANWEDGE what=point at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} goal=${goal.x.toFixed(2)},${goal.z.toFixed(2)} near=${startBoxes(session, pose, omit, D.movement.walkClearanceM)} wedge=${wedge.ok ? "ok" : wedge.reason} ext=${ext ? `clear=${ext.clear[0].toFixed(2)},${ext.clear[2].toFixed(2)} goal=${ext.goal[0].toFixed(2)},${ext.goal[2].toFixed(2)}` : "none"} maxM=${D.movement.dewedgeM.toFixed(2)} diag=${extDiag.slice(0, 6).join(";")} v=${(globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.CE_480_VARIANT ?? "-"}`);
        logWedge(log, pose, wedge, D.movement.dewedgeM, ext?.goal);
        if (wedge.ok && ext) {
          const points: Triple[] = [[pose.x, pose.y, pose.z], ext.goal];
          logWalkPlan("wedge", points, undefined, true);
          const walked: WedgeWalk = {
            points,
            wedge: true,
            clearance: 0,
          };
          return walked;
        }
      }
      logWalkPlan("none", [], undefined, false, plan.reason);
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
    const wedge = walked as WedgeWalk;
    return createBotFollower(walked.points, {
      radius: session.world.pawnRadius,
      height: session.world.pawnHeight,
      boxes: [...collisionBoxes(session), ...shutDoorBoxes(session)],
      world: session.world,
      clearance: wedge.clearance ?? D.movement.walkClearanceM,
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
