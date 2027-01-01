// ARCHITECTURE: The 20 Hz host plant tick and the per-pawn movement it drives:
//   owned input application, floor queries, spawns, respawns, and teleports.
// Wiring: arena-host.ts starts the loop (`startHostLoop`) and places pawns;
//   elevators.ts imports `placePawn`; main.ts reads the plant's helpers.
// Order: drain timeouts, step elevators, step owned agents, commit, run `onTick`
//   (pickups, grenades), publish snapshots.
// Invariants: One branch per agent per tick — a rider, a timed-out pawn, a dead
//   pawn, an owned pawn are mutually exclusive; unowned NPCs are not driven here.
import type { AuthoritativeWorld } from "conveyor-engine-world";
import type { SnapshotEnvelope } from "conveyor-engine-replication";
import { Vector3 } from "three";
import type { EngineWsServer } from "conveyor-engine-transport-ws";
import type { Audit } from "../shared/audit.js";
import type { ArenaView, BlockedBy, SnapshotBlockedBy } from "../shared/arena-view.js";
import { propClipName, type Prop } from "../shared/arena-view.js";
import { pawnHitsBox, pickRespawnSpawn, type BlockPawn, type PawnHealth, type SpawnPick } from "../shared/health.js";
import { shapecast } from "../shared/spatial-dag.js";
import type { SpatialDAG } from "../shared/spatial-dag.js";
import type { TraceAabb } from "../shared/hitscan.js";
import { capsuleOverlapsAabb } from "../shared/pickups.js";
import { commitShielded, enqueueOwnedMove, MOVE_DT, yawQuaternion } from "../shared/movements.js";
import type { ExactStaticSource } from "../shared/nav/exact-static.js";
import { deliverAuditFrame } from "./audit.js";
import { deliverHealthFrames } from "./health.js";
import type { MatchTelemetry } from "./telemetry.js";
import { dispatchHostFrame, hostSnapPath } from "./host-path.js";
import { createTickMetrics } from "./tick-metrics.js";
import type { WanderAgent } from "./world-loader.js";

/**
 * 20 Hz.
 * @why Measured later; not a competitive tick rate.
 */
export const TICK_MS = 50;

if (MOVE_DT !== TICK_MS / 1000) {
  throw new Error(`MOVE_DT ${MOVE_DT} is not the ${TICK_MS} ms host tick`);
}

/**
 * @why Kernel default interest is 48, and the authored floor's opposite corners
 *      are about 168 m apart. This host override covers that diagonal.
 */
export const ARENA_INTEREST_RADIUS = 192;

/**
 * Held Input type.
 */
export type HeldInput = {
  moveX: number;
  moveZ: number;
  yaw: number;
  seq: number;
  /** From input `buttons`. Ignored unless the host was started with `ARENA_NOCLIP=1`. */
  noclip?: boolean;
  /** -1, 0, or 1. Applied only on the noclip step. */
  ascend?: number;
};

/**
 * Latest command per entity. In memory, lost on restart.
 */
export interface HeldInputs {
  /** Stores `cmd` by reference, replacing any previous row for this entity. */
  admit(entity: number, cmd: HeldInput): void;
  /** The stored command, or undefined. Does not create a row. Mutating it changes the next read. */
  get(entity: number): HeldInput | undefined;
  /** Deletes the row. An unknown entity is a no-op. */
  drop(entity: number): void;
  /** Copy of the entity ids, in insertion order. */
  entities(): number[];
}

/**
 * Creates Held Inputs.
 */
export function createHeldInputs(): HeldInputs {
  const latest = new Map<number, HeldInput>();
  return {
    admit(entity: number, cmd: HeldInput) {
      latest.set(entity, cmd);
    },
    get(entity: number) {
      return latest.get(entity);
    },
    drop(entity: number) {
      latest.delete(entity);
    },
    entities() {
      return [...latest.keys()];
    },
  };
}

/**
 * note Arena Interest.
 */
export function noteArenaInterest(server: EngineWsServer): void {
  for (const clientId of server.connected) {
    const session = server.replicator.get(clientId);
    if (session) session.interestRadius = ARENA_INTEREST_RADIUS;
  }
}

/**
 * SplitMix64.
 * @why Local so the production host does not import the simulator.
 */
