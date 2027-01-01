/**
 * 524 — the shared exact-static query: the 3D capsule against the 521 exact
 * static DAG plus the floor/step-up/step-down query, with the props/doors/
 * elevators/pickups AABB exception.
 *
 * The 520 POC (`packages/bot-client/proto/nav/dag-collision.ts`) is the bot-lane
 * 2.5D reference (an XZ circle + the capsule y-span); the 522 exact-DAG
 * controls name the floors/stairs as the 3D/floor prerequisite. This module is
 * the host/shared query: the capsule's vertical span against the DAG's static
 * triangles, the exact floor/step query (the 521 floors/landings/stairs), and
 * the AABB exception (the props/pickups, lifts and the dynamic shut door
 * leaves). The 1,654 static AABBs/`view.aabbs` and the kernel's AABB push-out
 * stay until the D1; the host has no navigation.
 */
// ARCHITECTURE: The host's exact static movement query: classify the AABB
//   exception, the 3D capsule vs the exact DAG triangles, and the exact
//   floor/step-up/step-down.
// Wiring: shared/movements.ts `enqueuePlanarMove`/`enqueueOwnedMove` consume it;
//   server/game.ts threads the loaded DAG/exception (from arena-host.ts) into
//   the tick's movement. The 520 POC's bot lane is the 2.5D reference.
// Order: the exception is classified from the live view AABBs + the dynamic
//   door leaves; the floor/step query runs before the capsule collision at the
//   prospective position so a step-up is mounted, not blocked.
// Invariants: the static buildings/rooms AABBs are never read as AABB geometry
//   (`staticAabbReads` stays 0); the floor/step query uses the DAG's upward
//   triangles, not the AABB floor; the capsule is the vertical span (feet to
//   feet + height) + the XZ circle (test:
//   exact_capsule_blocks_the_wall_and_steps_the_floor).
import { Box3, Vector3 } from "three";
import type { SpatialDAG, StaticChunk } from "../spatial-dag.js";
import type { ArenaView } from "../arena-view.js";
import { capsuleOverlapsAabb } from "../pickups.js";

/** One exception AABB (the props/pickups, lifts, generic and door leaves). */
export type ExactBox = {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  minY?: number;
  maxY?: number;
  id?: number;
  source?: string;
};

/** The static DAG + the non-static AABB exception the host movement uses. */
export type ExactStaticSource = {
  dag?: SpatialDAG;
  /** The non-static AABBs from the view (props/pickups/lifts/generic). */
  exception: readonly ExactBox[];
  /** The live dynamic exception (the shut door leaves); read per query. */
  dynamic?: () => readonly ExactBox[];
};

/** The 520 source classes (the static buildings/rooms are the DAG; the rest the exception). */
export type ExactSourceClass = "static" | "prop" | "lift" | "aabb" | "unnamed";

/** The exception classification result (the 520's shape, the host movement's input). */
export type ExactClassification = {
  staticCount: number;
  exception: ExactBox[];
  exceptionCount: number;
  props: number;
  lifts: number;
  generic: number;
  unnamed: number;
};

const Y_EPS = 1e-9;
const DEGENERATE = 1e-9;
const UPWARD = 0.2;
const STEP_SLOP = 1e-4;

/**
 * The 520's source class: the static buildings/rooms have no `-box`/`lift:`/
 * `aabb` source; the props/pickups are `*-box`, the lifts `lift:*`, the generic
 * `aabb`; an unnamed box is static (the DAG) and counted.
 */
export function exactSourceClass(source: string | undefined): ExactSourceClass {
  if (source === undefined || source.length === 0) return "unnamed";
  if (source === "aabb") return "aabb";
  if (source.startsWith("lift:")) return "lift";
  if (source.endsWith("-box")) return "prop";
  return "static";
}

/**
 * Classify the view AABBs into the static buildings/rooms source (the DAG) and
 * the non-static exception (the props/pickups, lifts, generic). The static
 * AABBs are the current kernel collision set until the D1; the exact query uses
 * the DAG for them.
 * @invariant The static AABB geometry is not an input to the exact query; the
 *            exception is the only AABB list (test:
 *            exact_capsule_blocks_the_wall_and_steps_the_floor).
 */
