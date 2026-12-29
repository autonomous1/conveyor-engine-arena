// ARCHITECTURE: Composition root for the authoritative arena. No Node imports;
//   main.ts serves it over HTTP, and solo attaches a memoryPair directly.
// Wiring: main.ts and solo → createArenaHost → EngineWsServer; main.ts also
//   reads npcPatrolPlaces for the 495 external NPC launcher. Sub-hosts are
//   built below in dependency order and shared through the returned
//   ArenaSession.
// Order: fire is constructed before botBrain (FightBack needs the callbacks);
//   doors and elevators are constructed before startWanderLoop. Reordering
//   breaks line-of-sight shooting and door use on the first tick.
// Invariants: SnapshotStore's two maps hold the same jobs (mutual
//   membership). sceneGraphHash and regionsHash are unset until
//   sceneGraphReady settles, then stable for the session. An NPC seat keeps
//   its agent's id/place/team/loadout, takes no player pad, and the host NPC
//   brain is idle while any NPC seat is attached.
import { decodeFrame, encodeFrame, EngineWsServer } from "conveyor-engine-transport-ws";
import type { TransportSocket } from "conveyor-engine-transport-ws";
import { createAudit } from "../shared/audit.js";
import type { BotSenseReader } from "../shared/bots/sense.js";
import { createPawnHealth, type SpawnPick } from "../shared/health.js";
import { helloModel, parseModelFrame } from "../shared/model-choice.js";
import { hasLineOfSight, hasLineOfSightDag } from "../shared/hitscan.js";
import { createPawnKit, createPickupHost } from "../shared/pickups.js";
import { decodeMoveButtons } from "../shared/movements.js";
import { canonicalJson, sceneGraphPayload, sha256Hex } from "../shared/scene-graph.js";
import { spawnFrame } from "../shared/spawn-frame.js";
import { createBotLabelHost, type BotLabelHost } from "./bot-label.js";
import { createHostBotBrain } from "./bot-brain.js";
import { createHostBotSense } from "./bot-sense.js";
import { createArenaDoors, createDoorBlockers } from "./doors.js";
import { createArenaElevators } from "./elevators.js";
import { createArenaFire } from "./fire.js";
import { createMatchTelemetry, type MatchTelemetry } from "./telemetry.js";
import { applyPawnModel, blockedByFor, claimClearSpawn, createHeldInputs, ownedForClient, placePawn, startPropAnimation, startWanderLoop, teleportBlockReason } from "./game.js";
import type { BlockedBy } from "../shared/arena-view.js";
import { playerRoster, playerTeams } from "./players.js";
import { createArenaClaims } from "./claims.js";
import { createArenaMessages } from "./messages.js";
import { shutDoorBoxes } from "../shared/bots/cover.js";
import { despawnSeat, setSeatAlive } from "./seats.js";
import { createArenaGrenades } from "./grenade.js";
import { createHostSocketPaths } from "./host-path.js";
import { pawnBodies, pickupCandidates, releasePickupObstacle } from "./pickups.js";
import { createRateLimitedLog } from "./rate-limited-log.js";
import { createSnapshotStore, type SnapJob } from "./snapshot-store.js";
import type { LoadedArena } from "./world-loader.js";

/**
 * Verified access claims. Same fields as `Claims` in `auth/tokens.ts`.
 * @why Declared here so this module does not import the Node token signer.
 */
export type HostClaims = {
  sub: string;
  role: string;
  scope: readonly string[];
  jti: string;
  iat: number;
  exp: number;
};

/**
 * A duplex the host can attach.
 * @why The Node wrapper adapts `ws`; Solo adapts `memoryPair`.
 */
export type HostConn = {
  send(text: string): void;
  close(): void;
  onText(handler: (text: string) => void): void;
  onClose(handler: () => void): void;
  isOpen(): boolean;
  /** The raw close event, set by the Node wrapper before the close handlers run. Solo leaves it unset. */
  closeEvent?: { code?: number; reason?: string };
  /** Verified hello claims. The Node gate sets this. Solo leaves it unset. */
  claims?: HostClaims;
};

/**
 * The one-line close record: the client, its pawn, the gateway state, and the
 * raw close event the peer sent.
 * @internal
 * @post One line; `code=none` when the event carried none; reason whitespace-collapsed.
 */
export function closeLine(
  clientId: number,
  pawnId: number | undefined,
  gateway: boolean,
  ev?: { code?: number; reason?: string },
): string {
  const reason = (ev?.reason ?? "").replace(/\s+/g, " ").trim();
  return `close client=${clientId} owned=${pawnId ?? "no"} gateway=${gateway ? "connected" : "closed"} code=${ev?.code ?? "none"} reason=${reason.length > 0 ? reason : "-"}`;
}

/**
 * Arena Host Options type.
 */
export type ArenaHostOptions = {
  holdNpcs?: boolean;
  /** `ARENA_BOT_DEBUG=1`, read once by `main`. Off does no per-tick label work. */
  botDebug?: boolean;
  /**
   * In-tab solo passes true. There is no JWT. `build:solo` copies `web/game`
   * into `dist/solo/game`, so `scene-graph.json` is public next to the page.
   * Secrecy applies to the hosted build: that build sends the frame only when
   * verified claims include the `scene-graph` scope.
   */
  grantSceneGraph?: boolean;
  /** The wander rng seed (the GA's per-match seed). Default 20260917. */
  seed?: number;
  /** Ammo granted to the first owned pawn on welcome (the GA's deterministic prologue). */
  preloadAmmo?: number;
};

/**
 * Arena Session type.
 */
