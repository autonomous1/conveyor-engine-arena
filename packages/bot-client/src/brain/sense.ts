/**
 * Task 332 R4 — the sense layer.
 *
 * The observations the brain reads from BotSession/BotWorld: the world snapshot,
 * the policy observation (health/threat/cover), the door/pickup watch keys and
 * the team centroid. It does not plan, route or tick a step.
 */
// ARCHITECTURE: the observation layer: the world snapshot (snapshot/here), the policy observation
//   (health/threat/cover), the door/pickup watch parts, the team centroid and the floor boxes; it
//   returns facts/strings, never plans, routes or steps.
// Wiring: brain.ts creates one mission sense per run (createMissionSense) and passes it to the
//   world-state build and the policy; the policy calls observe() for its PolicyObservation.
// Order: observe -> buildWorldState (brain) -> the policy facts; the snapshot/here is read before
//   each plan's state build.
// Invariants: no planning/nav/step state here; the snapshot's sticky/collected come from the brain's
//   run state; the observation is read-only (the sense never sends an input).
import type { BotCtx } from "../../../../src/shared/bots/actions.js";
import { INPUT_HZ } from "../../../../src/shared/look.js";
import type { FollowInput, Pose } from "../../../../src/shared/nav/follow.js";
import type { WorldSnapshot } from "../../../../src/shared/bots/state.js";
import type { FloorBox } from "../../../../src/shared/movements.js";
import { buildGrid, navBoxes, specForPlace, type Grid } from "../../../../src/shared/nav/grid.js";
import type { SceneGraph } from "../../../../src/shared/scene-graph.js";
import type { BotSession } from "../connection.js";
import { navView } from "../nav/move.js";
import { createNavCache } from "../../../../src/shared/nav/legs.js";
import { observeCombat, threatWatchKey, type BrainDoctrine, type BrainPolicy, type HpClock, type PolicyObservation } from "../brain-json.js";
import { createMotionPredictor } from "../predict.js";

/** The live values the policy observation reads. */
export type SenseInput = {
  clock: HpClock;
  now: number;
  target?: number;
  enemies?: ReadonlySet<number>;
  ctx?: BotCtx;
};

/** The observation for one plan build. */
export function observe(input: SenseInput, session: BotSession, policy: BrainPolicy): PolicyObservation {
  void policy;
  return observeCombat(session, input.clock, input.now, {
    missionTarget: input.target,
    enemies: input.enemies,
    ...(input.ctx ? { ctx: input.ctx } : {}),
  });
}

/**
 * The centroid of the session's own team (the operator excluded) — the seats
 * read the same pawns, so each computes the same point and the same exit door.
 * @post Undefined without a self; with no roster team, the self alone.
 */
export function teamCentroid(session: BotSession, operatorId?: number): { x: number; z: number } | undefined {
  const self = session.world.self();
  if (!self) return undefined;
  const team = session.world.teamOf?.(self.id);
  const ids = team === undefined
    ? [self.id]
    : [...session.world.playerIds()].filter((id) => session.world.teamOf?.(id) === team && id !== operatorId).sort((a, b) => a - b);
  const mates = [self, ...session.world.others()].filter((pawn) => ids.includes(pawn.id));
  if (mates.length === 0) return undefined;
  return {
    x: mates.reduce((sum, pawn) => sum + pawn.x, 0) / mates.length,
    z: mates.reduce((sum, pawn) => sum + pawn.z, 0) / mates.length,
  };
}





/** Face the leaf with `wishTo` (scale 0 holds) and press use. The host opens a lock in one press; a shut unlocked leaf gets a second press. */
export function watchParts(
  session: BotSession,
  enemies?: ReadonlySet<number>,
): { doors: string; pickups: string; threat: string } {
  return {
    doors: session.world.doors().map((door) => `${door.id}:${door.open ? 1 : 0}:${door.locked ? 1 : 0}`).join(","),
    pickups: [...session.world.pickups()].sort().join(","),
    threat: threatWatchKey(session, enemies),
  };
}


/** Whether the world no longer lists the pickup id (a taken pickup). */
export function pickupGone(session: BotSession, id: string): boolean {
  return !session.world.pickups().includes(id);
}

/** The world's AABBs in the floor-box shape the movement predictor reads. */
export function floorBoxes(session: BotSession): FloorBox[] {
  return session.world.aabbs.map((box) => ({
    minX: box.minX,
    maxX: box.maxX,
    minZ: box.minZ,
    maxZ: box.maxZ,
    ...(box.minY !== undefined ? { minY: box.minY } : {}),
    ...(box.maxY !== undefined ? { maxY: box.maxY } : {}),
  }));
}






