// ARCHITECTURE: The 412 DAG range-finder sensor: a grid-free local fan over the exact static SpatialDAG mesh with sliding/attention static-surface caching and a fresh door/lift/prop/pawn overlay; it never replaces the grid or the planner.
// Wiring: created per bot by the 412 gym/probe (`createDagRangeSensor(world)`); the scan feeds `nav/gap.ts` and the gym telemetry.
// Order: the static DAG hash keys the shared cache; the dynamic overlay is fresh each scan; the view is the fan re-projected from the cache plus the new rays.
// Invariants: the static DAG holds no dynamic objects (a shut door is a dynamic overlay hit); the sensor never plans or moves.
// 412: DAG range-finder sensor (the grid-free local sensor prototype).
//
// Three sensor modes on the exact static DAG mesh (world.spatialDag()):
//   full      - every fan ray every tick (the comparison A baseline);
//   sliding   - a world-space static surface cache + sliding coverage window:
//               fovea every tick, periphery every 2 ticks, far strip on motion;
//   attention - sliding + the attention schedule: low-rate side/rear glances,
//               a saccade burst on a heading/subgoal/door/cab/contact change.
// The static DAG is queried with raycastFirst; dynamic doors (shut leaves),
// lifts (cab doors/state), props (the live mesh boxes) and pawn capsules are a
// fresh overlay and are never cached. The static cache stores world-space
// surface points (world position + node), never ray results; the view is the
// current fan re-projected from the cache plus the fresh rays.
//
// The sensor never replaces the grid or the planner; it is the local sensor for
// the 412 spike and the gym metrics.
import { Vector3 } from "three";
import { closestPointToPoint, nodeAt, raycastFirst, shapecast, type SpatialDAG } from "../../../../src/shared/spatial-dag.js";
import { doorLeafBox } from "../../../../src/shared/doors.js";
import { STEP_HEIGHT } from "../../../../src/shared/movements.js";
import type { BotWorld } from "../world.js";
import type { Pose } from "../../../../src/shared/nav/follow.js";

/** The 412 sensor mode: full-fan, the sliding cache, or attention scheduling. */
export type DagSensorMode = "full" | "sliding" | "attention";
/** The static cache scope: per-bot, or shared per static DAG hash. */
export type DagCacheScope = "per-bot" | "shared";
/** What a fan hit is: the static DAG, a dynamic overlay, or a free bin. */
export type DagHitKind = "static" | "door" | "lift" | "prop" | "pawn" | "free";
/** One fan hit: the absolute angle, the distance, and the kind. */
export type DagHit = { angle: number; distance: number; kind: DagHitKind };
/** One free interval: the angle span, centre, width, nearest/boundary distance. */
export type DagGap = {
  from: number;
  to: number;
  centre: number;
  widthM: number;
  minDistM: number;
  boundaryM: number;
};
/** A low-rate side/rear glance hit, stamped with the tick it was taken. */
export type DagGlance = DagHit & { tick: number };

/** The static-cache counters for one scan (scope, hits/misses, invalidations). */
export type DagCacheStats = {
  scope: DagCacheScope;
  size: number;
  hits: number;
  misses: number;
  hitRate: number;
  invalidated: number;
  falseFreeBins: number;
  cells: number;
};

/** The DAG query counts for one scan (raycast, shapecast, closest). */
export type DagCalls = {
  raycast: number;
  shapecast: number;
  closest: number;
};

/** One scan result: the hits, gaps, goal clearance, coverage and the telemetry/cache stats. */
export type DagScan = {
  mode: DagSensorMode;
  fanRays: number;
  rays: number;
  rayBudget: number;
  hits: DagHit[];
  free: DagGap[];
  goalBearing: number;
  goalRelative: number;
  /** The nearest obstacle distance on the goal bearing, when it is inside the fan. */
  goalClearM: number | undefined;
  nearestM: number;
  nodeId: string | undefined;
  nodeKind: string | undefined;
  costMs: number;
  staticHits: number;
  dynamicHits: number;
  doorHits: number;
  liftHits: number;
  propHits: number;
  pawnHits: number;
  nearestSurfaceM: number | undefined;
  /** The sliding-window preview horizon L and its schedule evidence. */
  horizonM: number;
  nearRefresh: number;
  farExtension: number;
  farStrip: boolean;
  saccade: boolean;
  saccadeRays: number;
  saccadeReason: string;
  glance: "none" | "side" | "rear";
  glances: DagGlance[];
  cache: DagCacheStats;
  calls: DagCalls;
  coverage: number;
  gapThresholdM: number;
  liftState: string;
};