export type ArenaSession = {
  arenaJson: string;
  /** The named collision blocker for a pawn in the latest commit, or undefined. */
  blockedBy(id: number): BlockedBy | undefined;
  /** Canonical scene-graph JSON. Absent when the manifest has no graph. */
  sceneGraphJson?: string;
  /** Hex SHA-256 of {@link sceneGraphJson}. Set when {@link sceneGraphReady} resolves. */
  sceneGraphHash?: string;
  /** Canonical baked regions JSON. Absent when the manifest has no regions file. */
  regionsJson?: string;
  /** Hex SHA-256 of {@link regionsJson}. Set when {@link sceneGraphReady} resolves. */
  regionsHash?: string;
  sceneGraphReady: Promise<void>;
  /** Read-only sensed state of the wander bots. */
  botSense: BotSenseReader;
  /** Per-match host telemetry (fire/wound/death/health); the GA harness reads it. */
  telemetry: MatchTelemetry;
  /** The wander rng seed this host runs on. */
  seed: number;
  attach(conn: HostConn): void;
  stop(): void;
};

/**
 * The host's walkable place ids in baked-region order: the 493 patrol's place
 * list and the set the old host wander sampled.
 * @post A fresh array; absent regions are an empty list.
 */
export function npcPatrolPlaces(loaded: LoadedArena): string[] {
  return (loaded.regions?.places ?? []).map((place) => place.placeId);
}

/**
 * Authoritative arena host with no Node imports. `main.ts` serves it over HTTP.
 * The solo page attaches a `memoryPair` server socket instead.
 * @invariant A hello `seat` naming an existing agent owns that agent. An NPC
 *            seat (role !== "player") keeps its id and place, never takes a
 *            player pad, and its roster team is the host team
 *            (test: hello_seat_claims_an_npc_at_its_own_place).
 */
