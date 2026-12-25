/**
 * Arena world model for a connected bot. No Node builtins and no WebSocket.
 * Snapshots supply pawn poses. Arena frames supply doors, keys, and the scene graph.
 */
// ARCHITECTURE: The bot's arena model: pawns, doors, elevators, grenade poses, pickups, claims, messages, scene graph, regions, the last players frame's teams and the T0 laser ring (the incoming fact).
// Wiring: connection.ts builds it from welcome/frames (including `t: "grenade"`, `t: "laser"` and the players frame's `teams`); the brain reads it.
// Order: A `players` frame replaces the id set and the team map together; `applyWelcome` seeds only the id set; the laser ring keeps the newest 32 poses.
// Invariants: `teamOf` is undefined for an id off the last players frame (and for a pawn with no team); `incoming()` excludes the self and teammates and reads only bolts near the self within the 1.5 s window; the self pawn's host collision radius is its snapshot view.radius (test: host_bot_collision_radius_contract_at_the_a_hall_corner); the static view.pawnRadius is only the pre-self fallback.
import type { ArenaView } from "../../../src/shared/arena-view.js";
import type { ClaimRow, MsgRow } from "../../../src/shared/bot-protocol.js";
import type { GrenadePose } from "../../../src/shared/grenade.js";
import { yawFromQuat } from "../../../src/shared/look.js";
import { LASER_MS } from "../../../src/shared/hitscan.js";
import { pickupBoxSource, type PickupKind, type PickupPlacement } from "../../../src/shared/pickups.js";
import { parseBakedRegions, type BakedRegionsFile } from "../../../src/shared/nav/regions.js";
import { placeAt, parseSceneGraph, type CabState, type SceneGraph } from "../../../src/shared/scene-graph.js";
import { loadSpatialDAG, type SpatialDAG } from "../../../src/shared/spatial-dag.js";

/**
 * One replicated pawn: feet, yaw, id, and the kernel entity kind, plus the host
 * pawn view's effective collision radius when the snapshot carries it.
 */
export type PawnPose = {
  id: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  kind: string;
  radius?: number;
};

/**
 * Open/locked bits for one door id.
 */
export type DoorState = { id: string; open: boolean; locked: boolean };

/**
 * Last-arrived stop, floor y, and door state for one cab.
 */
export type ElevatorCab = { id: string; y: number; doorsOpen: boolean; stop: number };

/**
 * One static arena collision box from arena.json.
 */
export type WorldAabb = ArenaView["aabbs"][number];

/** One host laser segment (the T0 incoming fact): shooter, ray, and the host's expiry time. */
export type LaserPose = {
  shooter: number;
  from: { x: number; y: number; z: number };
  to: { x: number; y: number; z: number };
  until: number;
};

/** The nearest incoming bolt the T0 observation reads. */
export type Incoming = { shooter: number; ageMs: number; from: { x: number; y: number; z: number }; to: { x: number; y: number; z: number } };

/**
 * Leaf geometry from `arena.json`. Open and locked live on `door()`.
 */
export type DoorBody = {
  id: string;
  model: string;
  position: [number, number, number];
  yaw: number;
  hinge: "left" | "right";
  size: [number, number, number];
  key?: string;
};

/**
 * The subset of arena.json the bot world needs to initialize.
 */
export type WorldView = {
  aabbs?: readonly WorldAabb[];
  doors?: ArenaView["doors"];
  pickups?: readonly WorldPickup[];
  playerSpawns?: readonly { id: string; x: number; z: number; yaw: number }[];
  /** The static arena radius; the self pawn's snapshot view.radius is the host collision radius. */
  pawnRadius?: number;
  pawnHeight?: number;
  spatialDag?: unknown;
  spatialDagHash?: string;
};

type WorldPickup = {
  id: string;
  kind?: PickupKind;
  model?: string;
  weapon?: string;
  amount?: number;
  minX?: number;
  maxX?: number;
  minY?: number;
  maxY?: number;
  minZ?: number;
  maxZ?: number;
};

