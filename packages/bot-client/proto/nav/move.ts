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
import { buildGrid, navBoxes, specForPlace, type Grid } from "../../../../src/shared/nav/grid.js";
import { createNavCache, planLegs, type PlanLegsOptions } from "../../../../src/shared/nav/legs.js";
import { planPath, planWedge, type WedgePlan } from "../../../../src/shared/nav/path.js";
import type { BakedRegionsFile } from "../../../../src/shared/nav/regions.js";
import { planRoute, type Gate } from "../../../../src/shared/nav/route.js";
import { capsuleOverlapsAabb, pickupBoxSource, type PickupPlacement } from "../../../../src/shared/pickups.js";
import { placeAt, type SceneGraph, type ScenePortal } from "../../../../src/shared/scene-graph.js";
import type { Triple, Walk, DoorThreadGeometry, DoorThreadStep } from "./types.js";

const RAISED_EPS = 0.05;

/**
 * 403: a wedge walk has a body-radius first leg and its own follower clearance.
 * The `Walk` public shape stays unchanged; the step callers detect `wedge`.
 */
type WedgeWalk = Walk & { wedge?: true; clearance?: number };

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
  const variant480 = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.CE_480_VARIANT;
  const view0 = navView(session, omit);
  let view = view0;
  if (variant480 === "A") {
    // 480 A: the pickup trigger boxes are not walls (the bot collisionBoxes and
    // the 479 startBoxes skip them); the ext's navBoxes includes them, and the
    // present arm pickup blocked the seat-2 ext at the 0.30 m segment.
    const pickupSrc = new Set<string>();
    for (const id of session.world.pickups()) {
      pickupSrc.add(id);
      pickupSrc.add(pickupBoxSource(id));
    }
    view = {
      ...view0,
      aabbs: view0.aabbs.filter((box) => {
        const source = box.source ?? "";
        return !source.endsWith("-box") && source !== "aabb" && !pickupSrc.has(source);
      }),
    };
  }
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

/**
 * The approach grid cell: the door stand/queue and the point walks. 0.1 m lands
 * a centre in the narrowest 0.147 m door strip.
 * @internal Exported for test/bot-grid-cell.test.ts.
 */
export const APPROACH_GRID_CELL = 0.1;

/**
 * The crossing walk-leg grid cell. 0.25 m is enough because an open door's free
 * strip is carried as a point passage, not as a grid cell.
 * @internal Exported for test/bot-grid-cell.test.ts.
 * @why The 251 POC measured p95 74 / max 261 ms at 0.1 on the long walks; 0.25
 *      measured p50 6 / p95 39 / max 83 ms (256).
 */
export const WALK_GRID_CELL = 0.25;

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
 * The walk-leg grid cell for one route: a route with a door portal pays the
 * 0.1 m approach cell; a doorless long walk keeps 0.25.
 * @internal Exported for test/bot-brain-team.test.ts.
 * @post A door on the route → APPROACH_GRID_CELL; otherwise WALK_GRID_CELL.
 * @why 259: the rank-2 crossing steered into wall-27 at 0.25; the door route
 *      needs the finer cell, the doorless walk keeps the cheaper one.
 * @invariant The walk leg grid is 0.1 on a door route and 0.25 otherwise
 *            (test: walkCell_uses_the_approach_cell_on_a_door_route).
 */