/** The per-scan inputs: the observed speed, the planned heading and a caller contact flag. */
export type DagSensorScanOptions = {
  /** The bot's observed planar speed (m/s) for the preview horizon. */
  speedMps?: number;
  /** The heading the local planner intends to move toward (saccade target). */
  plannedHeading?: number;
  /** A contact/event the caller observed (the sensor also detects peers/doors). */
  contact?: boolean;
};

/** The sensor construction options: mode, cache scope, fan geometry, timing and the validation hook. */
export type DagSensorOptions = {
  mode?: DagSensorMode;
  cacheScope?: DagCacheScope;
  rays?: number;
  fovDeg?: number;
  rangeM?: number;
  chestM?: number;
  lowM?: number;
  clearanceM?: number;
  /** Forward clearance the gap view treats as blocked (the look-ahead). */
  lookaheadM?: number;
  nearBandM?: number;
  nearRefreshTicks?: number;
  farAgeTicks?: number;
  previewS?: number;
  minHorizonM?: number;
  maxHorizonM?: number;
  rayBudget?: number;
  saccadeRays?: number;
  saccadeTicks?: number;
  glanceEveryTicks?: number;
  multiHeight?: boolean;
  tickMs?: number;
  /** The validation/ground-truth hook the gym fills; the sensor counts it itself. */
  validateEveryTicks?: number;
};

/** A planar goal point (x, z) the sensor is asked about. */
export type GoalPoint = { x: number; z: number };

type Surface = { x: number; y: number; z: number; nodeId: string; tick: number };

type Cache = { surfaces: Map<string, Surface>; tick: number };

/** Shared caches are per static DAG hash; the gym measures this variant. */
const SHARED_CACHES = new Map<string, Cache>();

/** A collision box in the two-dimensional fan view (a host AABB or a door leaf). */
type Box = { minX: number; maxX: number; minZ: number; maxZ: number; minY?: number; maxY?: number };

type DynBox = { box: Box; kind: "door" | "lift" | "prop"; id: string };

/** The fan default: 24 rays over 200 deg, the full-fan baseline inside the research's 16-32. */
const FULL_RAYS = 24;