/**
 * Per-client welcome state: pickups, doors, keys, role, scope, elevators, claims, messages.
 */
export type WelcomeState = {
  pickups: readonly string[];
  doors: readonly DoorState[];
  elevators?: readonly ElevatorCab[];
  claims?: readonly ClaimRow[];
  messages?: boolean;
  players?: readonly number[];
  weapon?: string;
  ammo: number;
  keys: readonly string[];
  role?: string;
  scope?: readonly string[];
};

/**
 * The spawn/update/despawn rows of one replicated snapshot.
 */
export type PoseSnapshot = {
  spawns?: readonly { entity: unknown; view?: unknown }[];
  updates?: readonly { entity: unknown; view?: unknown }[];
  despawns?: readonly { entity: unknown }[];
};

/** Stop poses kept for impact telemetry; older ones are dropped. */
const LANDED_CAP = 16;
/** Last host signal rows kept; older ones are dropped. */
const MSG_RING = 64;

/**
 * The bot's mutable arena model and the accessors the brain reads each tick.
 */
export type BotWorld = {
  /**
   * The live nav AABBs: the static welcome boxes minus every taken pickup's
   * collision box. The host removes the box when the pickup is taken; a pawn
   * left inside the stale box's radius-inflated cell then fails every plan with
   * `start-blocked` (the weapon-shelf trap). Computed from the live id list on
   * every read, so a pickup that reappears in a later welcome gets its box back.
   * @post Only boxes whose `source` is a taken pickup's id or `pickupBoxSource`
   *       leave; a box with no `source` always stays.
   */
  readonly aabbs: readonly WorldAabb[];
  readonly playerSpawns: readonly { id: string; x: number; z: number; yaw: number }[];
  /** The self pawn's host collision radius (its snapshot view.radius), else the static view.pawnRadius. */
  readonly pawnRadius: number;
  readonly pawnHeight: number;
  self(): PawnPose | undefined;
  others(): PawnPose[];
  door(id: string): DoorState | undefined;
  doors(): DoorState[];
  /** Current cabs, including door state and last arrival stop. */
  cabs(): readonly CabState[];
  /** Latest pose per grenade id (in flight and the stop point), sorted by id. */
  grenades(): readonly GrenadePose[];
  /** The stop poses seen so far, newest last, up to 16, as a copy. */
  landed(): readonly GrenadePose[];
  /** Latest pose for one id, or undefined when it was never broadcast. */
  grenade(id: number): GrenadePose | undefined;
  /**
   * Store one broadcast grenade pose.
   * @post A pose replaces the same id's previous pose; a `stop` pose is also
   *       appended to `landed` (bounded at 16, oldest dropped); an unknown id creates it.
   */
  applyGrenade(pose: GrenadePose): void;
  /** Host claim table, by key. */
  claims(): ReadonlyMap<string, ClaimRow>;
  applyClaims(rows: readonly ClaimRow[]): void;
  /** True after a welcome/claims frame carried the field. */
  claimsSupported(): boolean;
  /** Host signals, oldest first, bounded at 64 rows. A copy: mutating it does not touch the ring. */
  messages(): readonly MsgRow[];
  /** Append a host batch; the ring drops its oldest rows past 64. */
  applyMessages(rows: readonly MsgRow[]): void;
  /** True after a welcome or `msg` frame carried the capability. */
  messagesSupported(): boolean;
  /** Placement leaf. Open and locked stay on `door()`. */
  doorBody(id: string): DoorBody | undefined;
  pickups(): readonly string[];
  /** Static pickup boxes from the arena view. Gone ids stay here so a plan can still name them. */
  pickupPlacements(): readonly PickupPlacement[];
  keys(): readonly string[];
  weapon(): string | undefined;
  ammo(): number;
  health(): { entity: number; hp: number; dead: boolean } | undefined;
  /** Health row for any entity the host has reported. */
  healthOf(entity: number): { entity: number; hp: number; dead: boolean } | undefined;
  playerIds(): ReadonlySet<number>;
  /**
   * Roster ids plus the host's optional `teams` rows; both follow the frame.
   * @post The previous id set and team map are cleared before the frame is
   *       written; a frame without `teams` leaves no team rows.
   */
  applyPlayers(ids: readonly number[], teams?: readonly { id: number; team: string }[]): void;
  /**
   * The last roster frame's team for a pawn.
   * @post `undefined` for a pawn with no team and for an id off the last frame.
   * @see PlayersFrame
   */
  teamOf(id: number): string | undefined;
  role(): string | undefined;
  scope(): readonly string[] | undefined;
  sceneGraph(): SceneGraph | undefined;
  sceneGraphHash(): string | undefined;
  regions(): BakedRegionsFile | undefined;
  regionsHash(): string | undefined;
  /** Raw static spatial DAG from arena.json, if the host baked one. */
  spatialDag(): SpatialDAG | undefined;
  spatialDagHash(): string | undefined;
  placeOf(pos: { x: number; y: number; z: number }): { id: string; kind: string } | undefined;
  summary(): string;
  noteOwned(id: number | undefined): void;
  applyWelcome(welcome: WelcomeState): void;
  applyInventory(keys: readonly string[]): void;
  applyPickupGone(id: string): void;
  applyDoor(door: DoorState): void;
  applyElevator(cab: ElevatorCab): void;
  applyHealth(row: { entity: number; hp: number; dead: boolean }): void;
  applyLoadout(row: { ammo: number; weapon?: string }): void;
  /** Returns a short reason when the file does not become a graph. */
  loadSceneGraph(file: unknown, hash?: string): string | undefined;
  /** Returns a short reason when the file is not a baked region graph. */
  loadRegions(file: unknown, hash?: string): string | undefined;
  applySnapshot(snap: PoseSnapshot): void;
  /** R5 314: the host's laser frames (the T0 incoming fact), newest last, bounded. */
  lasers(): readonly LaserPose[];
  applyLaser(pose: LaserPose): void;
  /**
   * R5 314: the nearest hostile bolt whose ray passes near the self (or ends near
   * it) within the 1.5 s window; teammates and the self are excluded.
   * @post Returns undefined without a self or a qualifying bolt.
   * @invariant Only a hostile bolt within 1.5 s and near the self qualifies
   *            (test: tactics_incoming_laser_fact).
   * @see LASER_MS
   */
  incoming(now: number): Incoming | undefined;
};

