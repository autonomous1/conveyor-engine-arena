/**
 * Bot pose. Inputs are world-space: `wishPlanar` integrates `moveX` / `moveZ`
 * directly, the same frame the host uses. The browser client is unchanged.
 */
// ARCHITECTURE: The bot's own motion predictor using the host's movement functions.
// Wiring: The brain advances it from world.self(); it is not the browser EngineClient.
import {
  MOVE_DT,
  approachVelocity,
  floorAlongMove,
  wishPlanar,
  type FloorBox,
} from "../../../src/shared/movements.js";
import { DEFAULT_DOCTRINE, type BrainDoctrine } from "./brain-json.js";

/**
 * Predicted feet plus planar velocity and yaw; the y is the floor under the move.
 */
export type PredictPose = {
  x: number;
  y: number;
  z: number;
  vx: number;
  vz: number;
  yaw: number;
};

/**
 * The host snapshot pose the predictor pulls toward.
 */
export type AuthoritativePose = { x: number; y: number; z: number; yaw: number };

/**
 * The bot's motion model: snap above `snapM` error, blend `blend` otherwise.
 */
export type MotionPredictor = {
  readonly predictOwned: boolean;
  pose(): PredictPose | undefined;
  /**
   * Integrate the previous command, then pull toward the snapshot.
   * An error above `snapM` snaps. Otherwise each tick closes `blend` of the gap.
   */
  advance(
    auth: AuthoritativePose | undefined,
    cmd: { moveX: number; moveZ: number; yaw: number } | undefined,
    boxes: readonly FloorBox[],
    radius: number,
    dt?: number,
  ): PredictPose | undefined;
};

/**
 * Create a predictor; false makes advance() copy authority exactly.
 * @param doctrine the `predict` tier; defaults to the base-tree snap 1 m / blend 20%.
 */
export function createMotionPredictor(predictOwned = true, doctrine: BrainDoctrine["predict"] = DEFAULT_DOCTRINE.predict): MotionPredictor {
  let pose: PredictPose | undefined;
  return {
    predictOwned,
    pose() {
      return pose ? { ...pose } : undefined;
    },
    advance(auth, cmd, boxes, radius, dt = MOVE_DT) {
      if (!predictOwned) {
        if (!auth) return undefined;
        pose = { x: auth.x, y: auth.y, z: auth.z, vx: 0, vz: 0, yaw: auth.yaw };
        return { ...pose };
      }
      if (!pose) {
        if (!auth) return undefined;
        pose = { x: auth.x, y: auth.y, z: auth.z, vx: 0, vz: 0, yaw: auth.yaw };
      } else if (cmd) {
        const wish = wishPlanar(cmd.moveX, cmd.moveZ);
        const vel = approachVelocity({ x: pose.vx, z: pose.vz }, wish);
        const x = pose.x + vel.x * dt;
        const z = pose.z + vel.z * dt;
        const y = floorAlongMove(boxes, pose.x, pose.z, x, z, radius, pose.y);
        pose = { x, y, z, vx: vel.x, vz: vel.z, yaw: cmd.yaw };
      }
      if (auth && pose) {
        const err = Math.hypot(auth.x - pose.x, auth.z - pose.z);
        if (err > doctrine.snapM) {
          pose = { x: auth.x, y: auth.y, z: auth.z, vx: 0, vz: 0, yaw: auth.yaw };
        } else {
          pose = {
            x: pose.x + (auth.x - pose.x) * doctrine.blend,
            y: pose.y + (auth.y - pose.y) * doctrine.blend,
            z: pose.z + (auth.z - pose.z) * doctrine.blend,
            vx: pose.vx,
            vz: pose.vz,
            yaw: pose.yaw,
          };
        }
      }
      return pose ? { ...pose } : undefined;
    },
  };
}
