/**
 * Headless arena client. The access JWT goes in hello `auth`.
 * Reconnect uses welcome `reconnectToken` as `token`. No WebSocket subprotocol.
 * This file does not import `ws` or Node builtins. The CLI injects `openSocket`.
 */
// ARCHITECTURE: The headless bot connection: hello/welcome, snapshot frames, reconnect, and the public BotSession.
// Wiring: connectBot from the CLI and live tests; it composes BotWorld, BotInput, and the claim and message senders.
// Order: fetch /arena.json, open the socket and hello (the 492 seat/team/role/name), then the welcome sets ownedId; the session getters read the live world.
// Invariants: the seat getter is the owned id once welcomed (else the requested seat); team/role prefer the host's live/welcome facts; the WS/player path is unchanged when seat/team/role are absent.
import { EngineClient } from "conveyor-engine-client";
import { parseArenaFrame, parseWelcomeExtras } from "../../../src/shared/bot-protocol.js";
import type { BlockedBy } from "../../../src/shared/arena-view.js";
import { asSnapshot, revive } from "../../../src/shared/wire.js";
import { createBotInput, type BotInput } from "./input.js";
import type { SocketLike } from "./socket.js";
import { createBotWorld, type BotWorld, type WorldView } from "./world.js";

/**
 * Hello auth failed with 4401 (bad/missing token) or 4403 (scope/role refused).
 */
export class BotAuthRejected extends Error {
  readonly code: 4401 | 4403;
  readonly reason: string;

  constructor(code: 4401 | 4403, reason: string) {
    super(`${code} ${reason}`.trim());
    this.name = "BotAuthRejected";
    this.code = code;
    this.reason = reason;
  }
}

/**
 * The host refused the seat with a non-auth code (for example SERVER_FULL).
 */
export class BotRejected extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = "BotRejected";
    this.code = code;
  }
}

/** Ack coalescing window: one ack per 50 ms, carrying the highest seq (190). */
const ACK_COALESCE_MS = 50;

/**
 * Coalesce acks to one send per `tickMs` window, carrying the highest seq.
 * @why The host's ack is monotonic (`max(lastAckSeq)`), so intermediate acks
 *      carry no information. Acking every snapshot made an event-loop block (a
 *      plan, a cover scan) flush one ack per buffered snapshot in a single host
 *      tick and cross the transport's 16 frames/tick limit (`input-rate`); 3
 *      seats on one loop crossed it together (190).
 * @invariant One send per window, carrying the highest pending seq; a
 *            non-positive or non-finite seq never sends.
 *            (test: ack_coalescer_one_send_per_window_highest_seq)
 */
export function createAckCoalescer(send: (seq: number) => void, tickMs: number): (seq: number) => void {
  let pending = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = (): void => {
    timer = undefined;
    const seq = pending;
    pending = 0;
    if (seq > 0) send(seq);
  };
  return (seq: number): void => {
    if (Number.isFinite(seq) && seq > pending) pending = seq;
    if (timer === undefined) timer = setTimeout(flush, tickMs);
  };
}

/**
 * How to open one bot session: URL, token, name, optional socket factory,
 * preloaded scene graph/regions, and log hook.
 */
export type ConnectBotOptions = {
  url: string;
  /** Access JWT. Sent as hello `auth`. Empty omits the field (the host closes 4401). */
  token: string;
  name: string;
  /** Mint role. Compared with welcome `role` when both are set; also sent in the hello as the host seat role (the 493 host reads it). */
  role?: "bot" | "qa" | "player";
  /** The host agent/seat id to request (the 493 host's NPC seat mapping; the WS/player seat ignores it until then). */
  seat?: number;
  /** The team for the host NPC seat; sent in the hello (the 493 host maps it; undefined keeps the host's own team). */
  team?: string;
  model?: string;
  /** Recorded for the caller. Admission stays the JWT scope. */
  spectate?: boolean;
  openSocket?: (url: string) => SocketLike;
  /** `auto` keeps the old retry loop; the default `abort` stops after a close. */
  reconnect?: "auto" | "abort";
  /** Parsed scene-graph file. A later `sceneGraph` frame replaces it. */
  sceneGraph?: unknown;
  /** Parsed regions file. A later `regions` frame replaces it. */
  regions?: unknown;
  onLog?: (line: string) => void;
};