/** 2D distance from a point to a segment (the laser ray near check). */
function segmentNear(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  const len2 = dx * dx + dz * dz;
  const t = len2 > 1e-9 ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / len2)) : 0;
  return Math.hypot(px - (ax + t * dx), pz - (az + t * dz));
}

/**
 * Create an empty world from arena.json; welcome and frames fill it.
 * @invariant The self pawn's host collision radius is its snapshot view.radius;
 *            the static view.pawnRadius is only the pre-self fallback.
 *            (test: host_bot_collision_radius_contract_at_the_a_hall_corner)
 * @post The world's pawnRadius getter follows the self's view.radius once the
 *       self pose arrives.
 */
export function createBotWorld(view: WorldView): BotWorld {
  let regions: BakedRegionsFile | undefined;
  let regionsHash: string | undefined;
  const staticAabbs = [...(view.aabbs ?? [])];
  const playerSpawns = [...(view.playerSpawns ?? [])];
  const doorDefs = view.doors ?? [];
  const doorBodies = new Map<string, DoorBody>();
  for (const door of doorDefs) {
    doorBodies.set(door.id, {
      id: door.id,
      model: door.model,
      position: [door.position[0], door.position[1], door.position[2]],
      yaw: door.yaw,
      hinge: door.hinge,
      size: [door.size[0], door.size[1], door.size[2]],
      ...(typeof door.key === "string" && door.key.length > 0 ? { key: door.key } : {}),
    });
  }
  const placements = placementsFrom(view.pickups ?? []);
  const basePawnRadius = view.pawnRadius !== undefined && view.pawnRadius > 0 ? view.pawnRadius : 0.5;
  const pawnHeight = view.pawnHeight !== undefined && view.pawnHeight > 0 ? view.pawnHeight : 1.8;
  const pawns = new Map<number, PawnPose>();
  const doorMap = new Map<string, DoorState>();
  const cabs = new Map<string, ElevatorCab>();
  const grenadePoses = new Map<number, GrenadePose>();
  /** Stop poses, newest last, bounded by {@link LANDED_CAP}. */
  const landedPoses: GrenadePose[] = [];
  /** R5 314: the recent host laser frames (the T0 incoming ring; 32 entries). */
  const laserPoses: LaserPose[] = [];
  const claimRows = new Map<string, ClaimRow>();
  let sawClaims = false;
  /** Host signal rows, oldest first, bounded by {@link MSG_RING}. */
  const msgRows: MsgRow[] = [];
  let sawMessages = false;
  const vitals = new Map<number, { entity: number; hp: number; dead: boolean }>();
  const players = new Set<number>();
  const teamsById = new Map<number, string>();
  let ownedId: number | undefined;
  let pickupIds: string[] = [];
  let heldKeys: string[] = [];
  let sawKeys = false;
  let weapon: string | undefined;
  let ammo = 0;
  let role: string | undefined;
  let scope: string[] | undefined;
  let graph: SceneGraph | undefined;
  let graphHash: string | undefined;
  let spatialDag: SpatialDAG | undefined;
  let spatialDagLoaded = false;

  /** The static boxes minus the taken pickups' boxes; recomputed from the live ids. */
  const liveAabbs = (): readonly WorldAabb[] => {
    if (placements.length === 0) return staticAabbs;
    const liveIds = new Set(pickupIds);
    const taken = new Set<string>();
    for (const placement of placements) {
      if (liveIds.has(placement.id)) continue;
      taken.add(placement.id);
      taken.add(pickupBoxSource(placement.id));
    }
    if (taken.size === 0) return staticAabbs;
    return staticAabbs.filter((box) => box.source === undefined || !taken.has(box.source));
  };

  const self = (): PawnPose | undefined => (ownedId === undefined ? undefined : pawns.get(ownedId));
  /** The self pawn's host collision radius, else the static arena fallback. */
  const currentPawnRadius = (): number => self()?.radius ?? basePawnRadius;

  return {
    get aabbs() {
      return liveAabbs();
    },
    playerSpawns,
    get pawnRadius() {
      return currentPawnRadius();
    },
    pawnHeight,
    self,
    others() {
      const rows: PawnPose[] = [];
      for (const pawn of pawns.values()) {
        if (pawn.id !== ownedId) rows.push(pawn);
      }
      rows.sort((a, b) => a.id - b.id);
      return rows;
    },
    door(id: string) {
      return doorMap.get(id);
    },
    doors() {
      return [...doorMap.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    },
    cabs() {
      return cabStates(cabs);
    },
    grenades() {
      return [...grenadePoses.values()].sort((a, b) => a.id - b.id);
    },
    landed() {
      return [...landedPoses];
    },
    grenade(id) {
      return grenadePoses.get(id);
    },
    applyGrenade(pose) {
      grenadePoses.set(pose.id, pose);
      if (pose.stop !== true) return;
      landedPoses.push(pose);
      if (landedPoses.length > LANDED_CAP) landedPoses.shift();
    },
    lasers() {
      return [...laserPoses];
    },
    applyLaser(pose) {
      laserPoses.push(pose);
      if (laserPoses.length > 32) laserPoses.shift();
    },
    incoming(now) {
      const selfPawn = self();
      if (!selfPawn) return undefined;
      const selfTeam = this.teamOf(selfPawn.id);
      const near = currentPawnRadius() + 0.5;
      let best: Incoming | undefined;
      for (const laser of laserPoses) {
        if (laser.shooter === selfPawn.id) continue;
        if (selfTeam !== undefined && this.teamOf(laser.shooter) === selfTeam) continue;
        const ageMs = now - (laser.until - LASER_MS);
        if (ageMs < 0 || ageMs > 1_500) continue;
        if (segmentNear(selfPawn.x, selfPawn.z, laser.from.x, laser.from.z, laser.to.x, laser.to.z) > near) continue;
        if (best === undefined || ageMs < best.ageMs) {
          best = { shooter: laser.shooter, ageMs, from: laser.from, to: laser.to };
        }
      }
      return best;
    },
    claims() {
      return claimRows;
    },
    applyClaims(rows) {
      claimRows.clear();
      for (const row of rows) claimRows.set(row.key, { ...row });
      sawClaims = true;
    },
    claimsSupported() {
      return sawClaims;
    },
    messages() {
      return [...msgRows];
    },
    applyMessages(rows) {
      for (const row of rows) {
        msgRows.push({ ...row });
        if (msgRows.length > MSG_RING) msgRows.shift();
      }
      sawMessages = true;
    },
    messagesSupported() {
      return sawMessages;
    },
    doorBody(id: string) {
      return doorBodies.get(id);
    },
    pickups() {
      return pickupIds;
    },
    pickupPlacements() {
      return placements;
    },
    keys() {
      return heldKeys;
    },
    weapon() {
      return weapon;
    },
    ammo() {
      return ammo;
    },
    health() {
      return ownedId === undefined ? undefined : vitals.get(ownedId);
    },
    healthOf(entity) {
      const row = vitals.get(entity);
      return row ? { ...row } : undefined;
    },
    playerIds() {
      return players;
    },
    applyPlayers(ids, teams) {
      players.clear();
      for (const id of ids) players.add(id);
      teamsById.clear();
      for (const row of teams ?? []) teamsById.set(row.id, row.team);
    },
    teamOf(id) {
      return teamsById.get(id);
    },
    role() {
      return role;
    },
    scope() {
      return scope;
    },
    sceneGraph() {
      return graph;
    },
    sceneGraphHash() {
      return graphHash;
    },
    regions() {
      return regions;
    },
    spatialDag() {
      if (!spatialDagLoaded) {
        spatialDagLoaded = true;
        spatialDag = view.spatialDag === undefined ? undefined : loadSpatialDAG(view.spatialDag);
      }
      return spatialDag;
    },
    spatialDagHash() {
      return view.spatialDagHash;
    },
    regionsHash() {
      return regionsHash;
    },
    placeOf(pos) {
      if (!graph) return undefined;
      const place = placeAt(graph, pos.x, pos.y, pos.z, cabStates(cabs));
      return { id: place.id, kind: place.kind };
    },
    summary() {
      const pawn = self();
      const place = pawn ? this.placeOf(pawn) : undefined;
      const pos = pawn ? `${pawn.x.toFixed(2)} ${pawn.y.toFixed(2)} ${pawn.z.toFixed(2)}` : "none";
      const keyText = !sawKeys ? "none" : heldKeys.length ? heldKeys.join(",") : "none";
      const scopeText = scope && scope.length ? scope.join(",") : "none";
      return `self=${pos} place=${place?.id ?? "none"} keys=${keyText} role=${role ?? "none"} scope=${scopeText}`;
    },
    noteOwned(id) {
      ownedId = id;
    },
    applyWelcome(welcome) {
      pickupIds = [...welcome.pickups];
      doorMap.clear();
      for (const door of welcome.doors) doorMap.set(door.id, { ...door });
      if (welcome.elevators) {
        for (const cab of welcome.elevators) cabs.set(cab.id, { ...cab });
      }
      if (welcome.claims) this.applyClaims(welcome.claims);
      if (welcome.messages) sawMessages = true;
      if (welcome.players) this.applyPlayers(welcome.players);
      weapon = welcome.weapon;
      ammo = welcome.ammo;
      heldKeys = [...welcome.keys];
      sawKeys = true;
      role = welcome.role;
      scope = welcome.scope ? [...welcome.scope] : undefined;
    },
    applyInventory(keys) {
      heldKeys = [...keys];
      sawKeys = true;
    },
    applyPickupGone(id) {
      pickupIds = pickupIds.filter((item) => item !== id);
    },
    applyDoor(door) {
      doorMap.set(door.id, { ...door });
    },
    applyElevator(cab) {
      cabs.set(cab.id, { ...cab });
    },
    applyHealth(row) {
      vitals.set(row.entity, { ...row });
    },
    applyLoadout(row) {
      ammo = row.ammo;
      weapon = row.weapon;
    },
    loadSceneGraph(file, hash) {
      const parsed = parseSceneGraph(file, doorDefs);
      if (!parsed.graph) {
        const reason = parsed.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
        return reason || "scene graph rejected";
      }
      graph = parsed.graph;
      if (hash) graphHash = hash;
      return undefined;
    },
    loadRegions(file, hash) {
      const parsed = parseBakedRegions(file);
      if (!parsed.file) {
        const reason = parsed.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
        return reason || "regions rejected";
      }
      regions = parsed.file;
      if (hash) regionsHash = hash;
      return undefined;
    },
    applySnapshot(snap) {
      for (const row of [...(snap.spawns ?? []), ...(snap.updates ?? [])]) {
        const pose = readPose(row.entity, row.view);
        if (pose) pawns.set(pose.id, pose);
      }
      for (const row of snap.despawns ?? []) {
        const id = entityId(row.entity);
        if (id !== undefined) pawns.delete(id);
      }
    },
  };
}

function placementsFrom(items: readonly WorldPickup[]): PickupPlacement[] {
  const out: PickupPlacement[] = [];
  for (const item of items) {
    if (!item.kind || !item.model) continue;
    const { minX, maxX, minY, maxY, minZ, maxZ } = item;
    if (minX === undefined || maxX === undefined || minY === undefined || maxY === undefined || minZ === undefined || maxZ === undefined) continue;
    if (!Number.isFinite(minX) || !Number.isFinite(maxX) || !Number.isFinite(minY) || !Number.isFinite(maxY) || !Number.isFinite(minZ) || !Number.isFinite(maxZ)) continue;
    out.push({
      id: item.id,
      kind: item.kind,
      model: item.model,
      ...(item.weapon ? { weapon: item.weapon } : {}),
      amount: typeof item.amount === "number" && Number.isFinite(item.amount) ? item.amount : 0,
      minX,
      maxX,
      minY,
      maxY,
      minZ,
      maxZ,
    });
  }
  return out;
}

function cabStates(cabs: Map<string, ElevatorCab>): CabState[] {
  return [...cabs.values()].map((cab) => ({
    id: cab.id,
    at: cab.stop,
    phase: cab.doorsOpen ? "idle" as const : "moving" as const,
    y: cab.y,
  }));
}

function entityId(value: unknown): number | undefined {
  const id = typeof value === "bigint" ? Number(value) : typeof value === "number" ? value : Number.NaN;
  if (!Number.isInteger(id)) return undefined;
  return id;
}

function readPose(entity: unknown, view: unknown): PawnPose | undefined {
  const id = entityId(entity);
  if (id === undefined || !view || typeof view !== "object") return undefined;
  const rec = view as {
    position?: { x?: unknown; y?: unknown; z?: unknown };
    rotation?: { y?: unknown; w?: unknown };
    render?: { type?: unknown };
    radius?: unknown;
  };
  const position = rec.position;
  if (!position || typeof position.x !== "number" || typeof position.y !== "number" || typeof position.z !== "number") {
    return undefined;
  }
  const rotation = rec.rotation;
  const yaw = rotation && typeof rotation.y === "number" && typeof rotation.w === "number"
    ? yawFromQuat({ y: rotation.y, w: rotation.w })
    : 0;
  const renderType = rec.render && typeof rec.render.type === "string" ? rec.render.type : "";
  const radius = typeof rec.radius === "number" && rec.radius > 0 ? rec.radius : undefined;
  return {
    id,
    x: position.x,
    y: position.y,
    z: position.z,
    yaw,
    kind: renderType.length > 0 ? renderType : "pawn",
    ...(radius !== undefined ? { radius } : {}),
  };
}