export function createArenaHost(loaded: LoadedArena, opts: ArenaHostOptions = {}): ArenaSession {
  const holdNpcs = opts.holdNpcs ?? false;
  const botDebug = opts.botDebug === true;
  const seed = opts.seed ?? 20_260_917;
  const preloadAmmo = opts.preloadAmmo;
  if (botDebug) console.log("[bot] labels on");
  const grantSceneGraph = opts.grantSceneGraph === true;
  const sceneGraphJson = loaded.sceneGraph ? canonicalJson(sceneGraphPayload(loaded.sceneGraph)) : undefined;
  const regionsJson = loaded.regions ? canonicalJson(loaded.regions) : undefined;
  /**
   * @when Set inside sceneGraphReady's .then; undefined until it settles.
   * @invariant Once set, does not change for the lifetime of the session.
   *            (test lands when arena-host gains a test harness)
   */
  let sceneGraphHash: string | undefined;
  /** @when Set inside sceneGraphReady's .then; undefined until it settles. */
  let regionsHash: string | undefined;
  const privilegedWaiters: HostConn[] = [];
  const held = createHeldInputs();
  /** @why One line per minute, not an audit counter. */
  const teleportDenyLog = createRateLimitedLog();
  /** @why One line per minute, not an audit counter. */
  const qaSnapshotDenyLog = createRateLimitedLog();
  const snapStore = createSnapshotStore();
  let snapSeq = 0;
  /** Pads chosen since the last commit. The next hello treats them as occupied. */
  const reservedPads = new Map<number, SpawnPick>();
  /** The hello seat role/name, keyed by the client that requested it. */
  const seatInfo = new Map<number, { role?: string; name?: string }>();
  /** Pawns seated as host NPCs. The host NPC brain is idle while this is non-empty. */
  const npcSeats = new Set<number>();
  const health = createPawnHealth();
  const kit = createPawnKit();
  const seatRender = new Map<number, unknown>();
  for (const agent of loaded.agents) {
    if (agent.role !== "player") continue;
    const render = loaded.world.store.view(agent.id)?.render;
    if (render !== undefined) seatRender.set(agent.id, render);
  }
  const pickupHost = createPickupHost(loaded.view.pickups ?? []);
  /** The elevator/lift dynamic boxes the manifest marks (`source: lift:<id>`). */
  const liftBoxes = () => loaded.view.aabbs.filter((box) => box.source?.startsWith("lift:"));
  /** The two player groups the manifest gates prop pickups by. Built once; the roles are fixed. */
  const npcIds = new Set(loaded.agents.filter((agent) => agent.role !== "player").map((agent) => agent.id));
  const padIds = new Set(loaded.agents.filter((agent) => agent.role === "player").map((agent) => agent.id));
  const audit = createAudit();
  for (const agent of loaded.agents) health.note(agent.id);
  function roster(): number[] {
    return playerRoster(engine.connected, (clientId) => engine.gateway.get(clientId)?.ownedEntity);
  }
  const attachPickupWelcome = (text: string, claims?: HostClaims): string => {
    if (!mayBeWelcome(text)) return text;
    let frame: unknown;
    try {
      frame = JSON.parse(text);
    } catch {
      return text;
    }
    if (!frame || typeof frame !== "object" || Array.isArray(frame)) return text;
    const welcome = frame as Record<string, unknown>;
    if (welcome.type !== "welcome") return text;
    welcome.pickups = pickupHost.remainingIds();
    welcome.doors = doorHost.snapshot();
    const elevators = elevatorHost.snapshot();
    if (elevators.length > 0) welcome.elevators = elevators;
    const welcomeRoster = roster();
    welcome.players = welcomeRoster;
    const welcomeTeams = playerTeams(welcomeRoster, loaded.agents);
    if (welcomeTeams.length > 0) welcome.teams = welcomeTeams;
    welcome.claims = claimHost.snapshot();
    welcome.messages = true;
    const owned = welcome.ownedEntityId;
    if (typeof owned === "number") {
      // The GA's deterministic prologue: a fresh pawn starts with ammo, so the
      // crate preload cannot void a match (`no-plan` on a route).
      if (preloadAmmo !== undefined && kit.ammoOf(owned) === 0) kit.addAmmo(owned, preloadAmmo);
      const vital = health.get(owned);
      welcome.hp = vital.hp;
      welcome.dead = vital.dead;
      const weapon = kit.weaponOf(owned);
      const ammo = kit.ammoOf(owned);
      if (weapon) welcome.weapon = weapon;
      if (ammo > 0) welcome.ammo = ammo;
      welcome.keys = pickupHost.getHeldItems(owned);
      const blocked = blockedByFor(loaded.world, loaded.view, owned);
      if (blocked) welcome.blockedBy = blocked;
    }
    if (claims) {
      welcome.role = claims.role;
      welcome.scope = [...claims.scope];
    } else {
      const info = seatInfo.get(typeof welcome.clientId === "number" ? welcome.clientId : -1);
      if (info?.role !== undefined) welcome.role = info.role;
    }
    return JSON.stringify(welcome);
  };
  const pushPrivileged = (conn: HostConn): void => {
    if (!conn.isOpen()) return;
    const allowed = grantSceneGraph || conn.claims?.scope.includes("scene-graph") === true;
    if (!allowed) return;
    if ((sceneGraphJson && !sceneGraphHash) || (regionsJson && !regionsHash)) {
      privilegedWaiters.push(conn);
      return;
    }
    if (sceneGraphJson && sceneGraphHash) {
      conn.send(encodeFrame({
        t: "sceneGraph",
        v: 1,
        hash: sceneGraphHash,
        graph: JSON.parse(sceneGraphJson),
      }));
    }
    if (regionsJson && regionsHash) {
      conn.send(encodeFrame({
        t: "regions",
        v: 1,
        hash: regionsHash,
        regions: JSON.parse(regionsJson),
      }));
    }
  };
  const sceneGraphReady: Promise<void> = Promise.all([
    sceneGraphJson ? sha256Hex(sceneGraphJson).then((hex) => { sceneGraphHash = hex; }) : Promise.resolve(),
    regionsJson ? sha256Hex(regionsJson).then((hex) => { regionsHash = hex; }) : Promise.resolve(),
  ]).then(() => {
    const pending = privilegedWaiters.splice(0);
    for (const conn of pending) pushPrivileged(conn);
  });
  const refused = new Set<number>();
  const engine: EngineWsServer = new EngineWsServer({
    compatibility: { protocol: 1, world: loaded.view.world },
    bundle: { bundleId: loaded.view.bundleId, authoritativeHash: loaded.view.authoritativeHash },
    onHello: (session, hello): number | undefined => {
      // A spectator watches. They do not take a seat and are not a full server.
      if (spectateHello(hello)) return undefined;
      const used = new Set<number>();
      for (const clientId of engine.connected) {
        if (clientId === session.clientId) continue;
        const record = engine.gateway.get(clientId);
        if (record?.connected && record.ownedEntity !== undefined) used.add(record.ownedEntity);
      }
      const previous = engine.gateway.get(session.clientId);
      const reused = previous?.connected && previous.ownedEntity !== undefined && !used.has(previous.ownedEntity)
        ? previous.ownedEntity
        : undefined;
      const request = parseSeatRequest(hello);
      const requestedAgent = request.seat === undefined
        ? undefined
        : loaded.agents.find((agent) => agent.id === request.seat);
      const requestedSeat = requestedAgent !== undefined && !used.has(requestedAgent.id) ? requestedAgent.id : undefined;
      const seats = loaded.agents.filter((agent) => agent.role === "player");
      const owned = reused ?? requestedSeat ?? seats.find((agent) => !used.has(agent.id))?.id;
      if (owned === undefined) {
        refused.add(session.clientId);
        console.log(`hello full client=${session.clientId} reason=SERVER_FULL`);
        return undefined;
      }
      const agent = loaded.agents.find((item) => item.id === owned);
      const npcSeat = agent !== undefined && agent.role !== "player";
      if (request.role !== undefined || request.name !== undefined) {
        seatInfo.set(session.clientId, {
          ...(request.role === undefined ? {} : { role: request.role }),
          ...(request.name === undefined ? {} : { name: request.name }),
        });
      }
      // An NPC seat keeps its host identity. The hello team is the only team
      // write: the NPC's loader team stays when the hello omits one.
      if (npcSeat && agent !== undefined && request.team !== undefined) agent.team = request.team;
      const render = seatRender.get(owned);
      if (render !== undefined) setSeatAlive(loaded.world, owned, render);
      if (reused !== undefined) {
        held.drop(owned);
        fire.forgetBot(owned);
        // A reconnect to a player seat resets its session loadout. An NPC seat
        // keeps the loadout/pickup history it owns as a host agent.
        if (!npcSeat) {
          kit.forget(owned);
          pickupHost.forget(owned);
        }
      }
      if (npcSeat) npcSeats.add(owned);
      let pad: SpawnPick | undefined;
      if (!npcSeat) {
        const live = new Map(doorHost.snapshot().map((door) => [door.id, door.open]));
        const shut = [...shutDoorBoxes(loaded.view.doors.map((door) => ({ ...door, open: live.get(door.id) ?? door.open }))), ...liftBoxes()];
        const claimed = claimClearSpawn(loaded.world, owned, loaded.playerSpawns, reservedPads, loaded.spatialDag, shut);
        // The seat's team is its loader pad's. The claim may place the pawn
        // elsewhere for clearance, but it never re-teams the seat; a failed claim
        // falls back to a pad of the seat's own team, not pad 0's.
        const seatTeam = agent?.team;
        pad = claimed
          ?? (seatTeam === undefined ? undefined : loaded.playerSpawns.find((row) => row.team === seatTeam))
          ?? loaded.playerSpawns[0];
        if (pad) {
          placePawn(loaded.world, owned, pad);
          if (agent) agent.heading = pad.yaw;
          reservedPads.set(owned, pad);
          // One frame to everyone: this pawn just appeared on the pad (a client beams it in).
          const joined = encodeFrame(spawnFrame(owned, pad.x, pad.y, pad.z));
          for (const clientId of engine.connected) engine.session(clientId)?.socket.send(joined);
        }
      }
      const pose = loaded.world.store.view(owned)?.position;
      const seatName = (request.name ?? "-").replace(/\s+/g, " ").slice(0, 64);
      console.log(`hello client=${session.clientId} reused=${reused ?? "no"} owned=${owned} npc=${npcSeat ? "yes" : "no"} role=${request.role ?? "-"} name=${seatName} pad=${pad ? `${pad.x.toFixed(2)},${pad.z.toFixed(2)}` : "no"} pose=${pose ? `${pose.x.toFixed(2)},${pose.y.toFixed(2)},${pose.z.toFixed(2)}` : "none"}`);
      applyPawnModel(loaded.world, owned, helloModel(hello), loaded.view.modelChoices);
      return owned;
    },
    onAdmit: (input) => {
      const owned = engine.gateway.get(input.clientId)?.ownedEntity;
      if (owned === undefined) return;
      const fly = decodeMoveButtons(input.buttons);
      held.admit(owned, {
        moveX: input.moveX,
        moveZ: input.moveZ,
        yaw: input.yaw,
        seq: input.seq,
        noclip: fly.noclip,
        ascend: fly.ascend,
      });
    },
  });
  const doorHost = createArenaDoors({
    doors: loaded.view.doors,
    pawnOf(pawnId) {
      return pawnBodies(loaded.world, health).find((pawn) => pawn.id === pawnId);
    },
    keys: pickupHost,
    sendAll(frame) {
      const text = encodeFrame(frame);
      for (const clientId of engine.connected) {
        engine.session(clientId)?.socket.send(text);
      }
    },
    ownedPawn(clientId) {
      return ownedForClient(engine, clientId);
    },
    sessionId(clientId) {
      return engine.session(clientId)?.sessionId;
    },
    alive(pawnId) {
      return !health.isDead(pawnId);
    },
    blockers: createDoorBlockers(loaded.world),
    log: (line) => console.log(line),
  });
  const claimHost = createArenaClaims({
    sendAll(frame) {
      const text = encodeFrame(frame);
      for (const clientId of engine.connected) engine.session(clientId)?.socket.send(text);
    },
    log: (line) => console.error(line),
  });
  const msgHost = createArenaMessages({
    sendAll(frame) {
      const text = encodeFrame(frame);
      for (const clientId of engine.connected) engine.session(clientId)?.socket.send(text);
    },
    log: (line) => console.error(line),
  });
  const elevatorHost = createArenaElevators({
    elevators: loaded.view.elevators ?? [],
    aabbs: loaded.view.aabbs,
    doors: doorHost,
    doorIds: loaded.view.doors.map((door) => door.id),
    world: loaded.world,
    pawns: () => pawnBodies(loaded.world, health),
    ownedPawn(clientId) {
      return ownedForClient(engine, clientId);
    },
    alive(pawnId) {
      return !health.isDead(pawnId);
    },
    sendAll(frame) {
      const text = encodeFrame(frame);
      for (const clientId of engine.connected) {
        engine.session(clientId)?.socket.send(text);
      }
    },
    log: (line) => console.log(line),
  });
  const grenades = createArenaGrenades({
    world: loaded.world,
    server: engine,
    health,
    // The rendered floor, or the bottom of the world when there is none.
    floorY: loaded.view.floor?.y ?? loaded.view.bounds.minY,
    // From the grenade model's `projectile.impact`.
    impact: loaded.view.grenadeImpact ?? "explode",
    send(clientId, frame) {
      engine.session(clientId)?.socket.send(encodeFrame(frame));
    },
    dag: loaded.spatialDag,
    dynamic: () => {
      const live = new Map(doorHost.snapshot().map((door) => [door.id, door.open]));
      return [...shutDoorBoxes(loaded.view.doors.map((door) => ({ ...door, open: live.get(door.id) ?? door.open }))), ...liftBoxes()];
    },
  });
  const botSense = createHostBotSense({
    world: loaded.world,
    agents: loaded.agents,
    health,
    sceneGraph: loaded.sceneGraph,
    doors: () => doorHost.snapshot(),
    pickups: loaded.view.pickups ?? [],
    remainingPickups: () => pickupHost.remainingIds(),
    log: (line) => console.error(line),
    coverDag: loaded.spatialDag,
    coverDynamic: () => {
      const live = new Map(doorHost.snapshot().map((door) => [door.id, door.open]));
      return [...shutDoorBoxes(loaded.view.doors.map((door) => ({ ...door, open: live.get(door.id) ?? door.open }))), ...liftBoxes()];
    },
    ownedEntities() {
      const owned: number[] = [];
      for (const clientId of engine.connected) {
        const record = engine.gateway.get(clientId);
        if (record?.connected && record.ownedEntity !== undefined) owned.push(record.ownedEntity);
      }
      return owned;
    },
  });
  const wanderNav = {
    sceneGraph: loaded.sceneGraph,
    regions: loaded.regions,
    aabbs: loaded.view.aabbs,
    doors: loaded.view.doors,
    pawnRadius: loaded.view.pawnRadius,
    pawnHeight: loaded.view.pawnHeight,
    liveDoors: () => doorHost.snapshot(),
  };
  // The GA's measurement sink: fire/wound/death/health without a protocol frame.
  const telemetry = createMatchTelemetry();
  // Fire is built first so the brain can shoot. Without the two callbacks FightBack stays off.
  const fire = createArenaFire({
    world: loaded.world,
    server: engine,
    health,
    audit,
    telemetry,
    send(clientId, frame) {
      engine.session(clientId)?.socket.send(encodeFrame(frame));
    },
  });
  // Held bots stand on their pads on purpose, so they would read as trapped.
  const botBrain = !holdNpcs && wanderNav.sceneGraph && wanderNav.regions
    ? createHostBotBrain({
      world: loaded.world,
      agents: loaded.agents,
      health,
      sense: botSense,
      nav: { ...wanderNav, sceneGraph: wanderNav.sceneGraph, regions: wanderNav.regions },
      coverDag: loaded.spatialDag,
      coverDynamic: () => {
        const live = new Map(doorHost.snapshot().map((door) => [door.id, door.open]));
        return [...shutDoorBoxes(loaded.view.doors.map((door) => ({ ...door, open: live.get(door.id) ?? door.open }))), ...liftBoxes()];
      },
      pickups: loaded.view.pickups ?? [],
      log: (line) => console.error(line),
      useDoor: (pawnId, door) => doorHost.useDoorAs(pawnId, { door }),
      lineOfSight: (from, to) => {
        if (!loaded.spatialDag) return hasLineOfSight(from, to, loaded.world.listObstacles());
        const live = new Map(doorHost.snapshot().map((door) => [door.id, door.open]));
        return hasLineOfSightDag(loaded.spatialDag, from, to, [...shutDoorBoxes(loaded.view.doors.map((door) => ({ ...door, open: live.get(door.id) ?? door.open }))), ...liftBoxes()]);
      },
      fireAsBot: (id, yaw, pitch) => fire.fireAsBot(id, yaw, pitch),
      forgetBot: (id) => fire.forgetBot(id),
    })
    : undefined;
  const botIds: number[] = [];
  if (botDebug && botBrain) {
    for (const agent of loaded.agents) if (agent.role !== "player") botIds.push(agent.id);
  }
  const botLabels: BotLabelHost = botDebug && botBrain
    ? createBotLabelHost({
      enabled: true,
      server: engine,
      ids: botIds,
      brain: botBrain,
      health,
      sense: botSense,
    })
    : createBotLabelHost({
      enabled: false,
      server: engine,
      ids: [],
      brain: { goalOf: () => undefined },
      health,
      sense: botSense,
    });
  let lastRoster = "";
  const stopLoop = startWanderLoop(loaded.world, loaded.agents, engine, held, (line) => console.error(line), health, audit, () => {
    const rosterIds = roster();
    const rosterTeams = playerTeams(rosterIds, loaded.agents);
    const rosterSig = `${rosterIds.join(",")}|${rosterTeams.map((row) => `${row.id}:${row.team}`).join(",")}`;
    if (rosterSig !== lastRoster) {
      lastRoster = rosterSig;
      const frame = encodeFrame({ t: "players", ids: rosterIds, ...(rosterTeams.length > 0 ? { teams: rosterTeams } : {}) });
      for (const clientId of engine.connected) engine.session(clientId)?.socket.send(frame);
    }
    const now = Date.now();
    claimHost.tick(now);
    msgHost.tick(now);
    reservedPads.clear();
    // The pickup gate is not the sense gate: grants filter by the manifest, the
    // bot sense must still see every pawn.
    const bodies = pawnBodies(loaded.world, health);
    const pickupBodies = pickupCandidates(bodies, npcIds, padIds, {
      npc: loaded.view.npcPickupProps !== false,
      client: loaded.view.clientPickupProps !== false,
    });
    const grants = pickupHost.take(pickupBodies, health, kit);
    for (const grant of grants) {
      releasePickupObstacle(loaded.world, loaded.view.aabbs, grant.id);
      const gone = encodeFrame(grant.gone);
      for (const clientId of engine.connected) {
        engine.session(clientId)?.socket.send(gone);
      }
      if (grant.kind === "key") sendInventory(grant.pawnId);
      if (!grant.loadout) continue;
      const loadout = encodeFrame(grant.loadout);
      for (const clientId of engine.connected) {
        if (engine.replicator.get(clientId)?.ownedEntity !== grant.pawnId) continue;
        engine.session(clientId)?.socket.send(loadout);
      }
    }
    grenades.tick();
    botSense.update(bodies);
    if (npcSeats.size === 0) botBrain?.update();
    botLabels.update();
  }, loaded.view.noclip === true, loaded.playerSpawns, holdNpcs, elevatorHost, wanderNav, telemetry, seed, (id) => blockedByFor(loaded.world, loaded.view, id));
  const propClips = startPropAnimation(loaded.view.props);
  const arenaJson = JSON.stringify({ ...loaded.view, propClips });

  function sendClient(clientId: number, frame: object): void {
    engine.session(clientId)?.socket.send(encodeFrame(frame));
  }

  function nextSnapId(clientId: number): string {
    snapSeq += 1;
    return `snap-${clientId}-${snapSeq}`;
  }

  function sendInventory(pawnId: number): void {
    // Keys survive respawn today. Death dropping keys is later, so this list is not cleared.
    const frame = encodeFrame({ t: "inventory", keys: pickupHost.getHeldItems(pawnId) });
    for (const clientId of engine.connected) {
      if (engine.replicator.get(clientId)?.ownedEntity !== pawnId) continue;
      engine.session(clientId)?.socket.send(frame);
    }
  }

  return {
    arenaJson,
    blockedBy: (id: number) => blockedByFor(loaded.world, loaded.view, id),
    sceneGraphJson,
    get sceneGraphHash() {
      return sceneGraphHash;
    },
    regionsJson,
    get regionsHash() {
      return regionsHash;
    },
    sceneGraphReady,
    botSense: { get: (id) => botSense.get(id), ids: () => botSense.ids() },
    telemetry,
    seed,
    attach(conn) {
      const denyTeleport = (clientId: number): void => {
        if (!teleportDenyLog.shouldLog(clientId, Date.now())) return;
        console.log(`[teleport] denied client=${clientId} sub=${conn.claims?.sub ?? ""}`);
      };
      const denyQaSnapshot = (clientId: number): void => {
        if (!qaSnapshotDenyLog.shouldLog(clientId, Date.now())) return;
        console.log(`[qaSnapshot] denied client=${clientId} sub=${conn.claims?.sub ?? ""}`);
      };
      const socket = socketFromConn(conn, refused, (clientId) => engine.disconnect(clientId), (sock, frame) => {
        const clientId = clientIdFor(engine, sock);
        if (clientId === undefined) return;
        if (isTeleportFrame(frame)) {
          const pawnId = engine.replicator.get(clientId)?.ownedEntity;
          if (pawnId === undefined || conn.claims?.scope.includes("teleport") !== true) {
            denyTeleport(clientId);
            return;
          }
          const landing = finiteTeleport(frame);
          if (!landing) {
            conn.send(encodeFrame({ t: "teleportResult", ok: false, reason: "invalid" }));
            return;
          }
          const reason = teleportBlockReason(loaded.world, loaded.view.bounds, pawnId, landing.x, landing.y, landing.z);
          if (reason) {
            conn.send(encodeFrame({ t: "teleportResult", ok: false, reason }));
            return;
          }
          held.drop(pawnId);
          const agent = loaded.agents.find((item) => item.id === pawnId);
          if (agent) agent.heading = landing.yaw;
          placePawn(loaded.world, pawnId, landing);
          // The wander tick enqueues its own setTransform from the store pose.
          // Commit first so that step starts at the landing instead of the old feet.
          loaded.world.commit(loaded.world.currentTick);
          conn.send(encodeFrame({ t: "teleportResult", ok: true }));
          return;
        }
        if (isQaSnapshotFrame(frame)) {
          if (conn.claims?.scope.includes("qa") !== true) {
            denyQaSnapshot(clientId);
            return;
          }
          const parsed = parseQaSnapshotAsk(frame);
          const id = (parsed.ok ? parsed.ask.id : parsed.id) ?? nextSnapId(clientId);
          if (!parsed.ok) {
            sendClient(clientId, { t: "snapshotResult", ok: false, id, reason: "invalid" });
            return;
          }
          if (snapStore.isBusy(clientId, id)) {
            sendClient(clientId, { t: "snapshotResult", ok: false, id, reason: "busy" });
            return;
          }
          const ask = parsed.ask;
          const capture = {
            t: "qaCapture" as const,
            id,
            ...(ask.lookFrom ? { lookFrom: ask.lookFrom } : {}),
            ...(ask.follow ? { follow: ask.follow } : {}),
            ...(ask.waitFrames !== undefined ? { waitFrames: ask.waitFrames } : {}),
          };
          const job: SnapJob = {
            id,
            requesterId: clientId,
            timer: setTimeout(() => {
              const current = snapStore.take(id);
              if (!current) return;
              sendClient(current.requesterId, { t: "snapshotResult", ok: false, id, reason: "noRenderer" });
            }, SNAP_TIMEOUT_MS),
          };
          snapStore.begin(job);
          const text = encodeFrame(capture);
          for (const otherId of engine.connected) {
            if (otherId === clientId) continue;
            engine.session(otherId)?.socket.send(text);
          }
          return;
        }
        if (isQaSnapshotDataFrame(frame)) {
          const data = readQaSnapshotData(frame);
          if (data) {
            const job = snapStore.take(data.id);
            if (job) {
              clearTimeout(job.timer);
              sendClient(job.requesterId, { t: "snapshotResult", ok: true, id: job.id, png: data.png });
            }
          }
          return;
        }
        const chosen = parseModelFrame(frame);
        if (chosen) {
          const pawnId = engine.replicator.get(clientId)?.ownedEntity;
          if (pawnId !== undefined) applyPawnModel(loaded.world, pawnId, chosen, loaded.view.modelChoices);
          return;
        }
        try {
          fire.onFrame(clientId, frame);
        } catch (err) {
          console.error("fire threw", err);
        }
        try {
          grenades.onFrame(clientId, frame);
        } catch (err) {
          console.error("grenade threw", err);
        }
        claimHost.onFrame(clientId, frame, conn.claims?.scope, engine.replicator.get(clientId)?.ownedEntity);
        msgHost.onFrame(clientId, frame, conn.claims?.scope, engine.replicator.get(clientId)?.ownedEntity);
        try {
          elevatorHost.onFrame(clientId, frame);
        } catch (err) {
          console.error("elevator threw", err);
        }
        try {
          if (doorHost.onFrame(clientId, frame) === false) {
            const pawnId = engine.replicator.get(clientId)?.ownedEntity;
            if (pawnId !== undefined) elevatorHost.onUse(pawnId);
          }
        } catch (err) {
          console.error("door threw", err);
        }
      }, (text) => attachPickupWelcome(text, conn.claims), () => pushPrivileged(conn));
      socket.onClose(() => {
        const clientId = clientIdFor(engine, socket);
        if (clientId !== undefined) {
          const record = engine.gateway.get(clientId);
          const pawnId = ownedForClient(engine, clientId);
          if (pawnId !== undefined) {
            const agent = loaded.agents.find((item) => item.id === pawnId);
            const npcSeat = agent !== undefined && agent.role !== "player";
            held.drop(pawnId);
            fire.forgetBot(pawnId);
            msgHost.drop(pawnId);
            grenades.drop(pawnId);
            if (npcSeat) {
              // The NPC is a host agent, not a player seat: its place, health,
              // loadout and claims survive the bot disconnect (the TTL expires
              // the claims) so the next instance rejoins the same actor.
              npcSeats.delete(pawnId);
            } else {
              despawnSeat(loaded.world, pawnId);
              claimHost.drop(pawnId);
              health.forget(pawnId);
              kit.forget(pawnId);
              reservedPads.delete(pawnId);
            }
          }
          seatInfo.delete(clientId);
          console.log(closeLine(clientId, pawnId, record?.connected === true, conn.closeEvent));
          doorHost.drop(clientId);
        }
      });
      engine.attach(socket);
    },
    stop() {
      for (const job of snapStore.clearAll()) clearTimeout(job.timer);
      teleportDenyLog.clear();
      qaSnapshotDenyLog.clear();
      stopLoop();
    },
  };
}