export function classifyExactAabbs(aabbs: readonly { source?: string; minX: number; maxX: number; minZ: number; maxZ: number; minY?: number; maxY?: number; id?: number }[]): ExactClassification {
  const exception: ExactBox[] = [];
  let staticCount = 0;
  let props = 0;
  let lifts = 0;
  let generic = 0;
  let unnamed = 0;
  for (const box of aabbs) {
    const cls = exactSourceClass(box.source);
    if (cls === "static") {
      staticCount += 1;
      continue;
    }
    if (cls === "unnamed") {
      staticCount += 1;
      unnamed += 1;
      continue;
    }
    exception.push({
      minX: box.minX,
      maxX: box.maxX,
      minZ: box.minZ,
      maxZ: box.maxZ,
      ...(box.minY === undefined ? {} : { minY: box.minY }),
      ...(box.maxY === undefined ? {} : { maxY: box.maxY }),
      ...(box.id === undefined ? {} : { id: box.id }),
      ...(box.source === undefined ? {} : { source: box.source }),
    });
    if (cls === "prop") props += 1;
    else if (cls === "lift") lifts += 1;
    else generic += 1;
  }
  return { staticCount, exception, exceptionCount: exception.length, props, lifts, generic, unnamed };
}

/** The exception AABBs of a view (the static buildings/rooms excluded). */
export function exactExceptionAabbs(view: Pick<ArenaView, "aabbs">): ExactBox[] {
  return classifyExactAabbs(view.aabbs).exception;
}