/**
 * A live bot seat: world view, input frames, claim and message senders, and close().
 */
export type BotSession = {
  world: BotWorld;
  input: BotInput;
  claims: {
    acquire(key: string, ttlMs: number): void;
    release(key: string): void;
  };
  messages: { say(text: string, to?: number): boolean };
  spectate: boolean;
  /** The host seat/agent this session owns (the owned entity once welcomed; else the requested seat). */
  readonly seat: number | undefined;
  /** The team of the owned seat (the host's players frame; else the requested team). */
  readonly team: string | undefined;
  /** The seat role (the welcome role; else the requested mint role). */
  readonly role: string | undefined;
  /**
   * The kernel client's metrics, read-only: `processedInput` is the snapshot's
   * `lastProcessedInput` (the host's admitted seq for this client), `snapshots`
   * how many snapshots this session has applied, `stale` how many arrived at or
   * below the last applied seq (a stale flood means frames arrive but never
   * advance), `frames` every message frame the socket delivered (snapshot or
   * arena text), so "nothing arrives" and "frames arrive but are dropped" differ.
   */
  net: { processedInput(): number; snapshots(): number; stale(): number; frames(): number };
  /** The host's live per-tick collision blocker for the owned pawn (the 435 snapshot field). */
  blockedBy?: BlockedBy;
  /** The connect-time welcome blocker (the 431/432 field), kept distinct from the live field. */
  welcomeBlockedBy?: BlockedBy;
  close(): void;
};

type ArenaHelloView = WorldView & {
  world: string;
  bundleId: string;
  authoritativeHash: string;
  modelChoices?: string[];
};

const WELCOME_MS = 8_000;
const BACKOFF_START_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;

/**
 * Open and welcome one bot session.
 * @post The returned session owns a pawn; the caller must close it. By default a
 *       close aborts the session (`reconnect: "abort"`); `"auto"` keeps retrying.
 */