export function splitMix(seed: number): () => number {
  let state = BigInt(seed) & 0xffffffffffffffffn;
  if (state === 0n) state = 1n;
  return () => {
    state = (state + 0x9e3779b97f4a7c15n) & 0xffffffffffffffffn;
    let z = state;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & 0xffffffffffffffffn;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & 0xffffffffffffffffn;
    z = z ^ (z >> 31n);
    return Number(z >> 11n) / 2 ** 53;
  };
}

/**
 * Prop Clip type.
 */
export type PropClip = { id: string; clip: string };

/**
 * Props are string ids, not entities. The clip name is `animations[animation].clip`.
 * @why The host does not enqueue a world command and does not run the mixer.
 */
export function startPropAnimation(props: readonly Prop[]): PropClip[] {
  const clips: PropClip[] = [];
  for (const prop of props) {
    const clip = propClipName(prop);
    if (!clip) continue;
    clips.push({ id: prop.id, clip });
  }
  return clips;
}

/**
 * Map the world's last collision blocker to the host's named blocker (the
 * kernel obstacle id -> the ArenaView AABB source/kind, or the door/pawn/bounds
 * component). Reads only; the collision resolution and the AABBs are unchanged.
 * @invariant The static DAG stays static; the host's 1,654 AABBs and the
 *            collision stay; the QA at the elevator names the `lift:` source.
 *            (test: collision_telemetry_names_the_elevator_blocker)
 */
export function blockedByFor(world: AuthoritativeWorld, view: ArenaView, id: number): BlockedBy | undefined {
  const blocker = world.lastBlocker(id);
  if (!blocker) return undefined;
  if (blocker.component === "pawn") return { ...blocker, kind: "pawn" };
  if (blocker.component === "bounds") return { ...blocker, kind: "bounds" };
  const box = view.aabbs.find((aabb) => aabb.id === blocker.id);
  if (box) {
    const source = box.source;
    const pickups = view.pickups ?? [];
    const pickup = source !== undefined && pickups.some((item) => `${item.id}-box` === source);
    const kind: BlockedBy["kind"] = source?.startsWith("lift:") === true
      ? "elevator"
      : pickup
        ? "pickup"
        : box.mesh === true
          ? "prop"
          : "aabb";
    return { ...blocker, ...(source !== undefined ? { source } : {}), kind };
  }
  if (blocker.id !== undefined) {
    const extra = world.listObstacles().filter((obstacle) => !view.aabbs.some((box) => box.id === obstacle.id));
    const index = extra.findIndex((obstacle) => obstacle.id === blocker.id);
    const door = index >= 0 ? (view.doors?.[index]?.id) : undefined;
    return { ...blocker, kind: "door", ...(door !== undefined ? { source: door } : {}) };
  }
  return { ...blocker, kind: "aabb" };
}

/**
 * The owned pawn for a client: the replicator's seat is authoritative for the
 * QA/bot (the 437); the gateway is the fallback. The 435 live field used only
 * the gateway, which left the QA seat's snapshot field absent.
 * @invariant The host's 1,654 AABBs/collision are unchanged; the QA seat
 *            9/10 resolves through the replicator to its live blocker.
 *            (test: live_blockedby_qa_seat_resolves_through_the_replicator)
 */
export function ownedForClient(
  server: Pick<EngineWsServer, "gateway" | "replicator">,
  clientId: number,
): number | undefined {
  return server.replicator.get(clientId)?.ownedEntity ?? server.gateway.get(clientId)?.ownedEntity;
}

/**
 * Attach the live per-tick blocker of the owned pawn to a snapshot envelope.
 * The welcome's connect-time `blockedBy` (the 431) stays separate; this is the
 * host's live query in the per-tick snapshot (the 435). No blocker leaves the
 * field absent so the bot (the 436) can clear its live blocker.
 * @invariant The world/1,654 AABBs/collision are unchanged; the live field
 *            names the 431's `blockedByFor` result. (test:
 *            live_blockedby_names_the_elevator_in_the_snapshot)
 */
export function liveBlockedBy(
  envelope: SnapshotEnvelope & SnapshotBlockedBy,
  owned: number | undefined,
  blockedBy: (id: number) => BlockedBy | undefined,
): void {
  if (owned === undefined) return;
  const blocker = blockedBy(owned);
  if (blocker) envelope.blockedBy = blocker;
}