/** The outside place's 0.5 m grid, cached with the door/cab state (kept for the cleanup follow-up). */
export function outsideGridFor(
  session: BotSession,
  graph: SceneGraph,
  omit: ReadonlySet<string>,
  cache: ReturnType<typeof createNavCache>,
): Grid | undefined {
  const spec = specForPlace(graph, "outside");
  if (!spec) return undefined;
  const view = navView(session, omit);
  const shut = new Set<string>();
  for (const door of view.doors) if (!door.open) shut.add(door.id);
  // 204: the live cab boxes must be in the grid. Without `cabs`, `navBoxes`
  // drops every elevator-room box (`roomShift` = "drop"), so the walker routes
  // through the cab walls the collision detector reports (the goap-tasks-2
  // stuck loop). The cache key includes the cab signature so a moved cab
  // rebuilds the grid.
  const cabs = session.world.cabs?.() ?? [];
  const cabKey = cabs.map((cab) => `${cab.id}:${cab.at}:${cab.y}`).join(",");
  // 0.25 m is ~288 ms for the whole outside (220k cells); 0.5 m is ~166 ms.
  const key = `outside|${[...omit].sort().join(",")}|${[...shut].sort().join(",")}|${view.pawnRadius}|${view.pawnHeight}|${cabKey}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const grid = buildGrid(spec.area, navBoxes(view, graph, shut, cabs), {
    cell: 0.5,
    radius: view.pawnRadius,
    height: view.pawnHeight,
    baseY: spec.baseY,
    block: spec.block,
  });
  cache.set(key, grid);
  return grid;
}







/** The signed angular difference a − b, wrapped to (−π, π]. */
export function angleDiff(a: number, b: number): number {
  let diff = a - b;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  return diff;
}

/** One mission's read-only observations. */
export type MissionSense = {
  here: () => string | undefined;
  snapshot: (moving: boolean) => WorldSnapshot;
  poseNow: (lastCmd: FollowInput | undefined) => Pose | undefined;
};
/** The run-owned inputs of the mission sense: the session, the brain's sticky/collected state and the prediction options. */
export type MissionSenseContext = {
  session: BotSession;
  sticky: () => string | undefined;
  collected: ReadonlySet<string>;
  predictOwned: boolean;
  predict: BrainDoctrine["predict"];
};
/**
 * R4 — the mission's snapshot/here observations; the sticky/collected state belongs to the brain run.
 * @invariant The sense imports no policy/planner/steps module and reads only the session and its
 *            injected options (test: brain_split_import_graph).
 * @see MissionSense
 */
export function createMissionSense(ctx: MissionSenseContext): MissionSense {
  const { session, sticky, collected, predictOwned, predict } = ctx;
  const predictor = createMotionPredictor(predictOwned, predict);
  const here = (): string | undefined => {
    const self = session.world.self();
    if (!self) return undefined;
    return session.world.placeOf(self)?.id;
  };
  const snapshot = (moving: boolean): WorldSnapshot => {
    const place = here();
    const at = moving ? (place ?? "outside") : (sticky() ?? place ?? "outside");
    const held = new Set<string>(session.world.keys());
    for (const id of collected) held.add(id);
    return {
      at,
      pickups: session.world.pickups(),
      heldKeys: [...held],
      doors: session.world.doors(),
      weapon: session.world.weapon(),
      ammo: session.world.ammo(),
    };
  };
  const poseNow = (lastCmd: FollowInput | undefined): Pose | undefined => {
    const auth = session.world.self();
    const steered = predictor.advance(auth, lastCmd, floorBoxes(session), session.world.pawnRadius);
    const src = steered ?? auth;
    if (!src) return undefined;
    return {
      x: src.x,
      y: src.y,
      z: src.z,
      vx: steered?.vx ?? 0,
      vz: steered?.vz ?? 0,
      yaw: src.yaw,
    };
  };
  return { here, snapshot, poseNow };
}

/** The wall-clock graph wait (R4: moved from brain.ts; one of the declared wall-clock sites). */
const NO_GRAPH = "no scene graph (token lacks scene-graph scope?)";
const STEP_MS = 1000 / INPUT_HZ;
function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
/** Wait for the scene graph; the wall-clock wait is the R3's declared wall-clock site. */
export async function waitForGraph(session: BotSession, deadline: number, error: (line: string) => void, graphWaitMs: number): Promise<boolean> {
  const giveUp = Math.min(deadline, Date.now() + graphWaitMs);
  while (!session.world.sceneGraph()) {
    const scope = session.world.scope();
    if (scope && !scope.includes("scene-graph")) {
      error(NO_GRAPH);
      return false;
    }
    if (Date.now() >= giveUp) {
      error(NO_GRAPH);
      return false;
    }
    await wait(STEP_MS);
  }
  return true;
}