/**
 * socket From Conn.
 */
export function socketFromConn(
  conn: HostConn,
  refused: Set<number>,
  drop: (clientId: number) => void,
  onArena: (socket: TransportSocket, frame: unknown) => void,
  stamp: (text: string) => string,
  afterWelcome?: () => void,
): TransportSocket {
  const messages: Array<(text: string) => void> = [];
  const closes: Array<() => void> = [];
  let self: TransportSocket | undefined;
  const paths = createHostSocketPaths({
    writeWire(text) {
      if (!conn.isOpen()) return;
      const clientId = refusedWelcome(text, refused);
      if (clientId === undefined) {
        conn.send(stamp(text));
        if (afterWelcome && isWelcomeText(text)) afterWelcome();
        return;
      }
      refused.delete(clientId);
      conn.send(encodeFrame({ v: 1, type: "reject", reason: "no free pawn", code: "SERVER_FULL" }));
      drop(clientId);
    },
    onEngineText(text) {
      for (const handler of messages) handler(text);
    },
    onArenaFrame(frame) {
      if (self) onArena(self, frame);
    },
  });
  conn.onText((text) => {
    paths.deliverEncoded(text);
  });
  conn.onClose(() => {
    paths.close();
    for (const handler of closes) handler();
  });
  self = {
    send(text) {
      paths.sendEncoded(text);
    },
    close() {
      paths.close();
      conn.close();
    },
    onMessage(handler) {
      messages.push(handler);
    },
    onClose(handler) {
      closes.push(handler);
    },
  };
  return self;
}