/**
 * Starts Host Loop.
 * @param exact 524: the shared exact static source (the 521 DAG + the AABB
 *        exception); it threads into the owned movement. Absent keeps the AABB
 *        floor/the 1,654 AABBs.
 */
export function startHostLoop(
  world: AuthoritativeWorld,
  agents: WanderAgent[],
  server: EngineWsServer,
  held: HeldInputs,
  log: (line: string) => void = () => { },
  health?: PawnHealth,
  audit?: Audit,
  onTick?: () => void,
  hostNoclip = false,
  playerSpawns: readonly SpawnPick[] = [],
  /** Cab step. Rider ids skip input for this tick and ride through slabs. */
  elevators?: { step(dt: number): readonly number[] },
  /** Per-match sink the in-process GA host owns. Absent is the live host. */
  telemetry?: MatchTelemetry,
  /** The live per-tick blocker lookup (the 431's `blockedByFor`); the 435 snapshot field. */
  blockedBy?: (id: number) => BlockedBy | undefined,
  /** 524: the shared exact static query (the 521 DAG + the AABB exception); the loaded DAG threads into the movement. */
  exact?: ExactStaticSource,
): () => void {
  const snaps = hostSnapPath((clientId, envelope) => {
    server.sendSnapshot(clientId, envelope);
  });
  const metrics = createTickMetrics({ tickMs: TICK_MS });
  // Log the tick budget every 200 ticks (10 s).
  const TICK_LOG_EVERY = 200;
  let tick = 0;
  let open = true;
  const timer = setInterval(() => {
    if (!open) return;
    tick += 1;
    metrics.beginTick();
    const timedOut = new Set(server.gateway.drainTimeouts());
    for (const entity of timedOut) {
      world.clearInput(entity);
      held.drop(entity);
    }
    const owned = new Set<number>();
    for (const clientId of server.connected) {
      const record = server.gateway.get(clientId);
      const ownedEntity = ownedForClient(server, clientId);
      if (record?.connected && ownedEntity !== undefined) owned.add(ownedEntity);
    }
    for (const entity of held.entities()) {
      if (!owned.has(entity)) held.drop(entity);
    }
    metrics.endPhase("timeouts");
    noteArenaInterest(server);
    metrics.endPhase("interest");
    const riders = elevators?.step(MOVE_DT) ?? [];
    metrics.endPhase("elevators");
    const noclipIds: number[] = [];
    for (const agent of agents) {
      if (riders.includes(agent.id)) continue;
      if (timedOut.has(agent.id)) continue;
      if (health?.isDead(agent.id)) {
        if (agent.gait !== "fall") {
          agent.gait = "fall";
          // clearInput bumps the replication version. setClip alone does not,
          // so the clip would never leave this process. A grenade kill stays
          // on idle so the body does not play fall while it fades and beams out.
          const clip = health.lastDamage(agent.id)?.cause === "grenade" ? "idle" : "fall";
          world.enqueue({ kind: "setClip", entity: agent.id, clip, speed: 0 });
          world.enqueue({ kind: "clearInput", entity: agent.id });
        }
        continue;
      }
      if (!owned.has(agent.id)) continue;
      const cmd = held.get(agent.id);
      const moveX = cmd?.moveX ?? 0;
      const moveZ = cmd?.moveZ ?? 0;
      // Owned look is the input yaw on this tick.
      const yaw = cmd?.yaw ?? agent.heading;
      if (cmd) agent.heading = yaw;
      const fly = hostNoclip && cmd?.noclip === true;
      const moved = fly
        ? enqueueOwnedMove(world, agent.id, moveX, moveZ, yaw, { noclip: true, ascend: cmd?.ascend ?? 0, dt: MOVE_DT })
        : enqueueOwnedMove(world, agent.id, moveX, moveZ, yaw, exact ? { dt: MOVE_DT, exact } : MOVE_DT);
      if (fly) noclipIds.push(agent.id);
      if (moved) agent.gait = moved.gait;
    }
    if (health) {
      for (const id of health.takeRespawns()) respawnPawn(world, agents, id, playerSpawns);
    }
    metrics.endPhase("agents");
    const shielded = [...noclipIds, ...riders];
    const snap = shielded.length > 0
      ? commitShielded(world, BigInt(tick), shielded)
      : world.commit(BigInt(tick));
    metrics.endPhase("commit");
    try {
      onTick?.();
    } catch (err) {
      log(`[live] pickup ${err instanceof Error ? err.message : String(err)}`);
    }
    metrics.endPhase("hooks");
    server.setTick(BigInt(tick));
    const envelopes = server.replicator.publish(world, snap);
    const snapped: number[] = [];
    for (const clientId of server.connected) {
      const env = envelopes.get(clientId);
      if (!env) continue;
      if (blockedBy) {
        const owned = ownedForClient(server, clientId);
        const envelope = env as SnapshotEnvelope & SnapshotBlockedBy;
        liveBlockedBy(envelope, owned, blockedBy);
        // 440: the live host per-client diagnostic (the QA clientId/owned/envelope).
        const live = envelope.blockedBy;
        if (live && process.env.ARENA_LIVE_BLOCKED === "1") {
          log(`[live] blockedBy client=${clientId} owned=${owned ?? "-"} kind=${live.kind} source=${live.source ?? "-"} component=${live.component} axis=${live.axis} push=${live.push.toFixed(2)}`);
        }
      }
      dispatchHostFrame(snaps, { type: "snap", clientId, envelope: env }, { to: `client:${clientId}`, kind: "snap" });
      snapped.push(clientId);
    }
    metrics.endPhase("publish");
    // Only changed or not-yet-seen rows leave; a new session gets every visible pawn once.
    if (health && snapped.length > 0) deliverHealthFrames(server, snapped, health.frames(), telemetry);
    if (audit) deliverAuditFrame(server, audit.frame());
    if (tick <= 3 || tick % 40 === 0) {
      log(`[live] ${JSON.stringify({
        t: tick,
        connected: server.connected,
        worldEntities: snap.entities.length,
      })}`);
    }
    metrics.endPhase("frames");
    metrics.endTick();
    if (tick % TICK_LOG_EVERY === 0) log(`[live] ${metrics.format()}`);
  }, TICK_MS);
  const handle = timer as { unref?: () => void };
  handle.unref?.();
  return () => {
    open = false;
    snaps.close();
    clearInterval(timer);
  };
}