export function walkCell(route: { steps: ReadonlyArray<{ portal: { kind: string } }> }): number {
  return route.steps.some((step) => step.portal.kind === "door") ? APPROACH_GRID_CELL : WALK_GRID_CELL;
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

function legOpts(session: BotSession, cache: ReturnType<typeof createNavCache>): PlanLegsOptions {
  const regions = bakedRegions(session);
  return regions ? { cache, regions } : { cache };
}

/** The navigation view: the world AABBs and doors with the omitted sources filtered. */
export function navView(session: BotSession, omit: ReadonlySet<string>) {
  const bodies = session.world.doors();
  const byId = new Map(bodies.map((door) => [door.id, door]));
  return {
    aabbs: session.world.aabbs.filter((box) => !box.source || !omit.has(box.source)),
    doors: doorList(session).map((door) => {
      const live = byId.get(door.id);
      return live ? { ...door, open: live.open, locked: live.locked } : door;
    }),
    pawnRadius: session.world.pawnRadius,
    pawnHeight: session.world.pawnHeight,
  };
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
 * Build the walk grid for one planned polyline.
 * @post `radius = pawnRadius + clearance`; a zero clearance reproduces the
 *       pre-281 grid exactly and the trace names the margin.
 * @internal Exported for test/bot-grid-cell.test.ts.
 * @why 281: the pursuit/point walks pay the 6 cm margin; the door/pickup
 *      approaches stay at 0 so the narrow leaf strip is not narrowed.
 * @invariant The grid radius carries the walk clearance and the trace names it
 *            (test: walk_clearance_widens_the_grid_radius).
 */
export function gridFor(
  session: BotSession,
  graph: SceneGraph,
  points: readonly Triple[],
  omit: ReadonlySet<string>,
  baseY: number,
  trace?: (line: string) => void,
  cell: number = APPROACH_GRID_CELL,
  clearance = 0,
): Grid {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const point of points) {
    if (point[0] < minX) minX = point[0];
    if (point[0] > maxX) maxX = point[0];
    if (point[2] < minZ) minZ = point[2];
    if (point[2] > maxZ) maxZ = point[2];
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    maxX = 1;
    minZ = 0;
    maxZ = 1;
  }
  const pad = 3;
  const area = { minX: minX - pad, maxX: maxX + pad, minZ: minZ - pad, maxZ: maxZ + pad };
  const view = navView(session, omit);
  const shut = new Set<string>();
  for (const door of view.doors) if (!door.open) shut.add(door.id);
  // 204: same cab fix as outsideGridFor — see the comment there.
  const cabs = session.world.cabs?.() ?? [];
  const started = Date.now();
  const grid = buildGrid(area, navBoxes(view, graph, shut, cabs), {
    cell,
    radius: view.pawnRadius + clearance,
    height: view.pawnHeight,
    baseY,
  });
  trace?.(`GRID cell=${cell} w=${grid.w} h=${grid.h} ms=${Date.now() - started} margin=${clearance}`);
  return grid;
}

/** The grid start floor: the pawn's feet (never below the place base). */
/**
 * 391: the live collision boxes for the follower's exact capsule probe. The
 * source filter matches the shell's collision sampler: pickup trigger boxes
 * and generic aabb metadata are not walls.
 */
export function collisionBoxes(session: BotSession): FollowerBox[] {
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
    });
  }
  return out;
}

/**
 * The walk grid's start floor for a pose: the place base or the pawn's feet,
 * whichever is higher.
 * @why 154: a crate-top pickup must start the grid on the feet, not the place's
 *      base (0), or the walk steps off the crate.
 * @post The result is >= the place base and >= the pose's y.
 */
export function placeY(graph: SceneGraph, pose: Pose): number {
  // @why The grid must start on the pawn's feet, not the place's base: a
  //      crate-top pickup solved from the outside base (0) walks off the crate.
  return Math.max(floorBase(graph, pose), pose.y);
}

function floorBase(graph: SceneGraph, pose: Pose): number {
  const place = placeAt(graph, pose.x, pose.y, pose.z);
  return place.kind === "outside" ? 0 : place.y;
}

/**
 * The nearest free grid cell within `metres` of (x, z), for a feet-floor plan.
 * Cells on the given floor win over nearer cells on a step above/below, so a
 * crate-top pickup does not target the top of a higher step it cannot climb.
 * @internal Exported for test/bot-brain-team.test.ts.
 * @invariant A blocked start cell is de-wedged to the nearest free cell
 *            (test: nearestFreeCell_leaves_a_blocked_start_cell).
 */