function spectateHello(hello: object): boolean {
  return (hello as { spectate?: unknown }).spectate === true;
}

type SeatRequestRole = "bot" | "qa" | "player";

/** The seat fields the bot-client's hello adds to the wire `HelloMsg`. */
type SeatRequest = { seat?: number; team?: string; role?: SeatRequestRole; name?: string };

/**
 * Read the 492 seat/team/role/name hello fields.
 * @post Bad types are omitted rather than refused; the seat selection falls
 *       back to a free player seat.
 */
function parseSeatRequest(hello: object): SeatRequest {
  const rec = hello as { seat?: unknown; team?: unknown; role?: unknown; name?: unknown };
  const out: SeatRequest = {};
  if (typeof rec.seat === "number" && Number.isInteger(rec.seat) && rec.seat > 0) out.seat = rec.seat;
  if (typeof rec.team === "string" && rec.team.length > 0 && rec.team.length <= 64) out.team = rec.team;
  if (rec.role === "bot" || rec.role === "qa" || rec.role === "player") out.role = rec.role;
  if (typeof rec.name === "string" && rec.name.length > 0) out.name = rec.name.slice(0, 64);
  return out;
}

const SNAP_TIMEOUT_MS = 3_000;
const PNG_PREFIX = "data:image/png;base64,";
const PNG_MAX_CHARS = 4_000_000;
const SNAP_ID_MAX = 64;