/** Move a pawn that just became alive onto a free spawn. The shot itself does not write a transform. */
function respawnPawn(world: AuthoritativeWorld, agents: WanderAgent[], id: number, playerSpawns: readonly SpawnPick[]): void {
  const agent = agents.find((item) => item.id === id);
  if (agent) agent.gait = "idle";
  const pads = agent?.role === "player"
    ? (agent.team === undefined ? playerSpawns : playerSpawns.filter((pad) => pad.team === agent.team))
    : world.listSpawnPoints();
  const spawn = claimClearSpawn(world, id, pads) ?? pads[0];
  const view = world.store.view(id);
  if (!view || !spawn) {
    world.enqueue({ kind: "setClip", entity: id, clip: "idle", speed: 0 });
    return;
  }
  if (agent) agent.heading = spawn.yaw;
  placePawn(world, id, spawn);
  world.enqueue({ kind: "setClip", entity: id, clip: "idle", speed: 0 });
}

/**
 * First player pad clear of obstacles and other pawns. Respawn keeps the "first
 * pad anyway" fallback.
 * @pre `pending` is a pad already chosen for another pawn but not committed yet.
 * @post A pad that is still blocked is left unused.
 */
export function claimClearSpawn(
  world: AuthoritativeWorld,
  id: number,
  spawns: readonly SpawnPick[],
  pending: ReadonlyMap<number, SpawnPick> = new Map(),
  dag?: SpatialDAG,
  dynamic: readonly TraceAabb[] = [],
): SpawnPick | undefined {
  const view = world.store.view(id);
  const radius = view && view.radius > 0 ? view.radius : 0.5;
  const height = Number.isFinite(world.pawnHeight) ? world.pawnHeight : 1.8;
  const pawns: BlockPawn[] = world.query().filter((entity) => entity.lifecycle === "alive" && entity.radius > 0).map((entity) => ({
    id: entity.id,
    x: entity.position.x,
    y: entity.position.y,
    z: entity.position.z,
    radius: entity.radius,
  }));
  for (const [entity, spawn] of pending) {
    const body = world.store.view(entity);
    pawns.push({
      id: entity,
      x: spawn.x,
      y: spawn.y,
      z: spawn.z,
      radius: body && body.radius > 0 ? body.radius : radius,
    });
  }
  const blockers = {
    self: id,
    radius,
    height,
    aabbs: world.listObstacles(),
    pawns,
  };
  const picked = pickRespawnSpawn(spawns, blockers);
  if (!picked) return undefined;
  const dynamicHit = dynamic.some((box) => pawnHitsBox(picked.x, picked.z, radius, picked.y, height, box));
  if (dynamicHit) return undefined;
  if (dag) {
    if (shapecast(dag, new Vector3(picked.x, picked.y + height / 2, picked.z), radius).length > 0) return undefined;
  } else if (blockers.aabbs.some((box) => pawnHitsBox(picked.x, picked.z, radius, picked.y, height, box))) return undefined;
  for (const pawn of pawns) {
    if (pawn.id === id) continue;
    const dx = picked.x - pawn.x;
    const dz = picked.z - pawn.z;
    if (Math.abs(picked.y - pawn.y) >= height) continue;
    const reach = radius + pawn.radius;
    if (dx * dx + dz * dz < reach * reach) return undefined;
  }
  return picked;
}

