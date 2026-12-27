import assert from "node:assert/strict";
import test from "node:test";
import { availableProps, createCommandHost, teamAssignedCrate } from "../packages/bot-client/src/commands.ts";
import type { BotSession } from "../packages/bot-client/src/connection.ts";
import type { SceneGraph } from "../src/shared/scene-graph.ts";

type Crate = { id: string; kind?: string; minX: number; maxX: number; minZ: number; maxZ: number; minY?: number; maxY?: number };
type Pawn = { id: number; x: number; y: number; z: number; yaw: number };

/** The room's place is far outside the walkable "outside" test point (0,0). */
const ROOM = { minX: 100, maxX: 110, minZ: 100, maxZ: 110 };
const inRoom = (p: { x: number; z: number }): boolean =>
  p.x >= ROOM.minX && p.x <= ROOM.maxX && p.z >= ROOM.minZ && p.z <= ROOM.maxZ;

const placeOf = (p: { x: number; y: number; z: number }): { id: string; kind: string } =>
  inRoom(p) ? { id: "room", kind: "room" } : { id: "outside", kind: "outside" };

/** Outside + a locked room behind one door: the strict route to the room is Infinity. */
function lockedRoomGraph(open = false): SceneGraph {
  const places = [
    {
      id: "outside",
      kind: "outside" as const,
      y: 0,
      polygon: [[-100, -100], [200, -100], [200, 200], [-100, 200]],
      bounds: { minX: -100, maxX: 200, minZ: -100, maxZ: 200 },
    },
    {
      id: "room",
      kind: "room" as const,
      y: 0,
      polygon: [[ROOM.minX, ROOM.minZ], [ROOM.maxX, ROOM.minZ], [ROOM.maxX, ROOM.maxZ], [ROOM.minX, ROOM.maxZ]],
      bounds: { ...ROOM },
    },
  ];
  const portals = [{
    id: "room-door",
    kind: "door" as const,
    a: "outside",
    b: "room",
    door: "room-door",
    locked: !open,
    key: "key-1",
    at: { a: [95, 0, 105] as [number, number, number], b: [100, 0, 105] as [number, number, number] },
    width: 1,
    cost: 0,
  }];
  return {
    formatVersion: 1,
    units: "meters",
    places,
    portals,
    placeById: new Map(places.map((place) => [place.id, place])),
    portalsOf: new Map(),
    shafts: [],
    skip: new Set(),
  } as unknown as SceneGraph;
}

const ROOM_CRATE: Crate = { id: "crate-room", kind: "ammo", minX: 104.5, maxX: 105.5, minZ: 104.5, maxZ: 105.5, minY: 0.5, maxY: 1.5 };
const OUT_CRATE: Crate = { id: "crate-out", kind: "ammo", minX: 9.5, maxX: 10.5, minZ: -0.5, maxZ: 0.5, minY: 0.5, maxY: 1.5 };

type WorldOpts = {
  self?: Pawn;
  mates?: Pawn[];
  team?: Record<number, string>;
  crates?: Crate[];
  sceneGraph?: SceneGraph;
  doors?: Array<{ id: string; open: boolean; locked: boolean }>;
  keys?: string[];
  ammo?: number;
};

function worldFor(opts: WorldOpts = {}): BotSession["world"] {
  const self = opts.self ?? { id: 9, x: 0, y: 0, z: 0, yaw: 0 };
  const crates = opts.crates ?? [];
  const doors = opts.doors ?? [];
  return {
    self: () => self,
    weapon: () => "laser",
    ammo: () => opts.ammo ?? 0,
    health: () => ({ hp: 100, dead: false }),
    healthOf: () => ({ hp: 100, dead: false }),
    pickups: () => crates.map((crate) => crate.id),
    pickupPlacements: () => crates,
    placeOf,
    playerIds: () => new Set([self.id, ...(opts.mates ?? []).map((mate) => mate.id)]),
    teamOf: (id: number) => opts.team?.[id],
    others: () => opts.mates ?? [],
    doors: () => doors,
    doorBody: () => undefined,
    keys: () => opts.keys ?? [],
    spatialDag: () => undefined,
      sceneGraph: () => opts.sceneGraph,
      sceneGraphHash: () => "fake",
    scope: () => [],
    aabbs: [],
    pawnRadius: 0.45,
    pawnHeight: 1.8,
    cabs: () => [],
    claims: () => new Map(),
    claimsSupported: () => false,
  } as unknown as BotSession["world"];
}

function sessionFor(world: BotSession["world"]): BotSession {
  return {
    world,
    input: { sendInput() {}, use: () => false, fire: () => false, grenade: () => false, resetSeq() {}, callElevator() {} },
    claims: { acquire() {}, release() {} },
    messages: { say: () => true },
    spectate: false,
    net: { processedInput: () => 0, snapshots: () => 0, stale: () => 0, frames: () => 0 },
    close() {},
  } as unknown as BotSession;
}

test("availableProps_ranks_a_locked_places_crate_last", () => {
  const lines: string[] = [];
  const rows = availableProps(
    worldFor({ crates: [ROOM_CRATE, OUT_CRATE], sceneGraph: lockedRoomGraph(), doors: [{ id: "room-door", open: false, locked: true }] }),
    "ammo",
    (line) => lines.push(line),
  );
  assert.deepEqual(rows.map((row) => row.item.id), ["crate-out", "crate-room"]);
  const room = rows.find((row) => row.item.id === "crate-room")!;
  assert.equal(room.route, Infinity);
  assert.equal(room.samePlace, false);
  assert.ok(lines.some((line) => line.includes("crate=crate-room") && line.includes("route=inf")), lines.join("\n"));
  assert.ok(lines.some((line) => line.includes("crate=crate-out") && line.includes("route=0.0")), lines.join("\n"));
});

