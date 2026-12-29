// ARCHITECTURE: The shared nav safety helpers the bot-client's follower imports:
//   the lower-id priority, the door passage/stand geometry, and wishTo.
// Wiring: packages/bot-client/src/nav/follow, nav/move, nav/service, brain and
//   commands import these helpers; the 496 retired the old grid follower.
// Order: pure helpers; no per-walk state.
// Invariants: shouldYield is the lower id, both directions (test:
//   shouldYield_is_the_lower_id_rule); doorPassage is never wider than the
//   physical gap (test: portalGap_returns_the_wall_gap_not_the_width).
import {
  DOOR_GAP_DEPTH_M,
  DOOR_USE_OUTWARD_M,
  doorYawRadians,
  type DoorRuntime,
} from "../doors.js";
import { moveIntent } from "../look.js";
import type { ScenePortal } from "../scene-graph.js";

/** The door-stand standoff from the use volume (the shared door-stand geometry). */
const DOOR_STAND_M = 0.3;

/**
 * Pose type.
 */
export type Pose = { x: number; y: number; z: number; vx: number; vz: number; yaw: number };

/**
 * Follow Pawn type.
 */
export type FollowPawn = { x: number; z: number; radius: number; /** 324: the pawn id (the priority rule). */ id?: number };

/**
 * Follow Input type.
 */
export type FollowInput = { moveX: number; moveZ: number; yaw: number };

/**
 * Follow Step type.
 */
export type FollowStep = {
  input: FollowInput;
  status: "running" | "arrived" | "stuck";
  /**
   * 319: `aperture` when the stuck latched at a door strip (the shorter window);
   * 324: `pawn` when a pawn is within the body gap (a dynamic blocker — the
   * brain waits once before replanning, unlike the static geometry).
   */
  reason?: "aperture" | "pawn";
};

/**
 * 324: the deterministic priority — the lower id leads. The higher id yields;
 * both pawns compute it from the ids alone (no negotiation).
 * @post A pawn with no id (an unknown body) has no priority over the self.
 * @invariant The rule is the lower id, both directions (test: shouldYield_is_the_lower_id_rule).
 */
export function shouldYield(selfId: number | undefined, other: FollowPawn): boolean {
  return selfId !== undefined && other.id !== undefined && other.id < selfId;
}

/**
 * A door crossing passage: a strip around the portal's `at` segment that the
 * follower treats as free even when the raster cell is blocked.
 */
export type Passage = { a: { x: number; z: number }; b: { x: number; z: number }; halfWidth: number };

/**
 * The passage of an open door, using the exact wall gap and a 5 mm inset.
 * @post Undefined when the portal is not a door, or the half-width
 *       `(min(gap, width) − 2·radius)/2 − 0.005` is not positive.
 * @why A 0.25 m raster cannot hold a 0.147 m strip; the point on the strip can.
 *      The 267 matrix used the portal width (1.073) instead of the wall gap
 *      (1.070) and crossed the 30–45° cells with 1 mm; the 5 mm inset pins the
 *      physical gap, never wider.
 * @invariant The passage is never wider than the physical wall gap
 *            (test: portalGap_returns_the_wall_gap_not_the_width).
 */
export function doorPassage(portal: ScenePortal, radius: number, gap: number = portal.width): Passage | undefined {
  if (portal.kind !== "door") return undefined;
  const half = (Math.min(gap, portal.width) - 2 * radius) / 2 - 0.005;
  if (!(half > 1e-9)) return undefined;
  return {
    a: { x: portal.at.a[0], z: portal.at.a[2] },
    b: { x: portal.at.b[0], z: portal.at.b[2] },
    halfWidth: half,
  };
}

/**
 * Door Side type.
 */
export type DoorSide = "in" | "out";

/**
 * Wish toward `target`. Yaw 0 faces world +Z, the same frame `moveIntent` uses.
 * `scale` is the forward fraction the host multiplies by `MOVE_SPEED`.
 * @see moveIntent
 */
export function wishTo(pose: Pose, target: { x: number; z: number }, scale: number): FollowInput {
  const yaw = Math.atan2(target.x - pose.x, target.z - pose.z);
  const { moveX, moveZ } = moveIntent(yaw, scale, 0);
  return { moveX, moveZ, yaw };
}

/**
 * Point 0.3 m outside `doorUseVolume` on `side`, facing the opening.
 * @post `out` is local +Z (in front of the leaf); `in` is local −Z (through
 *       the gap). A pawn radius of 0.5 m at this point overlaps the volume, so
 *       `pickDoorForUse` can hit it.
 */
export function doorStand(
  door: Pick<DoorRuntime, "position" | "yaw" | "hinge" | "size">,
  side: DoorSide,
): { x: number; y: number; z: number; yaw: number } {
  const theta = doorYawRadians(door.yaw);
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  const mid = door.hinge === "left" ? door.size[0] * 0.5 : -door.size[0] * 0.5;
  const localZ = side === "out" ? DOOR_USE_OUTWARD_M + DOOR_STAND_M : -DOOR_GAP_DEPTH_M - DOOR_STAND_M;
  const x = door.position[0] + mid * c + localZ * s;
  const z = door.position[2] - mid * s + localZ * c;
  const cx = door.position[0] + mid * c;
  const cz = door.position[2] - mid * s;
  return { x, y: door.position[1], z, yaw: Math.atan2(cx - x, cz - z) };
}