export async function connectBot(o: ConnectBotOptions): Promise<BotSession> {
  const http = httpOf(o.url);
  const res = await fetch(new URL("/arena.json", http));
  if (!res.ok) throw new Error(`arena.json ${res.status}`);
  const view = (await res.json()) as ArenaHelloView;
  if (!view.world || !view.bundleId || !view.authoritativeHash) {
    throw new Error("arena.json missing world / bundleId / authoritativeHash");
  }
  const world = createBotWorld(view);
  if (o.sceneGraph !== undefined) {
    const reason = world.loadSceneGraph(o.sceneGraph);
    if (reason) o.onLog?.(`scene graph: ${reason}`);
  }
  if (o.regions !== undefined) {
    const reason = world.loadRegions(o.regions);
    if (reason) o.onLog?.(`regions: ${reason}`);
  }

  const open = o.openSocket ?? defaultOpen;
  const wsUrl = wsOf(o.url);
  const model = o.model ?? view.modelChoices?.[0];
  const client = new EngineClient(1, { delayMs: 80, extraMs: 0, predictOwned: false });
  let reconnectToken: string | undefined;
  let ownedId: number | undefined;
  let blockedBy: BlockedBy | undefined;
  let welcomeBlockedBy: BlockedBy | undefined;
  let current: SocketLike | undefined;
  let stopped = false;
  let ready = false;
  let frames = 0;
  let cancelSleep: (() => void) | undefined;

  const claims = {
    acquire(key: string, ttlMs: number): void {
      const ws = current;
      if (!ws || ws.readyState !== 1 || ownedId === undefined) return;
      ws.send(JSON.stringify({ v: 1, t: "claim", key, ttlMs }));
    },
    release(key: string): void {
      const ws = current;
      if (!ws || ws.readyState !== 1 || ownedId === undefined) return;
      ws.send(JSON.stringify({ v: 1, t: "release", key }));
    },
  };
  const messages = {
    say(text: string, to = 0): boolean {
      const ws = current;
      const body = text.trim();
      if (!ws || ws.readyState !== 1 || ownedId === undefined) return false;
      if (body.length === 0 || body.length > 256 || !Number.isInteger(to) || to < 0) return false;
      ws.send(JSON.stringify({ v: 1, t: "msg", to, text: body }));
      return true;
    },
  };
  const input = createBotInput({
    send(text) {
      const ws = current;
      if (!ws || ws.readyState !== 1) return false;
      ws.send(text);
      return true;
    },
    ownedId() {
      return ownedId;
    },
  });

  let resolveReady!: () => void;
  let rejectReady!: (err: unknown) => void;
  const readyPromise = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const noteWelcome = (msg: Record<string, unknown>): void => {
    const token = typeof msg.reconnectToken === "string" ? msg.reconnectToken : undefined;
    if (token) reconnectToken = token;
    const extras = parseWelcomeExtras(msg);
    if (extras) world.applyWelcome(extras);
    const blocker = msg.blockedBy;
    if (blocker && typeof blocker === "object" && !Array.isArray(blocker)) welcomeBlockedBy = blocker as BlockedBy;
    const owned = Number(msg.ownedEntityId);
    const clientId = Number(msg.clientId) || 1;
    if (ownedId === undefined && Number.isFinite(owned)) {
      ownedId = owned;
      world.noteOwned(owned);
      client.connect(owned, clientId);
      input.resetSeq();
    }
    if (extras?.hp !== undefined && Number.isFinite(owned) && owned > 0) {
      world.applyHealth({ entity: owned, hp: extras.hp, dead: extras.dead === true });
    }
    if (o.role && extras?.role && extras.role !== o.role) {
      o.onLog?.(`welcome role ${extras.role} != ${o.role}`);
    }
    if (!ready) {
      ready = true;
      resolveReady();
    }
  };

  const startSocket = (): Promise<void> => new Promise((resolve, reject) => {
    const ws = open(wsUrl);
    current = ws;
    let gotWelcome = false;
    let settled = false;
    const timer = setTimeout(() => {
      fail(new Error("no welcome"));
      try {
        ws.close();
      } catch {
        // already closing
      }
    }, WELCOME_MS);
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    let lastSeq = 0;
    const queueAck = createAckCoalescer((seq) => {
      if (ws.readyState === 1) ws.send(JSON.stringify({ v: 1, type: "ack", snapshotSeq: seq }));
    }, ACK_COALESCE_MS);

    ws.addEventListener("open", () => {
      ws.send(JSON.stringify(helloFrame(view, o, reconnectToken, model)));
    });
    ws.addEventListener("error", (ev) => {
      // The close event carries 4401 / 4403. An error with no close still hits the timer.
      const e = ev as unknown as { message?: unknown; error?: { message?: unknown } };
      const msg = typeof e.message === "string" ? e.message : typeof e.error?.message === "string" ? e.error.message : "unknown";
      o.onLog?.(`socket error ${msg}`);
    });
    ws.addEventListener("close", (ev) => {
      // Task 161: log every close before any early return, so a suppressed close
      // is still evidence. The control flow below is unchanged.
      const logged = closeInfo(ev);
      o.onLog?.(`close code=${logged.code ?? "none"} reason=${logged.reason || "-"} rs=${ws.readyState} welcome=${gotWelcome ? 1 : 0} current=${ws === current ? 1 : 0}`);
      if (ws !== current && current !== undefined) return;
      if (gotWelcome) {
        finish();
        return;
      }
      const info = closeInfo(ev);
      if (info.code === 4401 || info.code === 4403) fail(new BotAuthRejected(info.code, info.reason));
      else fail(new Error(`socket closed ${info.code ?? ""} ${info.reason}`.trim()));
    });
    ws.addEventListener("message", (ev) => {
      if (ws !== current) return;
      frames += 1;
      const text = frameText(ev.data);
      let msg: Record<string, unknown>;
      try {
        msg = revive(JSON.parse(text)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (typeof msg.t === "string") {
        applyArenaText(world, text, o.onLog);
        return;
      }
      if (msg.type === "welcome") {
        gotWelcome = true;
        clearTimeout(timer);
        noteWelcome(msg);
        return;
      }
      if (msg.type === "reject" || msg.type === "error") {
        const code = typeof msg.code === "string" && msg.code.length > 0 ? msg.code : String(msg.reason ?? msg.type);
        fail(new BotRejected(code));
        try {
          ws.close();
        } catch {
          // already closing
        }
        return;
      }
      if (msg.type !== "snapshot" || !msg.envelope || typeof msg.envelope !== "object") return;
      try {
        const snap = asSnapshot(msg.envelope as Record<string, unknown>);
        if (snap.kind !== "full" && lastSeq > 0 && snap.seq > lastSeq + 1 && ws.readyState === 1) {
          ws.send(JSON.stringify({ v: 1, type: "resync" }));
        }
        lastSeq = Number.isFinite(snap.seq) ? snap.seq : lastSeq;
        // 436: the live per-tick blocker (the 435 snapshot envelope field); absent when free.
        const liveBlocked = (snap as { blockedBy?: BlockedBy }).blockedBy;
        blockedBy = liveBlocked && typeof liveBlocked === "object" ? liveBlocked : undefined;
        client.applySnapshot(snap);
        world.applySnapshot(snap);
        queueAck(Number.isFinite(snap.seq) ? snap.seq : lastSeq);
      } catch {
        if (ws.readyState === 1) ws.send(JSON.stringify({ v: 1, type: "resync" }));
      }
    });
  });

  const sleep = (ms: number): Promise<void> => new Promise((resolve) => {
    const timer = setTimeout(() => {
      cancelSleep = undefined;
      resolve();
    }, ms);
    cancelSleep = () => {
      clearTimeout(timer);
      cancelSleep = undefined;
      resolve();
    };
  });

  void (async () => {
    let backoff = BACKOFF_START_MS;
    while (!stopped) {
      try {
        await startSocket();
      } catch (err) {
        if (!ready) {
          rejectReady(err);
          return;
        }
        if (stopped) return;
        if (err instanceof BotAuthRejected || err instanceof BotRejected) return;
        o.onLog?.(`connection lost: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (stopped) return;
      if ((o.reconnect ?? "abort") !== "auto") {
        o.onLog?.("session abort");
        stopped = true;
        return;
      }
      o.onLog?.(`reconnect in ${backoff / 1000}s`);
      await sleep(backoff);
      backoff = Math.min(BACKOFF_MAX_MS, backoff * 2);
    }
  })();

  try {
    await readyPromise;
  } catch (err) {
    stopped = true;
    cancelSleep?.();
    try {
      current?.close();
    } catch {
      // already closing
    }
    throw err;
  }

  return {
    world,
    input,
    claims,
    messages,
    spectate: o.spectate === true,
    get seat() {
      return ownedId ?? o.seat;
    },
    get team() {
      const seat = ownedId ?? o.seat;
      return (seat !== undefined ? world.teamOf(seat) : undefined) ?? o.team;
    },
    get role() {
      return world.role() ?? o.role;
    },
    net: {
      processedInput: () => client.metrics.lastAckInput,
      snapshots: () => client.metrics.snapshotReceive,
      stale: () => client.metrics.staleSnapshots,
      frames: () => frames,
    },
    // The 441 live-read fix: the fields must be getters. Returning the local
    // `blockedBy`/`welcomeBlockedBy` by value copies the connect-time value, so
    // the snapshot handler's later updates never reach the session (the 436/
    // 438/441 `-` with the host's field present).
    get blockedBy() {
      return blockedBy;
    },
    get welcomeBlockedBy() {
      return welcomeBlockedBy;
    },
    close() {
      stopped = true;
      cancelSleep?.();
      const ws = current;
      if (!ws) return;
      if (ws.readyState === 0 || ws.readyState === 1) ws.close();
    },
  };
}

/** Same fields as `connectLive` in `src/client/net.ts`, plus optional `name`. */
function helloFrame(
  view: ArenaHelloView,
  o: ConnectBotOptions,
  token: string | undefined,
  model: string | undefined,
): Record<string, unknown> {
  return {
    v: 1,
    type: "hello",
    protocol: 1,
    world: view.world,
    bundleId: view.bundleId,
    authoritativeHash: view.authoritativeHash,
    token,
    auth: o.token.length > 0 ? o.token : undefined,
    ...(typeof model === "string" && model.length > 0 ? { model } : {}),
    ...(o.name.length > 0 ? { name: o.name } : {}),
    ...(o.seat !== undefined ? { seat: o.seat } : {}),
    ...(o.team !== undefined && o.team.length > 0 ? { team: o.team } : {}),
    ...(o.role !== undefined ? { role: o.role } : {}),
  };
}

function applyArenaText(world: BotWorld, text: string, onLog?: (line: string) => void): void {
  const frame = parseArenaFrame(text);
  if (!frame) return;
  if (frame.t === "inventory") world.applyInventory(frame.keys);
  else if (frame.t === "claims") world.applyClaims(frame.rows);
  else if (frame.t === "msg") world.applyMessages(frame.rows);
  else if (frame.t === "players") world.applyPlayers(frame.ids, frame.teams);
  else if (frame.t === "pickup") world.applyPickupGone(frame.id);
  else if (frame.t === "door") world.applyDoor(frame);
  else if (frame.t === "elevator") {
    world.applyElevator({ id: frame.id, y: frame.y, doorsOpen: frame.doorsOpen, stop: frame.stop });
  } else if (frame.t === "health") world.applyHealth(frame);
  else if (frame.t === "grenade") world.applyGrenade(frame);
  else if (frame.t === "loadout") world.applyLoadout(frame);
  else if (frame.t === "laser") world.applyLaser(frame);
  else if (frame.t === "sceneGraph") {
    const reason = world.loadSceneGraph(frame.graph, frame.hash);
    if (reason) onLog?.(`scene graph: ${reason}`);
  } else if (frame.t === "regions") {
    const reason = world.loadRegions(frame.regions, frame.hash);
    if (reason) onLog?.(`regions: ${reason}`);
  }
}

function frameText(data: unknown): string {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data as Uint8Array);
  return String(data);
}

function closeInfo(ev: { code?: number; reason?: unknown }): { code?: number; reason: string } {
  return {
    code: typeof ev.code === "number" ? ev.code : undefined,
    reason: reasonText(ev.reason),
  };
}

function reasonText(reason: unknown): string {
  if (typeof reason === "string") return reason;
  if (reason instanceof Uint8Array) return new TextDecoder().decode(reason);
  return "";
}

/**
 * HTTP URL for `/arena.json`, with the WebSocket scheme mapped to http(s).
 */
export function httpOf(url: string): URL {
  const parsed = new URL(url);
  if (parsed.protocol === "ws:") parsed.protocol = "http:";
  else if (parsed.protocol === "wss:") parsed.protocol = "https:";
  else if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error(`bad url: ${url}`);
  return parsed;
}

/**
 * WebSocket URL for hello, with http(s) mapped to ws(s).
 */
export function wsOf(url: string): string {
  const parsed = new URL(url);
  if (parsed.protocol === "http:") parsed.protocol = "ws:";
  else if (parsed.protocol === "https:") parsed.protocol = "wss:";
  else if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") throw new Error(`bad url: ${url}`);
  return parsed.toString();
}

function defaultOpen(url: string): SocketLike {
  const Ctor = (globalThis as { WebSocket?: new (url: string) => SocketLike }).WebSocket;
  if (!Ctor) throw new Error("pass openSocket");
  return new Ctor(url);
}
