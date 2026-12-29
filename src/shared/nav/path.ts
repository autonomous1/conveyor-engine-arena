// ARCHITECTURE: The bounded same-place start wedge for a collision-blocked
//   host face. The 496 removed the shared 490 point route (`planPath`/
//   `planDagPoint`) and the occupancy-grid fallback; the bot-client's own nav
//   owns the point route.
// Wiring: the bot-client's nav/move and nav/follow call planWedge; the AABB
//   `navBoxes` is the shared geometry.
// Order: one bounded local search from the actual pose; it never runs through
//   a route planner.
// Invariants: a wedge starts at the actual pose and ends at a same-place clear
//   start (test: plan_wedge_returns_a_contiguous_escape_from_the_host_face).
import type { ArenaView } from "../arena-view.js";
import { capsuleOverlapsAabb } from "../pickups.js";
import { navBoxes } from "./nav-boxes.js";
import type { NavCache } from "./legs.js";
import type { BakedRegionsFile } from "./regions.js";
import type { Gate, Vec3Like } from "./route.js";
import { placeAt, type CabState, type SceneGraph, type Vec3 } from "../scene-graph.js";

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