type SnapVec = { x: number; y: number; z: number };

type SnapLook = { eye: SnapVec; target: SnapVec; fovDeg: number };

type SnapFollow = { entityId: number; back: number; up: number };

type SnapAsk = {
  id?: string;
  lookFrom?: SnapLook;
  follow?: SnapFollow;
  waitFrames?: number;
};

function isQaSnapshotFrame(frame: unknown): frame is { t: "qaSnapshot" } {
  return !!frame && typeof frame === "object" && !Array.isArray(frame) && (frame as { t?: unknown }).t === "qaSnapshot";
}

function isQaSnapshotDataFrame(frame: unknown): frame is { t: "qaSnapshotData" } {
  return !!frame && typeof frame === "object" && !Array.isArray(frame) && (frame as { t?: unknown }).t === "qaSnapshotData";
}

function parseQaSnapshotAsk(frame: { t: "qaSnapshot" }): { ok: true; ask: SnapAsk } | { ok: false; id?: string } {
  const rec = frame as { id?: unknown; lookFrom?: unknown; follow?: unknown; waitFrames?: unknown };
  let id: string | undefined;
  if (rec.id !== undefined) {
    if (typeof rec.id !== "string" || rec.id.length === 0 || rec.id.length > SNAP_ID_MAX) return { ok: false };
    id = rec.id;
  }
  let lookFrom: SnapLook | undefined;
  if (rec.lookFrom !== undefined) {
    const parsed = parseSnapLook(rec.lookFrom);
    if (!parsed) return { ok: false, id };
    lookFrom = parsed;
  }
  let follow: SnapFollow | undefined;
  if (rec.follow !== undefined) {
    const parsed = parseSnapFollow(rec.follow);
    if (!parsed) return { ok: false, id };
    follow = parsed;
  }
  let waitFrames: number | undefined;
  if (rec.waitFrames !== undefined) {
    if (typeof rec.waitFrames !== "number" || !Number.isInteger(rec.waitFrames)) return { ok: false, id };
    waitFrames = Math.min(30, Math.max(0, rec.waitFrames));
  }
  const ask: SnapAsk = {};
  if (id) ask.id = id;
  if (lookFrom) ask.lookFrom = lookFrom;
  if (follow) ask.follow = follow;
  if (waitFrames !== undefined) ask.waitFrames = waitFrames;
  return { ok: true, ask };
}

