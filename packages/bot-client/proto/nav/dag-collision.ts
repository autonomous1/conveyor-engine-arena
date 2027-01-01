// ARCHITECTURE: The static-DAG capsule/standing collider for the bot's exact collision/stand: the
//   static buildings/rooms obstacles are queried as the raw spatialDAG triangles; the props/pickups
//   (`-box`), lifts (`lift:*`), doors (`shutDoorBoxes`) and the generic `aabb` metadata stay the AABB
//   exception. The 516 standFree/collisionBoxes/shutDoorBoxes/navView filters are kept; only the
//   static buildings/rooms source changes (world.aabbs is still the host's full set).
// Wiring: nav/move.ts standFree/collisionBoxes/navView, nav/follow.ts createBotFollower (the exact
//   capsule probe, blockedAhead and the 485 wall/contact sampler), nav/service.ts pickupSafeStand and
//   navigate.ts makeFollow. The fork shares the one SpatialDAG contract from src/shared/spatial-dag.
// Order: the DAG is loaded lazily from world.spatialDag() and cached per BotWorld; the exception
//   list is derived from the live world.aabbs on every call (the pickup boxes disappear with the
//   taken placement); the module counters are per bot-client process (one command host per worker).
// Invariants: the static buildings/rooms AABBs are never passed to an AABB overlap test
//   (`staticAabbReads` stays 0); the static query is the same 2.5D capsule as the 509/510 contract
//   (an XZ circle plus the capsule y-span), not a 3D sweep; the y rule is the caller's: standFree
//   uses the strict capsuleOverlapsAabb span (y < triMaxY && y + height > triMinY), the follower uses
//   the 485/509 0.05 m tolerance (triMaxY > y + 0.05 && triMinY < y + height); the DAG is the
//   AABB-derived bake (the rooms/slabs are not in the current chunk) and this prototype does not
//   claim the exact mesh.
import { Box3, Vector3 } from "three";
import type { SpatialDAG, StaticChunk } from "../../../../src/shared/spatial-dag.js";
import type { BotWorld, WorldAabb } from "../world.js";

/** One AABB source class for the 520 audit (the static/exceptions split and the source patterns). */
export type AabbSourceClass = "static" | "prop" | "lift" | "aabb" | "unnamed";

/** The 520 static/exceptions classification of one live `world.aabbs` read. */
export type AabbClassification = {
  staticCount: number;
  exceptionCount: number;
  props: number;
  lifts: number;
  generic: number;
  unnamed: number;
  /** The exception boxes (everything that is not the static buildings/rooms source). */
  exception: readonly WorldAabb[];
};

/** The 520 DAGCOLL counters: cumulative per process, file-only per-seat summary. */
export type DagCollStats = {
  /** Static DAG query calls (blocked + nearest). */
  calls: number;
  /** Calls whose static query found a triangle inside the capsule. */
  staticHits: number;
  /** Exception AABB overlap tests (capsule/scalar probes). */
  exception: number;
  /** Exception overlap hits. */
  exceptionHits: number;
  /** Static AABB geometry probes; must stay 0 in the collision/stand path. */
  staticAabbReads: number;
  /** Exception AABBs read in the last classification (the exception list size). */
  exceptionAabbReads: number;
  /** Cumulative static-query wall time, ms (telemetry only; not a behaviour clock). */
  ms: number;
  /** standFree calls. */
  standFree: number;
  /** collisionBoxes calls. */
  collisionBoxes: number;
  /** navView calls (the service pickup stand). */
  navView: number;
  /** The last class counts and the DAG shape. */
  staticClassified: number;
  exceptionClassified: number;
  props: number;
  lifts: number;
  generic: number;
  unnamed: number;
  chunks: number;
  dag: number;
};