function wrapRad(a: number): number {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** A 2D ray against an AABB footprint, with the pawn's vertical (step) filter. */
function rayAabb(ox: number, oz: number, dx: number, dz: number, box: Box, pawnY: number, pawnHeight: number, maxDist: number): number | undefined {
  // A box entirely below the step or above the head cannot block this capsule.
  const minY = box.minY ?? 0;
  const maxY = box.maxY ?? 10;
  if (maxY <= pawnY + STEP_HEIGHT + 1e-4) return undefined;
  if (minY >= pawnY + pawnHeight) return undefined;
  let tmin = 0;
  let tmax = maxDist;
  if (Math.abs(dx) < 1e-9) {
    if (ox < box.minX || ox > box.maxX) return undefined;
  } else {
    let t1 = (box.minX - ox) / dx;
    let t2 = (box.maxX - ox) / dx;
    if (t1 > t2) [t1, t2] = [t2, t1];
    tmin = Math.max(tmin, t1);
    tmax = Math.min(tmax, t2);
    if (tmin > tmax) return undefined;
  }
  if (Math.abs(dz) < 1e-9) {
    if (oz < box.minZ || oz > box.maxZ) return undefined;
  } else {
    let t1 = (box.minZ - oz) / dz;
    let t2 = (box.maxZ - oz) / dz;
    if (t1 > t2) [t1, t2] = [t2, t1];
    tmin = Math.max(tmin, t1);
    tmax = Math.min(tmax, t2);
    if (tmin > tmax) return undefined;
  }
  return tmin > 0 ? tmin : undefined;
}

function rayCapsule(ox: number, oz: number, dx: number, dz: number, px: number, pz: number, radius: number, maxDist: number): number | undefined {
  const cx = ox - px;
  const cz = oz - pz;
  const a = dx * dx + dz * dz;
  const b = 2 * (cx * dx + cz * dz);
  const c = cx * cx + cz * cz - radius * radius;
  const disc = b * b - 4 * a * c;
  if (disc < 0) return undefined;
  const root = Math.sqrt(disc);
  const t1 = (-b - root) / (2 * a);
  const t2 = (-b + root) / (2 * a);
  if (t1 > 0 && t1 <= maxDist) return t1;
  if (t2 > 0 && t2 <= maxDist) return t2;
  return undefined;
}

/** The 2D distance from a point to an AABB footprint (the prefilter). */
function boxDistance(px: number, pz: number, box: Box): number {
  const dx = Math.max(box.minX - px, 0, px - box.maxX);
  const dz = Math.max(box.minZ - pz, 0, pz - box.maxZ);
  return Math.hypot(dx, dz);
}

/**
 * Create the 412 DAG range-finder sensor for one bot world.
 * @post The returned scan reads the current world DAG/overlay; the cache scope is fixed at creation.
 */
export function createDagRangeSensor(world: BotWorld, opts: DagSensorOptions = {}) {
  const mode: DagSensorMode = opts.mode ?? "full";
  const cacheScope: DagCacheScope = opts.cacheScope ?? "per-bot";
  // The full-fan baseline and the gym's fresh validation fan do not use the
  // static cache: their view is the fresh rays. Sliding/attention use it.
  const useCache = mode !== "full";
  const fanRays = Math.max(8, Math.floor(opts.rays ?? FULL_RAYS));
  const fovDeg = opts.fovDeg ?? 200;
  const rangeM = opts.rangeM ?? 8;
  const chestM = opts.chestM ?? 0.6;
  const lowM = opts.lowM ?? 0.25;
  const clearanceM = opts.clearanceM ?? 0.06;
  const safeM = world.pawnRadius + clearanceM;
  const lookaheadM = opts.lookaheadM ?? 0.8;
  const gapThresholdM = safeM + lookaheadM;
  const nearBandM = opts.nearBandM ?? 3;
  const nearRefreshTicks = opts.nearRefreshTicks ?? 2;
  const farAgeTicks = opts.farAgeTicks ?? 10;
  const previewS = opts.previewS ?? 1.8;
  const minHorizonM = opts.minHorizonM ?? 6;
  const maxHorizonM = opts.maxHorizonM ?? 12;
  const rayBudget = Math.max(1, Math.floor(opts.rayBudget ?? 12));
  const saccadeRays = Math.max(1, Math.floor(opts.saccadeRays ?? 12));
  const saccadeTicks = Math.max(1, Math.floor(opts.saccadeTicks ?? 2));
  const glanceEveryTicks = Math.max(1, Math.floor(opts.glanceEveryTicks ?? 10));
  const multiHeightOpt = opts.multiHeight ?? false;
  const tickMs = opts.tickMs ?? 50;
  const half = ((fovDeg * Math.PI) / 180) / 2;
  const step = (half * 2) / (fanRays - 1);

  const cache: Cache =
    cacheScope === "shared"
      ? (() => {
          const key = world.spatialDagHash() ?? "dag";
          let found = SHARED_CACHES.get(key);
          if (!found) {
            found = { surfaces: new Map(), tick: 0 };
            SHARED_CACHES.set(key, found);
          }
          return found;
        })()
      : { surfaces: new Map(), tick: 0 };

  let tick = 0;
  let lastPos: { x: number; z: number } | undefined;
  let lastYaw: number | undefined;
  let lastGoal: GoalPoint | undefined;
  let lastCast: number[] = new Array(fanRays).fill(-1_000_000);
  let lastFarPos: { x: number; z: number } | undefined;
  let saccadeLeft = 0;
  let saccadeReason = "none";
  let saccadeBins: number[] = [];
  let glanceIndex = 0;
  const lastDoorOpen = new Map<string, boolean>();
  let lastLiftSignature = "";
  let lastNearestPeer = Infinity;

  function getCacheStats(): DagCacheStats {
    return {
      scope: cacheScope,
      size: cache.surfaces.size,
      hits: 0,
      misses: 0,
      hitRate: 0,
      invalidated: 0,
      falseFreeBins: 0,
      cells: cache.surfaces.size,
    };
  }

  /** World-space surface storage: dedup by a 0.25 m x 0.5 m cell. */
  function storeSurface(surface: Surface): void {
    const key = `${Math.round(surface.x / 0.25)}:${Math.round(surface.y / 0.5)}:${Math.round(surface.z / 0.25)}`;
    cache.surfaces.set(key, surface);
  }

  /** Door state changes invalidate the cached surfaces in the door's neighbourhood. */
  function invalidateDoors(changes: Array<{ x: number; z: number }>): number {
    let removed = 0;
    for (const change of changes) {
      for (const [key, surface] of [...cache.surfaces]) {
        if (Math.hypot(surface.x - change.x, surface.z - change.z) <= 2.5) {
          cache.surfaces.delete(key);
          removed += 1;
        }
      }
    }
    return removed;
  }

  return {
    mode,
    cacheScope,
    scan(pose: Pose, goal: GoalPoint, scanOpts: DagSensorScanOptions = {}): DagScan {
      const started = performance.now();
      tick += 1;
      cache.tick += 1;
      const tickNow = cache.tick;
      const dag: SpatialDAG | undefined = world.spatialDag();
      const chestY = pose.y + chestM;
      const lowY = pose.y + lowM;
      const goalBearing = Math.atan2(goal.x - pose.x, goal.z - pose.z);

      // --- speed / preview horizon ---
      let speedMps = scanOpts.speedMps;
      if (speedMps === undefined) {
        speedMps = lastPos ? Math.hypot(pose.x - lastPos.x, pose.z - lastPos.z) / (tickMs / 1000) : 0;
      }
      if (!Number.isFinite(speedMps) || speedMps < 0) speedMps = 0;
      const horizonM = clamp(speedMps * previewS, minHorizonM, maxHorizonM);

      // --- place/node context and multi-height ---
      const node = dag ? nodeAt(dag, { x: pose.x, y: pose.y + 0.1, z: pose.z }) : undefined;
      const heights = multiHeightOpt || node?.kind === "stairs" ? [lowY, chestY] : [chestY];
      const heightCount = heights.length;

      // --- door / lift state and invalidation ---
      const doorChanges: Array<{ x: number; z: number }> = [];
      for (const state of world.doors()) {
        const before = lastDoorOpen.get(state.id);
        if (before !== undefined && before !== state.open) {
          const body = world.doorBody(state.id);
          if (body) doorChanges.push({ x: body.position[0], z: body.position[2] });
        }
        lastDoorOpen.set(state.id, state.open);
      }
      const invalidated = doorChanges.length > 0 ? invalidateDoors(doorChanges) : 0;
      const liftSignature = world
        .cabs()
        .map((cab) => {
          // 449: the 412 files predate the shared CabState's stop/doorsOpen.
          const liveCab = cab as { stop?: boolean; doorsOpen?: boolean };
          return `${cab.id}@${cab.y.toFixed(1)}:${liveCab.stop}:${liveCab.doorsOpen ? 1 : 0}`;
        })
        .join("|");
      const liftChanged = liftSignature !== lastLiftSignature;
      lastLiftSignature = liftSignature;

      // --- dynamic candidates (fresh, never cached) ---
      const dynBoxes: DynBox[] = [];
      for (const state of world.doors()) {
        if (state.open) continue;
        const body = world.doorBody(state.id);
        if (!body) continue;
        const box = doorLeafBox(body);
        if (boxDistance(pose.x, pose.z, box) > horizonM + 1.5) continue;
        dynBoxes.push({ box, kind: state.id.includes("elevator") ? "lift" : "door", id: state.id });
      }
      for (const box of world.aabbs) {
        if (!box.mesh) continue; // mesh props are the dynamic props; buildings are in the DAG
        if (boxDistance(pose.x, pose.z, box) > horizonM + 1.5) continue;
        dynBoxes.push({ box, kind: "prop", id: box.source ?? "prop" });
      }
      const pawns = world.others().filter((p) => Math.hypot(p.x - pose.x, p.z - pose.z) <= horizonM + 2);

      // --- fan angles and the re-projected static surface cache ---
      const angles: number[] = new Array(fanRays);
      for (let i = 0; i < fanRays; i += 1) angles[i] = pose.yaw - half + i * step;
      const cached = new Array<number>(fanRays).fill(rangeM);
      for (const surface of useCache ? cache.surfaces.values() : []) {
        const dx = surface.x - pose.x;
        const dz = surface.z - pose.z;
        const distance = Math.hypot(dx, dz);
        if (distance > rangeM + 0.25 || distance < 1e-6) continue;
        const bearing = Math.atan2(dx, dz);
        if (Math.abs(wrapRad(bearing - pose.yaw)) > half + step) continue;
        const index = Math.round((bearing - (pose.yaw - half)) / step);
        if (index < 0 || index >= fanRays) continue;
        if (distance < cached[index]!) cached[index] = distance;
      }

      // --- attention events and the cast schedule ---
      const headingChange = lastYaw === undefined ? 0 : Math.abs(wrapRad(pose.yaw - lastYaw));
      const goalChanged = lastGoal === undefined || Math.hypot(goal.x - lastGoal.x, goal.z - lastGoal.z) > 0.5;
      const now = tick;
      const nearPeer = pawns.reduce((m, p) => Math.min(m, Math.hypot(p.x - pose.x, p.z - pose.z)), Infinity);
      const contact = scanOpts.contact === true || (now > 1 && nearPeer < world.pawnRadius * 2 + 0.25 && nearPeer < lastNearestPeer - 0.1);
      const turned = headingChange > (20 * Math.PI) / 180;
      const movedFar = lastFarPos === undefined || Math.hypot(pose.x - lastFarPos.x, pose.z - lastFarPos.z) > horizonM / 2;
      const triggers: string[] = [];
      if (turned) triggers.push("turn");
      if (goalChanged) triggers.push("goal");
      if (doorChanges.length > 0) triggers.push("door");
      if (liftChanged) triggers.push("lift");
      if (contact) triggers.push("contact");
      if (triggers.length > 0 && mode === "attention") {
        saccadeLeft = saccadeTicks;
        saccadeReason = triggers.join("+");
        const targetHeading = scanOpts.plannedHeading ?? goalBearing;
        saccadeBins = [];
        for (let i = 0; i < fanRays; i += 1) {
          if (Math.abs(wrapRad(angles[i]! - targetHeading)) <= Math.PI / 6) saccadeBins.push(i);
        }
        if (saccadeBins.length === 0) {
          // The planned heading is outside the fan: take the nearest fan edge.
          saccadeBins = targetHeading > pose.yaw ? [fanRays - 1, fanRays - 2, fanRays - 3] : [0, 1, 2];
        }
      }
      const saccadeActive = mode === "attention" && saccadeLeft > 0;
      const priority = new Map<number, number>();
      const fovea = new Set<number>();
      for (let i = 0; i < fanRays; i += 1) {
        const rel = Math.abs(wrapRad(angles[i]! - pose.yaw));
        if (rel <= Math.PI / 6) fovea.add(i);
      }
      if (mode === "full") {
        for (let i = 0; i < fanRays; i += 1) priority.set(i, 0);
      } else {
        // Near band (cached near obstacles whose bin is stale) > current heading > planned
        // direction > far > side/rear. `lastCast` is the tick of the last fresh cast.
        for (let i = 0; i < fanRays; i += 1) {
          if (fovea.has(i)) priority.set(i, 1);
          if (cached[i]! < nearBandM && now - lastCast[i]! >= nearRefreshTicks) priority.set(i, Math.min(priority.get(i) ?? 99, 0));
          if (saccadeActive && saccadeBins.includes(i)) priority.set(i, Math.min(priority.get(i) ?? 99, 2));
        }
        for (let i = 0; i < fanRays; i += 1) {
          if (priority.has(i)) continue;
          if (now - lastCast[i]! >= farAgeTicks) priority.set(i, 3);
        }
        if (movedFar || turned) {
          // The forward periphery/far strip is re-scanned, not the whole fan.
          for (let i = 0; i < fanRays; i += 1) {
            const rel = Math.abs(wrapRad(angles[i]! - pose.yaw));
            if (rel > Math.PI / 6 && rel <= Math.PI / 2 && !priority.has(i)) priority.set(i, 3);
          }
        }
      }
      let glanceAngle: number | undefined;
      let glanceKind: "none" | "side" | "rear" = "none";
      if (mode === "attention" && now % glanceEveryTicks === 0) {
        const glanceSequence = [0, Math.PI / 2, -Math.PI / 2, Math.PI];
        const rel = glanceSequence[glanceIndex % glanceSequence.length]!;
        glanceIndex += 1;
        glanceAngle = pose.yaw + rel;
        glanceKind = Math.abs(rel) >= Math.PI * 0.75 ? "rear" : "side";
      }

      // Select the bearings to cast within the ray budget (a two-height cast costs 2 rays).
      const cast: boolean[] = new Array(fanRays).fill(false);
      const order = [...priority.entries()].sort((a, b) => a[1] - b[1] || (now - lastCast[a[0]]!) - (now - lastCast[b[0]]!) || a[0] - b[0]);
      let raysPlanned = 0;
      const glancePlanned = glanceAngle !== undefined ? heightCount : 0;
      // The full-fan baseline is the comparison A and is deliberately unbudgeted; the
      // sliding/attention modes are the ≤12 rays/tick/bot gate at the fan resolution.
      const budgetForBins = mode === "full" ? fanRays * heightCount : Math.max(0, rayBudget - glancePlanned);
      const selected: number[] = [];
      const ageBefore = new Map<number, number>();
      for (const [index] of order) ageBefore.set(index, now - lastCast[index]!);
      for (const [index] of order) {
        if (raysPlanned + heightCount > budgetForBins) break;
        cast[index] = true;
        selected.push(index);
        raysPlanned += heightCount;
      }

      // --- fresh static casts ---
      const fresh = new Array<number>(fanRays).fill(Infinity);
      const freshKind: DagHitKind[] = new Array(fanRays).fill("free");
      const calls: DagCalls = { raycast: 0, shapecast: 0, closest: 0 };
      let staticHits = 0;
      for (const index of selected) {
        const angle = angles[index]!;
        const dx = Math.sin(angle);
        const dz = Math.cos(angle);
        let best = Infinity;
        for (const height of heights) {
          calls.raycast += 1;
          const hit = dag ? raycastFirst(dag, { x: pose.x, y: height, z: pose.z }, { x: dx, y: 0, z: dz }, rangeM) : undefined;
          if (hit && hit.distance < best) {
            best = hit.distance;
            freshKind[index] = "static";
            storeSurface({ x: hit.point.x, y: hit.point.y, z: hit.point.z, nodeId: hit.nodeId, tick: tickNow });
          }
        }
        if (best < Infinity) {
          fresh[index] = best;
          staticHits += 1;
        }
        lastCast[index] = now;
      }
      // Side/rear glance: outside the fan, low rate, surfaces cached for a later turn.
      const glances: DagGlance[] = [];
      if (glanceAngle !== undefined) {
        const dx = Math.sin(glanceAngle);
        const dz = Math.cos(glanceAngle);
        let best = Infinity;
        for (const height of heights) {
          calls.raycast += 1;
          const hit = dag ? raycastFirst(dag, { x: pose.x, y: height, z: pose.z }, { x: dx, y: 0, z: dz }, rangeM) : undefined;
          if (hit && hit.distance < best) {
            best = hit.distance;
            storeSurface({ x: hit.point.x, y: hit.point.y, z: hit.point.z, nodeId: hit.nodeId, tick: tickNow });
          }
        }
        // The glance also sees the dynamic overlay.
        for (const candidate of dynBoxes) {
          const t = rayAabb(pose.x, pose.z, dx, dz, candidate.box, pose.y, world.pawnHeight, best);
          if (t !== undefined && t < best) best = t;
        }
        for (const pawn of pawns) {
          const t = rayCapsule(pose.x, pose.z, dx, dz, pawn.x, pawn.z, world.pawnRadius, best);
          if (t !== undefined && t < best) best = t;
        }
        glances.push({ angle: glanceAngle, distance: best < Infinity ? best : rangeM, kind: best < Infinity ? "static" : "free", tick: now });
      }

      // --- dynamic overlay for every fan bin (fresh, never cached) ---
      const hits: DagHit[] = [];
      let dynamicHits = 0;
      let doorHits = 0;
      let liftHits = 0;
      let propHits = 0;
      let pawnHits = 0;
      for (let i = 0; i < fanRays; i += 1) {
        let distance = Math.min(cached[i]!, fresh[i]!);
        let kind: DagHitKind = fresh[i]! <= cached[i]! && fresh[i]! < Infinity ? freshKind[i]! : cached[i]! < rangeM ? "static" : "free";
        for (const candidate of dynBoxes) {
          const t = rayAabb(pose.x, pose.z, Math.sin(angles[i]!), Math.cos(angles[i]!), candidate.box, pose.y, world.pawnHeight, Math.min(distance, rangeM));
          if (t !== undefined && t < distance) {
            distance = t;
            kind = candidate.kind;
          }
        }
        for (const pawn of pawns) {
          const t = rayCapsule(pose.x, pose.z, Math.sin(angles[i]!), Math.cos(angles[i]!), pawn.x, pawn.z, world.pawnRadius, Math.min(distance, rangeM));
          if (t !== undefined && t < distance) {
            distance = t;
            kind = "pawn";
          }
        }
        if (kind === "door" || kind === "lift" || kind === "prop" || kind === "pawn") dynamicHits += 1;
        if (kind === "door") doorHits += 1;
        if (kind === "lift") liftHits += 1;
        if (kind === "prop") propHits += 1;
        if (kind === "pawn") pawnHits += 1;
        hits.push({ angle: angles[i]!, distance: distance < Infinity ? distance : rangeM, kind });
      }

      // --- free intervals (the gap view) ---
      const free: DagGap[] = [];
      let runStart = -1;
      const dists = hits.map((h) => h.distance);
      for (let i = 0; i <= fanRays; i += 1) {
        const clear = i < fanRays && dists[i]! > gapThresholdM;
        if (clear && runStart < 0) runStart = i;
        if (!clear && runStart >= 0) {
          const lastIndex = i - 1;
          const leftBoundary = runStart > 0 ? dists[runStart - 1]! : rangeM;
          const rightBoundary = lastIndex < fanRays - 1 ? dists[lastIndex + 1]! : rangeM;
          const boundary = Math.min(leftBoundary, rightBoundary, rangeM);
          const from = runStart > 0 ? angles[runStart]! - step / 2 : angles[0]!;
          const to = lastIndex < fanRays - 1 ? angles[lastIndex]! + step / 2 : angles[fanRays - 1]!;
          const angleWidth = to - from;
          const minDist = Math.min(...dists.slice(runStart, i));
          free.push({
            from,
            to,
            centre: (from + to) / 2,
            widthM: 2 * Math.sin(Math.min(Math.PI, angleWidth) / 2) * boundary,
            minDistM: minDist,
            boundaryM: boundary,
          });
          runStart = -1;
        }
      }

      // --- nearest static surface and the capsule-clearance shapecast ---
      let nearestSurfaceM: number | undefined;
      if (dag) {
        calls.closest += 1;
        nearestSurfaceM = closestPointToPoint(dag, new Vector3(pose.x, chestY, pose.z))?.distance;
        calls.shapecast += 1;
        shapecast(dag, new Vector3(pose.x, chestY, pose.z), safeM);
      }

      // --- cache/service stats ---
      let cachedBins = 0;
      for (let i = 0; i < fanRays; i += 1) {
        if (!cast[i] && cached[i]! < rangeM) cachedBins += 1;
      }
      const misses = calls.raycast;
      const hitsStat = cachedBins;
      const stats: DagCacheStats = {
        scope: cacheScope,
        size: cache.surfaces.size,
        hits: hitsStat,
        misses,
        hitRate: hitsStat + misses > 0 ? hitsStat / (hitsStat + misses) : 0,
        invalidated,
        falseFreeBins: 0,
        cells: cache.surfaces.size,
      };
      const coverage = hits.reduce((n, _h, i) => n + (cast[i] || cached[i]! < rangeM ? 1 : 0), 0) / fanRays;

      const nearest = hits.reduce((m, h) => Math.min(m, h.distance), rangeM);
      const goalRel = wrapRad(goalBearing - pose.yaw);
      let goalClearM: number | undefined;
      if (Math.abs(goalRel) <= half) {
        const position = (goalRel + half) / step;
        const lower = Math.max(0, Math.min(fanRays - 1, Math.floor(position)));
        const upper = Math.max(0, Math.min(fanRays - 1, Math.ceil(position)));
        goalClearM = Math.min(hits[lower]!.distance, hits[upper]!.distance);
      }
      const nearRefresh = selected.filter((i) => cached[i]! < nearBandM).length;
      const farExtension = selected.filter((i) => (ageBefore.get(i) ?? 0) >= farAgeTicks).length;
      const farStrip = movedFar || turned;
      const saccadeRaysCast = saccadeActive ? selected.filter((i) => saccadeBins.includes(i)).length * heightCount : 0;
      if (saccadeActive) saccadeLeft -= 1;
      if (saccadeLeft <= 0) saccadeReason = "none";
      const rays = calls.raycast;

      // --- bound the cache (a live session can see many surfaces); keep the recent
      // and in-range ones. The shared variant bounds the one shared map. ---
      if (cache.surfaces.size > 4000) {
        for (const [key, surface] of [...cache.surfaces]) {
          if (Math.hypot(surface.x - pose.x, surface.z - pose.z) > rangeM * 4 && tickNow - surface.tick > 200) {
            cache.surfaces.delete(key);
          }
        }
      }

      // --- state for the next scan ---
      lastPos = { x: pose.x, z: pose.z };
      lastYaw = pose.yaw;
      lastGoal = { x: goal.x, z: goal.z };
      if (mode !== "full" && (movedFar || turned)) lastFarPos = { x: pose.x, z: pose.z };
      lastNearestPeer = nearPeer;

      return {
        mode,
        fanRays,
        rays,
        rayBudget,
        hits,
        free,
        goalBearing,
        goalRelative: goalRel,
        goalClearM,
        nearestM: nearest,
        nodeId: node?.id,
        nodeKind: node?.kind,
        costMs: performance.now() - started,
        staticHits,
        dynamicHits,
        doorHits,
        liftHits,
        propHits,
        pawnHits,
        nearestSurfaceM,
        horizonM,
        nearRefresh,
        farExtension,
        farStrip,
        saccade: saccadeActive,
        saccadeRays: saccadeRaysCast,
        saccadeReason: saccadeActive ? saccadeReason : "none",
        glance: glanceKind,
        glances,
        cache: stats,
        calls,
        coverage,
        gapThresholdM,
        liftState: liftSignature,
      };
    },
    reset(): void {
      lastPos = undefined;
      lastYaw = undefined;
      lastGoal = undefined;
      lastCast = new Array(fanRays).fill(-1_000_000);
      lastFarPos = undefined;
      saccadeLeft = 0;
      saccadeReason = "none";
      saccadeBins = [];
      glanceIndex = 0;
      lastDoorOpen.clear();
      lastLiftSignature = "";
      lastNearestPeer = Infinity;
    },
  };
}