export function nearestFreeCell(grid: Grid, x: number, z: number, metres: number, floorY?: number): { x: number; z: number } | undefined {
  const reach = Math.ceil(metres / grid.cell);
  const ci = Math.floor((x - grid.minX) / grid.cell);
  const cj = Math.floor((z - grid.minZ) / grid.cell);
  let best: { x: number; z: number; d: number; rank: number } | undefined;
  for (let j = cj - reach; j <= cj + reach; j += 1) {
    for (let i = ci - reach; i <= ci + reach; i += 1) {
      if (i < 0 || j < 0 || i >= grid.w || j >= grid.h) continue;
      if ((grid.blocked[j * grid.w + i] ?? 1) !== 0) continue;
      const px = grid.minX + (i + 0.5) * grid.cell;
      const pz = grid.minZ + (j + 0.5) * grid.cell;
      const d = Math.hypot(px - x, pz - z);
      if (d > metres) continue;
      const rank = floorY === undefined || Math.abs((grid.floor[j * grid.w + i] ?? 0) - floorY) <= RAISED_EPS ? 0 : 1;
      if (!best || rank < best.rank || (rank === best.rank && d < best.d)) best = { x: px, z: pz, d, rank };
    }
  }
  return best ? { x: best.x, z: best.z } : undefined;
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
        grid: gridFor(session, graph, points, new Set(), placeY(graph, pose), log, APPROACH_GRID_CELL, 0),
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
        return { points, grid: gridFor(session, graph, points, new Set(), placeY(graph, pose), log, APPROACH_GRID_CELL, D.movement.walkClearanceM) };
      }
      log(`PLANEND what=place kind=none reason=here at=${pose.x.toFixed(2)},${pose.z.toFixed(2)}`);
      return undefined;
    }
    const view = navView(session, new Set());
    const legs = planLegs(graph, { ...view, pawnRadius: view.pawnRadius + D.movement.walkClearanceM }, route, pose, legOpts(session, cache));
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
    return { points, grid: gridFor(session, graph, points, new Set(), placeY(graph, pose), log, walkCell(route), D.movement.walkClearanceM), passages, ...(thread ? { thread } : {}) };
  };

  const walkToPoint = (
    pose: Pose,
    target: { x: number; y: number; z: number },
    omit: ReadonlySet<string>,
  ): Walk | undefined => {
    const graph = session.world.sceneGraph();
    if (!graph) return undefined;
    // On a raised surface the last stretch is planned on the pawn's own floor:
    // `planPath` builds its destination grid at the place's base, so a crate-top
    // target (the outside base is 0) would be snapped to the ground and the
    // walk would go down the crate (task 154's pickup fall). Snap the target on
    // the feet-floor grid first; planPath then keeps the local path up there.
    let goal = target;
    if (pose.y > floorBase(graph, pose) + RAISED_EPS && target.y >= pose.y - RAISED_EPS) {
      const grid = gridFor(session, graph, [[pose.x, pose.y, pose.z], [target.x, target.y, target.z]], omit, pose.y, log, APPROACH_GRID_CELL, D.movement.walkClearanceM);
      const snapped = nearestFreeCell(grid, target.x, target.z, 1, pose.y);
      if (snapped) goal = { x: snapped.x, y: pose.y, z: snapped.z };
    }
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
        const toDoor = planPath(graph, pose, { x: near[0], y: near[1], z: near[2] }, gate, {
          view: navView(session, omit),
          cache,
          regions: bakedRegions(session),
          clearance: D.movement.walkClearanceM,
        });
        if (toDoor.ok) {
          const doorId = shut.portal.door ?? shut.portal.id;
          log(`DOOROPEN id=${doorId} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} reason=route ms=${clock() - started}`);
          const points = toDoor.points.map(triple);
          logWalkPlan("dooropen", points, doorId);
          return {
            points,
            grid: gridFor(session, graph, points, omit, placeY(graph, pose), log, APPROACH_GRID_CELL, D.movement.walkClearanceM),
            door: { id: doorId, target: goal },
          };
        }
      }
    }
    const plan = planPath(graph, pose, goal, gate, {
      view: navView(session, omit),
      cache,
      regions: bakedRegions(session),
      clearance: D.movement.walkClearanceM,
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
          const toDoor = planPath(graph, pose, { x: near[0], y: near[1], z: near[2] }, gate, {
            view: navView(session, omit),
            cache,
            regions: bakedRegions(session),
            clearance: D.movement.walkClearanceM,
          });
          if (toDoor.ok) {
            const doorId = step.portal.door ?? step.portal.id;
            log(`DOOROPEN id=${doorId} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} reason=no-portal ms=${clock() - started}`);
            const points = toDoor.points.map(triple);
            logWalkPlan("dooropen", points, doorId);
            return {
              points,
              grid: gridFor(session, graph, points, omit, placeY(graph, pose), log, APPROACH_GRID_CELL, D.movement.walkClearanceM),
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
            grid: gridFor(session, graph, points, omit, placeY(graph, pose), log, APPROACH_GRID_CELL, 0),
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
    return { points, grid: gridFor(session, graph, points, omit, placeY(graph, pose), log, APPROACH_GRID_CELL, D.movement.walkClearanceM) };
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
    return createBotFollower(walked.points, walked.grid, {
      radius: session.world.pawnRadius,
      height: session.world.pawnHeight,
      boxes: collisionBoxes(session),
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