test("availableProps_falls_back_to_the_xz_order_without_a_graph", () => {
  const near: Crate = { id: "crate-near", kind: "ammo", minX: 5.5, maxX: 6.5, minZ: -0.5, maxZ: 0.5 };
  const far: Crate = { id: "crate-far", kind: "ammo", minX: 19.5, maxX: 20.5, minZ: -0.5, maxZ: 0.5 };
  const lines: string[] = [];
  const rows = availableProps(worldFor({ crates: [far, near] }), "ammo", (line) => lines.push(line));
  assert.deepEqual(rows.map((row) => row.item.id), ["crate-near", "crate-far"]);
  assert.ok(rows.every((row) => row.route === Infinity), "a graph-absent scan must fall back to XZ");
});

test("teamAssignedCrate_gives_each_seat_its_kth_crate", () => {
  const crates: Crate[] = [
    { id: "crate-1", kind: "ammo", minX: 9.5, maxX: 10.5, minZ: -0.5, maxZ: 0.5 },
    { id: "crate-2", kind: "ammo", minX: 19.5, maxX: 20.5, minZ: -0.5, maxZ: 0.5 },
    { id: "crate-3", kind: "ammo", minX: 29.5, maxX: 30.5, minZ: -0.5, maxZ: 0.5 },
  ];
  const poses: Record<number, Pawn> = {
    9: { id: 9, x: 0, y: 0, z: 0, yaw: 0 },
    10: { id: 10, x: 2, y: 0, z: 0, yaw: 0 },
    11: { id: 11, x: 4, y: 0, z: 0, yaw: 0 },
  };
  const team = { 9: "a", 10: "a", 11: "a" };
  const avail = new Set(crates.map((crate) => crate.id));
  const picks = [9, 10, 11].map((id) => teamAssignedCrate(
    worldFor({ self: poses[id], mates: [9, 10, 11].filter((other) => other !== id).map((other) => poses[other]!), team, crates }),
    avail,
  ));
  assert.deepEqual(picks, ["crate-1", "crate-2", "crate-3"]);
});

test("rearm_is_already_loaded_with_ammo", async () => {
  const host = createCommandHost({ session: sessionFor(worldFor({ ammo: 30, crates: [OUT_CRATE] })), log: () => {} });
  const result = await host.dispatch({ id: "r1", name: "rearm" });
  assert.deepEqual(result, { ok: true, code: 0, note: "already-loaded", data: { ammo: 30 } });
});

test("rearm_runs_the_reload_cycle", { timeout: 10_000 }, async () => {
  const logs: string[] = [];
  const host = createCommandHost({ session: sessionFor(worldFor({ ammo: 0, crates: [OUT_CRATE] })), log: (line) => logs.push(line) });
  const result = await host.dispatch({ id: "r2", name: "rearm" });
  assert.equal(result.ok, false);
  assert.equal(result.code, 2);
  assert.equal(result.why, "no-plan:unknown");
  assert.ok(logs.some((line) => line.startsWith("RELOAD start ammo=0 crate=crate-out@outside")), logs.join("\n"));
  assert.ok(logs.some((line) => line.startsWith("RELOAD fail") && line.includes("delta=0")), `the 475 delta is missing\n${logs.join("\n")}`);
  assert.ok(!logs.some((line) => line.includes("rearm plan")), `the old hasAmmo mission ran\n${logs.join("\n")}`);
});

test("rearm_starts_with_the_untried_team_assignment_before_the_local_pool", { timeout: 10_000 }, async () => {
  const logs: string[] = [];
  const host = createCommandHost({
    session: sessionFor(worldFor({
      self: { id: 9, x: 105, y: 0, z: 105, yaw: 0 },
      team: { 9: "a" },
      crates: [ROOM_CRATE, OUT_CRATE],
      sceneGraph: lockedRoomGraph(),
      doors: [{ id: "room-door", open: false, locked: true }],
    })),
    log: (line) => logs.push(line),
  });
  await host.dispatch({ id: "r3", name: "rearm" }, { claim: "advisory" });
  assert.ok(logs.some((line) => line.startsWith("ASSIGN seat=9 crate=crate-out")), logs.join("\n"));
  const first = logs.find((line) => line.startsWith("RELOAD start"));
  assert.ok(first?.includes("crate=crate-out@outside"), `the 284 assignment did not lead the first reload\n${logs.join("\n")}`);
});

test("reload_accepts_a_host_ammo_gain_as_done", { timeout: 10_000 }, async () => {
  const logs: string[] = [];
  const opts: WorldOpts = { self: { id: 9, x: 0, y: 0, z: 0, yaw: 0 }, crates: [OUT_CRATE], ammo: 0 };
  const session = sessionFor(worldFor(opts));
  // The fake host takes the ammo during the mission; the mission itself still
  // returns code 2 (the F1 pickup step), which the 474 accepts as the gain.
  session.input.sendInput = () => {
    if ((opts.ammo ?? 0) === 0) opts.ammo = 30;
  };
  const host = createCommandHost({ session, log: (line) => logs.push(line) });
  const result = await host.dispatch({ id: "r4", name: "rearm" });
  assert.ok(
    logs.some((line) => /^RELOAD done .*ammo=30 .*code=2 .*delta=30/.test(line)),
    `the host ammo gain was not accepted as done\n${logs.join("\n")}`,
  );
  assert.ok(result.ok, `the reload did not complete on the ammo gain: ${JSON.stringify(result)}`);
});