/** The 520's 2D triangle closest point, including the degenerate edge-nearest branch. */
function closestOnTriangle2d(px: number, pz: number, ax: number, az: number, bx: number, bz: number, cx: number, cz: number): { dist: number; x: number; z: number } {
  const area = (bx - ax) * (cz - az) - (cx - ax) * (bz - az);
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

function yOverlap(minY: number, maxY: number, y: number, height: number): boolean {
  return !(maxY <= y + Y_EPS || minY >= y + height);
}

type Tri = { a: Vector3; b: Vector3; c: Vector3 };

/** The capsule's AABB scan over the exact DAG's chunks; the callback may stop. */
function scanChunk(
  chunk: StaticChunk,
  x: number,
  y: number,
  z: number,
  reach: number,
  height: number,
  onTri: (tri: Tri) => boolean,
): void {
  const box = new Box3(new Vector3(x - reach, y, z - reach), new Vector3(x + reach, y + height, z + reach));
  chunk.bvh.shapecast({
    intersectsBounds: (bounds: Box3): boolean => bounds.intersectsBox(box),
    intersectsTriangle: (tri): boolean => {
      const ys = triY(tri);
      if (!yOverlap(ys.min, ys.max, y, height)) return false;
      return onTri(tri);
    },
  });
}

/**
 * Is the capsule's vertical span blocked by the exact static DAG or the AABB
 * exception? The capsule is the XZ circle + the feet-to-head vertical span (the
 * 520 2.5D capsule's vertical extent); the floor/step query is separate.
 * @post A triangle whose y-span is entirely at/below the feet or above the head
 *       does not block; the static AABB geometry is never read.
 */
export function exactStaticBlocked(
  source: ExactStaticSource,
  x: number,
  y: number,
  z: number,
  radius: number,
  height: number,
): boolean {
  const dag = source.dag;
  if (dag !== undefined) {
    for (const chunk of dag.chunks) {
      let hit = false;
      scanChunk(chunk, x, y, z, radius, height, (tri) => {
        const d = closestOnTriangle2d(x, z, tri.a.x, tri.a.z, tri.b.x, tri.b.z, tri.c.x, tri.c.z).dist;
        if (d <= radius + Y_EPS) {
          hit = true;
          return true;
        }
        return false;
      });
      if (hit) return true;
    }
  }
  const test = (box: ExactBox): boolean => {
    const minY = box.minY ?? -Infinity;
    const maxY = box.maxY ?? Infinity;
    return capsuleOverlapsAabb(x, y, z, radius, height, {
      minX: box.minX,
      maxX: box.maxX,
      minZ: box.minZ,
      maxZ: box.maxZ,
      minY: Number.isFinite(minY) ? minY : -1e9,
      maxY: Number.isFinite(maxY) ? maxY : 1e9,
    });
  };
  for (const box of source.exception) if (test(box)) return true;
  for (const box of source.dynamic?.() ?? []) if (test(box)) return true;
  return false;
}

/** The exception AABB floor under the disc (the AABB floor for the exception only). */
function exceptionFloor(
  boxes: readonly ExactBox[],
  x: number,
  z: number,
  radius: number,
  feet: number,
  step: number,
): number {
  const r = radius > 0 ? radius : 0;
  const limit = feet + step + STEP_SLOP;
  let floor = 0;
  for (const box of boxes) {
    if (box.minY === undefined || box.maxY === undefined) continue;
    if (!Number.isFinite(box.minY) || !Number.isFinite(box.maxY)) continue;
    const top = Math.max(box.minY, box.maxY);
    if (top > limit) continue;
    const minX = Math.min(box.minX, box.maxX) - r;
    const maxX = Math.max(box.minX, box.maxX) + r;
    const minZ = Math.min(box.minZ, box.maxZ) - r;
    const maxZ = Math.max(box.minZ, box.maxZ) + r;
    if (x <= minX || x >= maxX || z <= minZ || z >= maxZ) continue;
    if (top > floor) floor = top;
  }
  return floor;
}

/**
 * The exact floor under the capsule at (x, z): the highest upward static DAG
 * triangle (the 521 floors/landings/stairs) within the capsule radius and at
 * most `step` above the feet, and the exception AABB floor. The upward test is
 * the normal's y component; the triangle's plane gives the y at the closest
 * point (the stairs are sloped).
 * @post A floor at the feet (or the room floor 0) is returned; a wall's top
 *       above the step is not; the exception props/lifts are the AABB floor.
 */
export function exactFloorAt(
  source: ExactStaticSource,
  x: number,
  z: number,
  radius: number,
  feet: number,
  step: number,
): number {
  const limit = feet + step + STEP_SLOP;
  let floor = 0;
  const dag = source.dag;
  if (dag !== undefined) {
    for (const chunk of dag.chunks) {
      const box = new Box3(
        new Vector3(x - radius, Math.min(feet, 0) - 1e-3, z - radius),
        new Vector3(x + radius, limit + 1e-3, z + radius),
      );
      chunk.bvh.shapecast({
        intersectsBounds: (bounds: Box3): boolean => bounds.intersectsBox(box),
        intersectsTriangle: (tri): boolean => {
          const ux = tri.b.x - tri.a.x;
          const uy = tri.b.y - tri.a.y;
          const uz = tri.b.z - tri.a.z;
          const vx = tri.c.x - tri.a.x;
          const vy = tri.c.y - tri.a.y;
          const vz = tri.c.z - tri.a.z;
          const nx = uy * vz - uz * vy;
          const ny = uz * vx - ux * vz;
          const nz = ux * vy - uy * vx;
          const len = Math.hypot(nx, ny, nz);
          if (!(len > Y_EPS) || ny / len <= UPWARD) return false;
          const near = closestOnTriangle2d(x, z, tri.a.x, tri.a.z, tri.b.x, tri.b.z, tri.c.x, tri.c.z);
          if (near.dist > radius + Y_EPS) return false;
          // The plane's y at the closest point (the floors are horizontal, the
          // stairs sloped); the triangle's plane is the walkable surface.
          const y = tri.a.y - ((nx * (near.x - tri.a.x) + nz * (near.z - tri.a.z)) / ny);
          if (y > limit || y <= floor) return false;
          floor = y;
          return false;
        },
      });
    }
  }
  const boxFloor = exceptionFloor(source.exception, x, z, radius, feet, step);
  if (boxFloor > floor) floor = boxFloor;
  for (const box of source.dynamic?.() ?? []) {
    const y = exceptionFloor([box], x, z, radius, feet, step);
    if (y > floor) floor = y;
  }
  return floor;
}

/**
 * The exact floor along a planar step, sampling every 0.1 m and letting each
 * sample start from the previous height (a run of <= STEP_HEIGHT steps is a
 * staircase; a taller face is a wall).
 * @post The last sample is where the capsule rests.
 */
export function exactFloorAlongMove(
  source: ExactStaticSource,
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  radius: number,
  feet: number,
  step: number,
): number {
  const dx = x1 - x0;
  const dz = z1 - z0;
  const dist = Math.hypot(dx, dz);
  const n = Math.max(1, Math.ceil(dist / 0.1));
  let y = feet;
  for (let i = 0; i <= n; i += 1) {
    const t = i / n;
    y = exactFloorAt(source, x0 + dx * t, z0 + dz * t, radius, y, step);
  }
  return y;
}