const DAG_COLL_STATS: DagCollStats = {
  calls: 0,
  staticHits: 0,
  exception: 0,
  exceptionHits: 0,
  staticAabbReads: 0,
  exceptionAabbReads: 0,
  ms: 0,
  standFree: 0,
  collisionBoxes: 0,
  navView: 0,
  staticClassified: 0,
  exceptionClassified: 0,
  props: 0,
  lifts: 0,
  generic: 0,
  unnamed: 0,
  chunks: 0,
  dag: 0,
};

/** A cumulative DAGCOLL snapshot for the per-seat file-only log (no reset). */
export function dagCollStatsSnapshot(): DagCollStats {
  return { ...DAG_COLL_STATS };
}

/** Reset the 520 counters (tests/offline probes only). */
export function resetDagCollStats(): void {
  for (const key of Object.keys(DAG_COLL_STATS) as Array<keyof DagCollStats>) DAG_COLL_STATS[key] = 0;
}

/** Note one standFree call (the DAGCOLL caller count). */
export function noteStandFree(): void {
  DAG_COLL_STATS.standFree += 1;
}

/** Note one collisionBoxes call (the DAGCOLL caller count). */
export function noteCollisionBoxes(): void {
  DAG_COLL_STATS.collisionBoxes += 1;
}

/** Note one navView call (the service pickup/stand classification). */
export function noteNavView(): void {
  DAG_COLL_STATS.navView += 1;
}

/** Note one exception AABB overlap test and its outcome. */
export function noteExceptionTest(hit: boolean): void {
  DAG_COLL_STATS.exception += 1;
  if (hit) DAG_COLL_STATS.exceptionHits += 1;
}

/**
 * Note a static AABB geometry probe. The 520 collision/stand path never calls this: the static
 * buildings/rooms boxes are classified out by `source` and queried through the DAG instead, so
 * DAGCOLL.staticAabbReads must stay 0 after every run.
 */
export function noteStaticAabbRead(): void {
  DAG_COLL_STATS.staticAabbReads += 1;
}

/**
 * Is this `world.aabbs` source a static buildings/rooms obstacle? The host labels placement-sourced
 * boxes with the placement id: the building/room boxes have no `-box` suffix; the prop and pickup
 * trigger boxes are named `<id>-box`; the elevator overlay is `lift:<id>`; the generic collision
 * metadata is `aabb`. An unnamed box is treated as static (the DAG is the static source) and is
 * counted as `unnamed` so a future manifest cannot hide one.
 * @why the 516 collisionBoxes/navView filters already used `source.endsWith("-box")`; the static/
 *      exception split is the same naming convention, one layer earlier.
 */
export function isStaticAabbSource(source: string | undefined): boolean {
  if (source === undefined || source.length === 0) return true;
  if (source === "aabb") return false;
  if (source.startsWith("lift:")) return false;
  if (source.endsWith("-box")) return false;
  return true;
}

/** The source class of one AABB (the 520 audit). */
export function aabbSourceClass(source: string | undefined): AabbSourceClass {
  if (source === undefined || source.length === 0) return "unnamed";
  if (source === "aabb") return "aabb";
  if (source.startsWith("lift:")) return "lift";
  if (source.endsWith("-box")) return "prop";
  return "static";
}

/**
 * Classify the live `world.aabbs` into the static buildings/rooms source and the AABB exception.
 * @post The exception list is the only list that may reach the AABB overlap tests; the counters
 *       record the last classification (props/pickups, lifts, generic, unnamed).
 */
export function classifyAabbs(world: BotWorld): AabbClassification {
  const exception: WorldAabb[] = [];
  let staticCount = 0;
  let props = 0;
  let lifts = 0;
  let generic = 0;
  let unnamed = 0;
  for (const box of world.aabbs) {
    const source = (box as { source?: string }).source;
    const cls = aabbSourceClass(source);
    if (cls === "static") { staticCount += 1; continue; }
    if (cls === "unnamed") { staticCount += 1; unnamed += 1; continue; }
    exception.push(box);
    if (cls === "prop") props += 1;
    else if (cls === "lift") lifts += 1;
    else generic += 1;
  }
  DAG_COLL_STATS.staticClassified = staticCount;
  DAG_COLL_STATS.exceptionClassified = exception.length;
  DAG_COLL_STATS.exceptionAabbReads = exception.length;
  DAG_COLL_STATS.props = props;
  DAG_COLL_STATS.lifts = lifts;
  DAG_COLL_STATS.generic = generic;
  DAG_COLL_STATS.unnamed = unnamed;
  return { staticCount, exceptionCount: exception.length, props, lifts, generic, unnamed, exception };
}