function parseSnapLook(value: unknown): SnapLook | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const rec = value as { eye?: unknown; target?: unknown; fovDeg?: unknown };
  const eye = parseSnapVec(rec.eye);
  const target = parseSnapVec(rec.target);
  if (!eye || !target) return undefined;
  if (rec.fovDeg === undefined) return { eye, target, fovDeg: 55 };
  if (typeof rec.fovDeg !== "number" || !Number.isFinite(rec.fovDeg)) return undefined;
  return { eye, target, fovDeg: rec.fovDeg };
}

function parseSnapFollow(value: unknown): SnapFollow | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const rec = value as { entityId?: unknown; back?: unknown; up?: unknown };
  if (typeof rec.entityId !== "number" || !Number.isInteger(rec.entityId)) return undefined;
  let back = 3;
  let up = 1.6;
  if (rec.back !== undefined) {
    if (typeof rec.back !== "number" || !Number.isFinite(rec.back)) return undefined;
    back = rec.back;
  }
  if (rec.up !== undefined) {
    if (typeof rec.up !== "number" || !Number.isFinite(rec.up)) return undefined;
    up = rec.up;
  }
  return { entityId: rec.entityId, back, up };
}

function parseSnapVec(value: unknown): SnapVec | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const rec = value as { x?: unknown; y?: unknown; z?: unknown };
  if (typeof rec.x !== "number" || typeof rec.y !== "number" || typeof rec.z !== "number") return undefined;
  if (!Number.isFinite(rec.x) || !Number.isFinite(rec.y) || !Number.isFinite(rec.z)) return undefined;
  return { x: rec.x, y: rec.y, z: rec.z };
}