/**
 * place Pawn.
 */
export function placePawn(world: AuthoritativeWorld, id: number, spawn: SpawnPick): void {
  const view = world.store.view(id);
  if (!view) return;
  world.enqueue({ kind: "clearInput", entity: id });
  world.enqueue({
    kind: "setTransform",
    entity: id,
    position: { x: spawn.x, y: spawn.y, z: spawn.z },
    rotation: yawQuaternion(spawn.yaw),
    scale: { x: view.scale.x, y: view.scale.y, z: view.scale.z },
  });
}

/**
 * Teleport Block type.
 */
export type TeleportBlock = "bounds" | "blocked";

/**
 * Why this landing cannot be used.
 * @post `undefined` means the capsule is inside `bounds` and clear of static
 *       obstacles, including a shut door leaf. Another pawn nearby is not a
 *       reason.
 */
export function teleportBlockReason(
  world: AuthoritativeWorld,
  bounds: { minX: number; maxX: number; minY: number; maxY: number; minZ: number; maxZ: number },
  pawnId: number,
  x: number,
  y: number,
  z: number,
): TeleportBlock | undefined {
  const view = world.store.view(pawnId);
  const radius = view && view.radius > 0 ? view.radius : 0.5;
  const height = Number.isFinite(world.pawnHeight) ? world.pawnHeight : 1.8;
  const capsule = [x, y, z, radius, height, bounds.minX, bounds.maxX, bounds.minY, bounds.maxY, bounds.minZ, bounds.maxZ];
  if (!capsule.every(Number.isFinite)) return "bounds";
  const inside = x - radius >= bounds.minX && x + radius <= bounds.maxX
    && z - radius >= bounds.minZ && z + radius <= bounds.maxZ
    && y >= bounds.minY && y + height <= bounds.maxY;
  if (!inside) return "bounds";
  for (const box of world.listObstacles()) {
    const minY = box.minY;
    const maxY = box.maxY;
    if (typeof minY === "number" && typeof maxY === "number" && Number.isFinite(minY) && Number.isFinite(maxY)) {
      if (capsuleOverlapsAabb(x, y, z, radius, height, {
        minX: box.minX,
        maxX: box.maxX,
        minY,
        maxY,
        minZ: box.minZ,
        maxZ: box.maxZ,
      })) return "blocked";
      continue;
    }
    if (pawnHitsBox(x, z, radius, y, height, box)) return "blocked";
  }
  return undefined;
}

/**
 * Replace the pawn mesh key. Ignored when `assetKey` is not one of `allowed`.
 */
export function applyPawnModel(world: AuthoritativeWorld, id: number, assetKey: string | undefined, allowed: readonly string[]): void {
  if (!assetKey || !allowed.includes(assetKey)) return;
  const view = world.store.view(id);
  const render = view?.render;
  if (!render || render.assetKey === assetKey) return;
  world.enqueue({
    kind: "setLifecycle",
    entity: id,
    render: { ...render, assetKey },
  });
}