/** The exception AABB list of a world (props/pickups, lifts, generic, and no unnamed static). */
export function exceptionAabbs(world: BotWorld): readonly WorldAabb[] {
  return classifyAabbs(world).exception;
}

/** One static triangle hit in the follower's 485 wall/contact shape. */
export type StaticNear = {
  source: string;
  nx: number;
  nz: number;
  dist: number;
  face: string;
  chunkId: string;
};

/** The static-DAG capsule collider for one BotWorld (cached; the DAG is static). */
export type DagCollider = {
  readonly dag: SpatialDAG | undefined;
  readonly chunks: number;
  /** Capsule vs the static DAG triangles: XZ circle radius + the capsule y-span. */
  staticBlocked(x: number, y: number, z: number, radius: number, height: number, yMargin: number): boolean;
  /** Nearest static triangle within `probe` (XZ) and the caller's y-span rule. */
  staticNearest(x: number, y: number, z: number, probe: number, height: number, yMargin: number): StaticNear | undefined;
};

const COLLIDERS = new WeakMap<BotWorld, DagCollider>();
const nowMs = (): number => (typeof performance !== "undefined" ? performance.now() : Date.now());
const Y_EPS = 1e-9;
const DEGENERATE = 1e-9;

/**
 * The XZ distance from a point to a triangle's projection, plus the nearest point on that
 * projection. A degenerate (vertical/edge-on) triangle is the nearest of its three segments; a
 * horizontal/area triangle uses the 2D inside test (the floor/ceiling face). The capsule y-span is
 * the caller's separate rule.
 */
function closestOnTriangle2d(px: number, pz: number, ax: number, az: number, bx: number, bz: number, cx: number, cz: number): { dist: number; x: number; z: number } {
  const area = (bx - ax) * (cz - az) - (cx - ax) * (bz - az);
  // The edge nearest is always computed (the degenerate triangles are box
  // artifacts at the real edges: their nearest point is the edge point, not the
  // pose; the 485 WALL normal/face depends on it).
  let best: { dist: number; x: number; z: number } = { dist: Infinity, x: 0, z: 0 };
  for (const [ex0, ez0, ex1, ez1] of [
    [ax, az, bx, bz],
    [bx, bz, cx, cz],
    [cx, cz, ax, az],
  ] as const) {
    const dx = ex1 - ex0;
    const dz = ez1 - ez0;
    const len2 = dx * dx + dz * dz;
    const t = len2 > 1e-12 ? Math.max(0, Math.min(1, ((px - ex0) * dx + (pz - ez0) * dz) / len2)) : 0;
    const qx = ex0 + dx * t;
    const qz = ez0 + dz * t;
    const d = Math.hypot(px - qx, pz - qz);
    if (d < best.dist) best = { dist: d, x: qx, z: qz };
  }
  if (Math.abs(area) >= DEGENERATE) {
    const s1 = (bx - ax) * (pz - az) - (px - ax) * (bz - az);
    const s2 = (cx - bx) * (pz - bz) - (px - bx) * (cz - bz);
    const s3 = (ax - cx) * (pz - cz) - (px - cx) * (az - cz);
    const inside = (s1 >= 0 && s2 >= 0 && s3 >= 0) || (s1 <= 0 && s2 <= 0 && s3 <= 0);
    if (inside) return { dist: 0, x: px, z: pz };
  }
  return best;
}

function triY(tri: { a: Vector3; b: Vector3; c: Vector3 }): { min: number; max: number } {
  return {
    min: Math.min(tri.a.y, tri.b.y, tri.c.y),
    max: Math.max(tri.a.y, tri.b.y, tri.c.y),
  };
}