function readQaSnapshotData(frame: { t: "qaSnapshotData" }): { id: string; png: string } | undefined {
  const rec = frame as { id?: unknown; png?: unknown };
  if (typeof rec.id !== "string" || rec.id.length === 0) return undefined;
  if (typeof rec.png !== "string" || !rec.png.startsWith(PNG_PREFIX) || rec.png.length > PNG_MAX_CHARS) return undefined;
  return { id: rec.id, png: rec.png };
}

function isTeleportFrame(frame: unknown): frame is { t: "teleport" } {
  return !!frame && typeof frame === "object" && !Array.isArray(frame) && (frame as { t?: unknown }).t === "teleport";
}

function finiteTeleport(frame: { t: "teleport" }): { x: number; y: number; z: number; yaw: number } | undefined {
  const rec = frame as { x?: unknown; y?: unknown; z?: unknown; yaw?: unknown };
  if (typeof rec.x !== "number" || typeof rec.y !== "number" || typeof rec.z !== "number" || typeof rec.yaw !== "number") {
    return undefined;
  }
  if (!Number.isFinite(rec.x) || !Number.isFinite(rec.y) || !Number.isFinite(rec.z) || !Number.isFinite(rec.yaw)) {
    return undefined;
  }
  return { x: rec.x, y: rec.y, z: rec.z, yaw: rec.yaw };
}

function clientIdFor(engine: EngineWsServer, socket: TransportSocket): number | undefined {
  for (const clientId of engine.connected) {
    if (engine.session(clientId)?.socket === socket) return clientId;
  }
  return undefined;
}

/**
 * Cheap pre-check before parsing an outbound frame.
 * @why Every frame on this path is produced by JSON.stringify (encodeFrame), so
 *      a welcome always contains this exact token. False positives fall through
 *      to the full parse; there are no false negatives for stringify output.
 */
export function mayBeWelcome(text: string): boolean {
  return text.includes('"type":"welcome"');
}

function isWelcomeText(text: string): boolean {
  if (!mayBeWelcome(text)) return false;
  try {
    const frame = JSON.parse(text) as { type?: unknown };
    return !!frame && typeof frame === "object" && frame.type === "welcome";
  } catch {
    return false;
  }
}

function refusedWelcome(text: string, refused: Set<number>): number | undefined {
  if (refused.size === 0 || !mayBeWelcome(text)) return undefined;
  try {
    const frame = decodeFrame(text) as { type?: string; clientId?: number };
    if (frame.type === "welcome" && typeof frame.clientId === "number" && refused.has(frame.clientId)) return frame.clientId;
  } catch {
    return undefined;
  }
  return undefined;
}