function yOverlap(minY: number, maxY: number, y: number, height: number, yMargin: number): boolean {
  return !(maxY <= y + yMargin || minY >= y + height);
}

/** One shapecast pass over the chunk's BVH for the capsule's XZ box; the callback may stop. */
function scanChunk(
  chunk: StaticChunk,
  x: number,
  y: number,
  z: number,
  reach: number,
  height: number,
  yMargin: number,
  onTri: (tri: { a: Vector3; b: Vector3; c: Vector3 }) => boolean,
): void {
  const box = new Box3(new Vector3(x - reach, y, z - reach), new Vector3(x + reach, y + height, z + reach));
  chunk.bvh.shapecast({
    intersectsBounds: (bounds: Box3): boolean => bounds.intersectsBox(box),
    intersectsTriangle: (tri): boolean => {
      const ys = triY(tri);
      if (!yOverlap(ys.min, ys.max, y, height, yMargin)) return false;
      return onTri(tri);
    },
  });
}

/** The static-DAG collider for one BotWorld (the DAG is loaded once and cached). */
export function dagColliderFor(world: BotWorld): DagCollider {
  const hit = COLLIDERS.get(world);
  if (hit !== undefined) return hit;
  const dag = world.spatialDag();
  const chunks = dag?.chunks.length ?? 0;
  DAG_COLL_STATS.chunks = chunks;
  DAG_COLL_STATS.dag = dag === undefined ? 0 : 1;
  const scan = (
    x: number,
    y: number,
    z: number,
    reach: number,
    height: number,
    yMargin: number,
    onTri: (tri: { a: Vector3; b: Vector3; c: Vector3 }, chunk: StaticChunk) => boolean,
  ): void => {
    if (dag === undefined) return;
    const started = nowMs();
    try {
      for (const chunk of dag.chunks) scanChunk(chunk, x, y, z, reach, height, yMargin, (tri) => onTri(tri, chunk));
    } finally {
      DAG_COLL_STATS.ms += nowMs() - started;
    }
  };
  const collider: DagCollider = {
    dag,
    chunks,
    staticBlocked(x, y, z, radius, height, yMargin) {
      DAG_COLL_STATS.calls += 1;
      let hitStatic = false;
      scan(x, y, z, radius, height, yMargin, (tri) => {
        const a = tri.a;
        const b = tri.b;
        const c = tri.c;
        const d = closestOnTriangle2d(x, z, a.x, a.z, b.x, b.z, c.x, c.z).dist;
        if (d <= radius + Y_EPS) {
          hitStatic = true;
          return true;
        }
        return false;
      });
      if (hitStatic) DAG_COLL_STATS.staticHits += 1;
      return hitStatic;
    },
    staticNearest(x, y, z, probe, height, yMargin) {
      DAG_COLL_STATS.calls += 1;
      let best: StaticNear | undefined;
      scan(x, y, z, probe, height, yMargin, (tri, chunk) => {
        const a = tri.a;
        const b = tri.b;
        const c = tri.c;
        const near = closestOnTriangle2d(x, z, a.x, a.z, b.x, b.z, c.x, c.z);
        if (near.dist > probe + Y_EPS) return false;
        if (best !== undefined && near.dist >= best.dist) return false;
        const dx = x - near.x;
        const dz = z - near.z;
        const nx = near.dist > 1e-6 ? dx / near.dist : 0;
        const nz = near.dist > 1e-6 ? dz / near.dist : 0;
        const face = Math.abs(nx) >= Math.abs(nz)
          ? (nx > 0 ? "+x" : nx < 0 ? "-x" : "inside")
          : (nz > 0 ? "+z" : nz < 0 ? "-z" : "inside");
        best = { source: `dag:${chunk.id}`, nx, nz, dist: near.dist, face, chunkId: chunk.id };
        return false;
      });
      return best;
    },
  };
  COLLIDERS.set(world, collider);
  return collider;
}
