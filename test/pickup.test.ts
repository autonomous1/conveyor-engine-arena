import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { allowKtx2 } from "./ktx2-stub.ts";
import { createAabbDebug } from "../src/client/aabb-debug.ts";
import { createPlacementVisibility } from "../src/client/placements.ts";
import { createViewModel, mountWeaponMesh } from "../src/client/viewmodel.ts";
import { compileGame, GameManifestError, type CompileSources } from "../dist/server/game-manifest.js";
import { loadInstalledGame, projectRoot, readManifestSources } from "../dist/server/load-game.js";
import { startArenaServer } from "../dist/server/main.js";
import { pickupCandidates, releasePickupObstacle } from "../dist/server/pickups.js";
import { loadArena } from "../dist/server/world-loader.js";
import { useFrame } from "../src/shared/doors.ts";
import { createPawnHealth, MAX_HP } from "../src/shared/health.ts";
import { createBotWorld } from "../packages/bot-client/src/world.ts";
import type { BotSession } from "../packages/bot-client/src/connection.ts";
import { planPointDag } from "../packages/bot-client/src/nav/move.ts";
import { planRoute, type Gate } from "../src/shared/nav/route.ts";
import { placeAt, type SceneGraph, type ScenePortal } from "../src/shared/scene-graph.ts";
import {
  AMMO_PICKUP,
  capsuleOverlapsAabb,
  createPawnKit,
  createPickupHost,
  dropPickupAabb,
  HEALTH_PICKUP,
  parsePickup,
  parsePickupSet,
  type PawnBody,
  type PickupPlacement,
} from "../src/shared/pickups.ts";

const WEAPON_BOX = {
  minX: -5.856956,
  maxX: -4.767261,
  minY: 0.980549,
  maxY: 1.442022,
  minZ: 2.000778,
  maxZ: 2.160477,
};

function rootDir(): string {
  return projectRoot();
}

function document(): Record<string, unknown> {
  return JSON.parse(readFileSync(`${rootDir()}/web/game/arena.game.json`, "utf8")) as Record<string, unknown>;
}

function filesFromDisk(): Map<string, Uint8Array> {
  const doc = document() as { assets?: Array<{ uri?: unknown }> };
  const out = new Map<string, Uint8Array>();
  for (const asset of doc.assets ?? []) {
    if (typeof asset.uri !== "string") continue;
    // An optional audio file the user has not supplied yet is absent; compile reports any required one.
    if (!existsSync(`${rootDir()}/web${asset.uri}`)) continue;
    out.set(asset.uri, new Uint8Array(readFileSync(`${rootDir()}/web${asset.uri}`)));
  }
  return out;
}

function installedSources(): CompileSources {
  const sources = readManifestSources(rootDir(), document());
  if (!sources?.boundsFile || !sources.spawnPointsFile) throw new Error("installed bounds or spawns were not read");
  return sources;
}

function placement(id: string, kind: PickupPlacement["kind"], amount: number): PickupPlacement {
  return {
    id,
    kind,
    model: "/assets/models/ammo-box.glb",
    ...(kind === "weapon" ? { weapon: "alien-weapon-enh" } : {}),
    amount,
    minX: -1,
    maxX: 1,
    minY: 0,
    maxY: 1,
    minZ: -1,
    maxZ: 1,
  };
}

function pawn(id: number, alive = true) {
  return { id, x: 0, y: 0, z: 0, radius: 0.5, height: 1.8, alive };
}

test("a capsule parked on the weapon face counts, and a gap or a deck above it does not", () => {
  const radius = 0.5;
  const height = 1.8;
  const z = (WEAPON_BOX.minZ + WEAPON_BOX.maxZ) / 2;
  const x = (WEAPON_BOX.minX + WEAPON_BOX.maxX) / 2;
  // The resolver stops the center on the expanded face, so distance == radius.
  assert.equal(capsuleOverlapsAabb(WEAPON_BOX.maxX + radius, 0, z, radius, height, WEAPON_BOX), true);
  assert.equal(capsuleOverlapsAabb(WEAPON_BOX.maxX + radius + 0.01, 0, z, radius, height, WEAPON_BOX), false);
  assert.equal(capsuleOverlapsAabb(x, WEAPON_BOX.maxY, z, radius, height, WEAPON_BOX), false);
  assert.equal(capsuleOverlapsAabb(x, WEAPON_BOX.minY - height, z, radius, height, WEAPON_BOX), false);
  assert.equal(capsuleOverlapsAabb(x, 0, z, radius, height, WEAPON_BOX), true);
});

test("heal adds and clamps at 100, and a dead pawn is unchanged", () => {
  const health = createPawnHealth();
  health.note(1);
  assert.deepEqual(health.heal(1, HEALTH_PICKUP), { hp: MAX_HP, dead: false });
  assert.equal(health.get(1).hp, MAX_HP);
  health.wound(1);
  assert.equal(health.get(1).hp, 75);
  assert.deepEqual(health.heal(1, 50), { hp: MAX_HP, dead: false });
  assert.deepEqual(health.heal(1, 0), { hp: MAX_HP, dead: false });
  assert.deepEqual(health.heal(1, Number.NaN), { hp: MAX_HP, dead: false });
  for (let i = 0; i < 4; i++) health.wound(1);
  assert.equal(health.get(1).dead, true);
  assert.equal(health.heal(1, HEALTH_PICKUP), undefined);
  assert.deepEqual(health.get(1), { hp: 0, dead: true });
});

test("the host removes a string id and the first living pawn takes it", () => {
  const health = createPawnHealth();
  health.note(1);
  health.note(4);
  const kit = createPawnKit();
  const host = createPickupHost([
    placement("med", "health", HEALTH_PICKUP),
    placement("rounds", "ammo", AMMO_PICKUP),
    placement("alien-weapon-1", "weapon", 0),
  ]);
  assert.deepEqual(host.remainingIds(), ["alien-weapon-1", "med", "rounds"]);

  const full = host.take([pawn(1), pawn(4)], health, kit);
  assert.equal(full.length, 3);
  assert.deepEqual(full.map((grant) => grant.pawnId), [1, 1, 1]);
  assert.equal(health.get(1).hp, MAX_HP);
  assert.equal(full[0]?.loadout, undefined);
  assert.equal(typeof full[0]?.gone.id, "string");
  assert.deepEqual(full[0]?.gone, { t: "pickup", id: "med", gone: true });
  assert.deepEqual(full[1]?.loadout, { t: "loadout", ammo: AMMO_PICKUP });
  assert.deepEqual(full[2]?.loadout, { t: "loadout", ammo: AMMO_PICKUP, weapon: "alien-weapon-enh" });
  assert.equal(kit.weaponOf(1), "alien-weapon-enh");
  assert.deepEqual(host.remainingIds(), []);
  assert.deepEqual(host.take([pawn(4)], health, kit), []);

  const contested = createPickupHost([placement("med", "health", HEALTH_PICKUP)]);
  const race = contested.take([pawn(4), pawn(1)], health, kit);
  assert.equal(race.length, 1);
  assert.equal(race[0]?.pawnId, 4);

  const dead = createPawnHealth();
  dead.note(7);
  for (let i = 0; i < 4; i++) dead.wound(7);
  const left = createPickupHost([placement("med", "health", HEALTH_PICKUP)]);
  assert.deepEqual(left.take([pawn(7, false)], dead, createPawnKit()), []);
  assert.deepEqual(left.remainingIds(), ["med"]);

  assert.equal(parsePickup({ t: "pickup", id: 12, gone: true }), undefined);
  assert.deepEqual(parsePickup({ t: "pickup", id: "alien-weapon-1", gone: true }), {
    t: "pickup",
    id: "alien-weapon-1",
    gone: true,
  });
  assert.deepEqual(parsePickupSet(["alien-weapon-1", 3, ""]), ["alien-weapon-1"]);
});

test("picking up the key stores it and removes it from the world", () => {
  const health = createPawnHealth();
  health.note(1);
  const kit = createPawnKit();
  const ammoBox = placement("rounds", "ammo", AMMO_PICKUP);
  ammoBox.minX = 10;
  ammoBox.maxX = 12;
  const host = createPickupHost([placement("key", "key", 0), ammoBox]);
  assert.equal(host.hasKey(1), false);
  assert.equal(host.hasKey(2, "key"), false);
  assert.deepEqual(host.getHeldItems(1), []);

  const taken = host.take([pawn(1)], health, kit);
  assert.deepEqual(taken.map((grant) => grant.id), ["key"]);
  assert.equal(taken[0]?.kind, "key");
  assert.equal(taken[0]?.loadout, undefined);
  assert.deepEqual(taken[0]?.gone, { t: "pickup", id: "key", gone: true });
  assert.equal(host.hasKey(1), true);
  assert.equal(host.hasKey(1, "key"), true);
  assert.equal(host.hasKey(2, "key"), false);
  assert.deepEqual(host.getHeldItems(1), ["key"]);
  assert.deepEqual(host.getHeldItems(2), []);
  assert.deepEqual(host.remainingIds(), ["rounds"]);
  assert.equal(kit.ammoOf(1), 0);
  assert.equal(kit.weaponOf(1), undefined);
  assert.equal(health.get(1).hp, MAX_HP);

  assert.deepEqual(host.take([pawn(1)], health, kit), []);
  assert.equal(host.hasKey(1), true);
  assert.deepEqual(host.getHeldItems(1), ["key"]);
  assert.deepEqual(host.remainingIds(), ["rounds"]);

  const body = pawn(1);
  body.x = 11;
  const ammo = host.take([body], health, kit);
  assert.deepEqual(ammo.map((grant) => grant.id), ["rounds"]);
  assert.deepEqual(ammo[0]?.loadout, { t: "loadout", ammo: AMMO_PICKUP });
  assert.equal(host.hasKey(1), true);
  assert.equal(host.consumeKey(1, "key"), true);
  assert.equal(host.hasKey(1, "key"), false);
  assert.equal(host.consumeKey(1, "key"), false);
  assert.deepEqual(host.getHeldItems(1), []);
  assert.deepEqual(host.remainingIds(), []);
});

test("installed placements consume ammo, health, and weapon, and a crate type stays", () => {
  const game = loadInstalledGame();
  const pickups = game.view.pickups ?? [];
  const byId = new Map(pickups.map((item) => [item.id, item]));
  const weapon = byId.get("alien-weapon-1");
  assert.ok(weapon);
  assert.equal(weapon.kind, "weapon");
  assert.equal(weapon.weapon, "alien-weapon-enh");
  assert.equal(weapon.amount, 0);
  assert.equal(byId.get("cover-crate-2-1")?.kind, "ammo");
  assert.equal(byId.get("cover-crate-2-1")?.amount, AMMO_PICKUP);
  assert.equal(byId.get("cover-crate-2-6-1")?.kind, "health");
  assert.equal(byId.get("cover-crate-2-6-1")?.amount, HEALTH_PICKUP);
  assert.equal(byId.get("cover-crate-2-9")?.kind, "health");
  assert.equal(byId.has("alien-weapon-enh"), false);
  const drawn = game.view.props.find((prop) => prop.id === "alien-weapon-1");
  assert.equal(drawn?.type, "weapon");
  assert.equal(drawn?.weapon, "alien-weapon-enh");
  assert.equal("kind" in (drawn ?? {}), false);
  assert.equal(game.view.buildings.some((building) => building.id === "cover-crate-2-9"), true);
  const facade = game.view.buildings.find((building) => building.model.endsWith("/brutalist-building-2-cbake.cut.glb"));
  assert.ok(facade);
  assert.equal(byId.has(facade.id), false);
  assert.equal(game.view.aabbs.some((box) => box.source === "cover-crate-2-6-1-box"), true);
  assert.equal(game.view.aabbs.some((box) => box.source === "cover-crate-2-1-box"), true);
  assert.equal(game.view.aabbs.some((box) => box.source === "cover-crate-2-9-box"), true);
  const catalog = new Map(
    ((document() as { assets?: Array<{ id?: string; type?: string }> }).assets ?? [])
      .flatMap((asset) => (asset.id ? [[asset.id, asset.type] as const] : [])),
  );
  for (const name of ["buildings.placements.json", "doors.placements.json", "props.placements.json"]) {
    const file = JSON.parse(readFileSync(path.join(rootDir(), "web/game", name), "utf8")) as {
      placements?: Array<{ id?: string; model?: string; type?: string }>;
    };
    for (const placement of file.placements ?? []) {
      assert.equal("kind" in placement, false, `${name} ${placement.id}`);
      const expected = typeof placement.model === "string" ? catalog.get(placement.model) : undefined;
      if (expected) assert.equal(placement.type, expected, `${name} ${placement.id}`);
      else assert.equal("type" in placement, false, `${name} ${placement.id}`);
    }
  }

  const read = (uri: string) => filesFromDisk().get(uri);
  const base = installedSources();
  const stayed = structuredClone(document()) as { scene: Record<string, unknown> };
  stayed.scene.placements = ["./types.json"];
  delete stayed.scene.sceneGraph;
  const typesFile = {
    formatVersion: 1,
    units: "meters",
    placements: [
      { id: "rounds", model: "ammo-box", type: "ammo", position: [20, 0, 20], yaw: 0, scale: 1 },
      { id: "box", model: "step", type: "crate", position: [24, 0, 20], yaw: 0, scale: 1 },
      { id: "facade", model: "brutalist-building-2-cbake", type: "building", position: [28, 0, 20], yaw: 0, scale: 1 },
      { id: "gate", model: "door-1", type: "door", position: [32, 0, 20], yaw: 0, hinge: "left", size: [1, 2.1, 0.08], open: false },
      { id: "pawn", model: "player-a", type: "character", position: [36, 0, 20], yaw: 0, scale: 1 },
      { id: "leftover", model: "med-kit", kind: "health", position: [40, 0, 20], yaw: 0, scale: 1 },
    ],
    obstacles: [
      { id: "rounds-box", kind: "aabb", min: [19.7, 0, 19.7], max: [20.3, 0.5, 20.3] },
      { id: "box-box", kind: "aabb", min: [23.7, 0, 19.7], max: [24.3, 0.5, 20.3] },
      { id: "facade-wall-0", kind: "aabb", min: [27, 0, 19], max: [29, 3, 21] },
      { id: "pawn-box", kind: "aabb", min: [35.7, 0, 19.7], max: [36.3, 1.8, 20.3] },
      { id: "leftover-box", kind: "aabb", min: [39.7, 0, 19.7], max: [40.3, 0.5, 20.3] },
    ],
  };
  const stayedGame = compileGame(stayed, read, {
    placementFiles: [{ path: "./types.json", text: JSON.stringify(typesFile) }],
    boundsFile: base.boundsFile,
    spawnPointsFile: base.spawnPointsFile,
    playerSpawnPointsFile: base.playerSpawnPointsFile,
    lightsFile: base.lightsFile,
    elevatorsFile: base.elevatorsFile,
    regionsFile: base.regionsFile,
  });
  const stayedIds = (stayedGame.view.pickups ?? []).map((item) => item.id);
  assert.deepEqual(stayedIds, ["rounds"]);
  assert.equal(stayedGame.view.pickups?.[0]?.kind, "ammo");

  const bareDoc = structuredClone(document()) as { scene: Record<string, unknown> };
  bareDoc.scene.placements = ["./no-box.json"];
  delete bareDoc.scene.sceneGraph;
  const bareFile = {
    formatVersion: 1,
    units: "meters",
    placements: [{ id: "crate", model: "ammo-box", type: "ammo", position: [20, 0, 20], yaw: 0, scale: 1 }],
    obstacles: [],
  };
  assert.throws(() => compileGame(bareDoc, read, {
    placementFiles: [{ path: "./no-box.json", text: JSON.stringify(bareFile) }],
    boundsFile: base.boundsFile,
    spawnPointsFile: base.spawnPointsFile,
    playerSpawnPointsFile: base.playerSpawnPointsFile,
    lightsFile: base.lightsFile,
    elevatorsFile: base.elevatorsFile,
    regionsFile: base.regionsFile,
  }), (err: unknown) => {
    assert.ok(err instanceof GameManifestError);
    assert.ok(err.issues.some((issue) => issue.message === "pickup needs an aabb"));
    return true;
  });
});

test("hiding one instanced placement leaves the other index, and a clone uses visible", () => {
  const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial(), 2);
  mesh.setMatrixAt(0, new THREE.Matrix4().makeTranslation(1, 0, 0));
  mesh.setMatrixAt(1, new THREE.Matrix4().makeTranslation(4, 0, 0));
  const visibility = createPlacementVisibility();
  visibility.addInstance("cover-crate-2-1", mesh, 0);
  visibility.setVisible("cover-crate-2-1", false);
  assert.equal(visibility.hidden("cover-crate-2-1"), true);
  const hidden = new THREE.Matrix4();
  const other = new THREE.Matrix4();
  const pos = new THREE.Vector3();
  mesh.getMatrixAt(0, hidden);
  mesh.getMatrixAt(1, other);
  hidden.decompose(pos, new THREE.Quaternion(), new THREE.Vector3());
  assert.equal(pos.x, 0);
  other.decompose(pos, new THREE.Quaternion(), new THREE.Vector3());
  assert.equal(pos.x, 4);
  visibility.setVisible("cover-crate-2-1", true);
  mesh.getMatrixAt(0, hidden);
  hidden.decompose(pos, new THREE.Quaternion(), new THREE.Vector3());
  assert.equal(pos.x, 1);
  assert.equal(mesh.count, 2);

  const clone = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
  visibility.addClone("alien-weapon-1", clone);
  assert.equal(clone.name, "alien-weapon-1");
  visibility.setVisible("alien-weapon-1", false);
  assert.equal(clone.visible, false);
  assert.equal(visibility.hidden("alien-weapon-1"), true);
  visibility.setVisible("missing", false);
  assert.equal(visibility.hidden("missing"), false);
});

test("the viewmodel turns the weapon's long axis toward the camera", async () => {
  const camera = new THREE.PerspectiveCamera();
  const scene = new THREE.Scene();
  const viewmodel = createViewModel(camera, scene);
  const box = new THREE.Mesh(new THREE.BoxGeometry(2, 0.2, 0.1));
  const mounted = mountWeaponMesh(viewmodel.root, box);
  mounted.updateWorldMatrix(true, true);
  const size = new THREE.Box3().setFromObject(mounted).getSize(new THREE.Vector3());
  assert.ok(size.z > size.x && size.z > size.y, `mounted box ${size.x} ${size.y} ${size.z}`);
  assert.equal(mounted.parent, viewmodel.root);
  assert.equal(viewmodel.root.parent, camera);
  const other = new THREE.PerspectiveCamera();
  assert.equal(other.children.some((child) => child.name === "viewmodel"), false);

  const gltf = await loadGlb("alien-weapon-enh.glb");
  const local = new THREE.Box3().setFromObject(gltf.scene).getSize(new THREE.Vector3());
  assert.ok(local.x > local.y && local.x > local.z, `asset long axis ${local.x} ${local.y} ${local.z}`);
  const mesh = mountWeaponMesh(viewmodel.root, gltf.scene);
  mesh.updateWorldMatrix(true, true);
  const turned = new THREE.Box3().setFromObject(mesh).getSize(new THREE.Vector3());
  assert.ok(turned.z > turned.x && turned.z > turned.y, `mounted glb ${turned.x} ${turned.y} ${turned.z}`);
  assert.equal(/AnimationMixer/.test(readFileSync(path.join(rootDir(), "src/client/viewmodel.ts"), "utf8")), false);
});

test("a full pawn still clears the next crate, and a building box stays", () => {
  const health = createPawnHealth();
  health.note(1);
  const kit = createPawnKit();
  kit.setWeapon(1, "alien-weapon-enh");
  const far = (id: string, kind: PickupPlacement["kind"], amount: number, z: number): PickupPlacement => ({
    ...placement(id, kind, amount),
    minZ: z - 1,
    maxZ: z + 1,
  });
  const host = createPickupHost([
    far("cover-crate-2-6-1", "health", HEALTH_PICKUP, 0),
    far("cover-crate-2-1", "ammo", 0, 20),
    far("alien-weapon-1", "weapon", 0, 40),
  ]);
  const body = pawn(1);
  const first = host.take([body], health, kit);
  assert.deepEqual(first.map((grant) => grant.id), ["cover-crate-2-6-1"]);
  assert.equal(health.get(1).hp, MAX_HP);
  assert.equal(first[0]?.loadout, undefined);
  assert.deepEqual(first[0]?.gone, { t: "pickup", id: "cover-crate-2-6-1", gone: true });

  body.z = 20;
  const second = host.take([body], health, kit);
  assert.deepEqual(second.map((grant) => grant.id), ["cover-crate-2-1"]);
  assert.equal(kit.ammoOf(1), 0);
  assert.deepEqual(second[0]?.gone, { t: "pickup", id: "cover-crate-2-1", gone: true });

  body.z = 40;
  const third = host.take([body], health, kit);
  assert.deepEqual(third.map((grant) => grant.id), ["alien-weapon-1"]);
  assert.equal(kit.weaponOf(1), "alien-weapon-enh");
  assert.equal(third[0]?.loadout?.weapon, "alien-weapon-enh");
  assert.deepEqual(host.remainingIds(), []);
  assert.deepEqual(host.take([body], health, kit), []);

  const loaded = loadArena();
  const clientBoxes = loaded.view.aabbs.map((box) => ({ ...box }));
  const healthBox = clientBoxes.find((box) => box.source === "cover-crate-2-6-1-box");
  const ammoBox = clientBoxes.find((box) => box.source === "cover-crate-2-1-box");
  const scenery = clientBoxes.find((box) => box.source?.includes("-wall-"));
  assert.ok(healthBox && ammoBox && scenery && scenery.source);
  const debug = createAabbDebug(clientBoxes);
  debug.setVisible(true);
  const wires = debug.group.children.length;
  const solids = loaded.world.listObstacles().length;
  for (const id of ["cover-crate-2-6-1", "cover-crate-2-1"] as const) {
    releasePickupObstacle(loaded.world, loaded.view.aabbs, id);
    dropPickupAabb(clientBoxes, id);
    debug.remove(id);
    debug.remove(id);
  }
  assert.equal(debug.group.children.length, wires - 2);
  assert.equal(loaded.world.listObstacles().length, solids - 2);
  assert.equal(clientBoxes.some((box) => box.source === scenery.source), true);
  assert.equal(clientBoxes.some((box) => box.source === "cover-crate-2-6-1-box"), false);
  assert.equal(clientBoxes.some((box) => box.source === "cover-crate-2-1-box"), false);
  assert.equal(debug.group.children.some((child) => child.name === scenery.source), true);
  assert.equal(debug.group.children.some((child) => child.name === "cover-crate-2-6-1-box"), false);
  assert.equal(loaded.world.listObstacles().some((box) => box.id === scenery.id), true);
  assert.equal(loaded.world.listObstacles().some((box) => box.id === healthBox.id), false);

  const pawnId = loaded.agents[0]!.id;
  const x = (healthBox.minX + healthBox.maxX) / 2;
  const z = (healthBox.minZ + healthBox.maxZ) / 2;
  loaded.world.enqueue({
    kind: "setTransform",
    entity: pawnId,
    position: { x, y: 0, z },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    scale: { x: 1, y: 1, z: 1 },
  });
  loaded.world.commit(1n);
  const stood = loaded.world.store.view(pawnId)?.position;
  assert.ok(stood);
  assert.ok(Math.abs(stood.x - x) < 1e-4 && Math.abs(stood.z - z) < 1e-4, `${stood.x} ${stood.z}`);
});

test("pickup code does not enqueue a world entity", () => {
  const root = rootDir();
  for (const rel of ["src/server/main.ts", "src/server/arena-host.ts", "src/server/pickups.ts", "src/shared/pickups.ts"]) {
    const text = readFileSync(path.join(root, rel), "utf8");
    assert.equal(/\bworldEnqueue\b|\.enqueue\(/.test(text), false, rel);
  }
  const main = readFileSync(path.join(root, "src/server/arena-host.ts"), "utf8");
  assert.match(main, /JSON\.stringify\(\{ \.\.\.loaded\.view, propClips \}\)/);
  assert.match(main, /startPropAnimation\(loaded\.view\.props\)/);
});

type Pose = { x: number; y: number; z: number };
type Gone = { t: string; id: unknown; gone: unknown };
type Loadout = { t: string; ammo: unknown; weapon?: unknown };
type Welcome = {
  clientId: number;
  ownedEntityId: number;
  token: string;
  pickups: string[];
  weapon?: string;
  ammo?: number;
};

type LiveClient = {
  ws: WebSocket;
  welcome: Promise<Welcome>;
  poses: Map<number, Pose>;
  entities: Set<number>;
  despawns: number[];
  gone: Gone[];
  loadouts: Loadout[];
  health: number[];
  /** 273b: live door leaves from the welcome + `t:"door"` frames. */
  doors: Map<string, boolean>;
  /** 273b: the one input/use seq counter this client's frames must keep monotonic. */
  seq: number;
};

function openClient(
  url: string,
  view: { world: string; bundleId: string; authoritativeHash: string },
  token?: string,
): LiveClient {
  const poses = new Map<number, Pose>();
  const entities = new Set<number>();
  const despawns: number[] = [];
  const gone: Gone[] = [];
  const loadouts: Loadout[] = [];
  const health: number[] = [];
  const doors = new Map<string, boolean>();
  const ws = new WebSocket(url.replace(/^http/, "ws"));
  const welcome = new Promise<Welcome>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no welcome")), 3000);
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        t?: string;
        type?: string;
        reason?: string;
        clientId?: number;
        ownedEntityId?: number;
        reconnectToken?: string;
        pickups?: unknown;
        weapon?: unknown;
        ammo?: unknown;
        id?: unknown;
        gone?: unknown;
        envelope?: { seq?: number; spawns?: unknown[]; updates?: unknown[]; despawns?: unknown[] };
        entity?: unknown;
        hp?: unknown;
        open?: unknown;
        doors?: unknown;
      };
      if (msg.t === "pickup") {
        gone.push({ t: String(msg.t), id: msg.id, gone: msg.gone });
        return;
      }
      if (msg.t === "door" && typeof msg.id === "string" && typeof msg.open === "boolean") {
        doors.set(msg.id, msg.open);
        return;
      }
      if (msg.t === "loadout") {
        loadouts.push({ t: "loadout", ammo: msg.ammo, ...(msg.weapon !== undefined ? { weapon: msg.weapon } : {}) });
        return;
      }
      if (msg.t === "health" && typeof msg.hp === "number") {
        health.push(msg.hp);
        return;
      }
      if (msg.type === "reject") {
        clearTimeout(timer);
        reject(new Error(msg.reason ?? "reject"));
      }
      if (msg.type === "welcome") {
        clearTimeout(timer);
        for (const row of Array.isArray(msg.doors) ? msg.doors : []) {
          const door = row as { id?: unknown; open?: unknown };
          if (typeof door.id === "string" && typeof door.open === "boolean") doors.set(door.id, door.open);
        }
        const ids = parsePickupSet(msg.pickups) ?? [];
        resolve({
          clientId: Number(msg.clientId),
          ownedEntityId: Number(msg.ownedEntityId),
          token: String(msg.reconnectToken ?? ""),
          pickups: ids,
          ...(typeof msg.weapon === "string" ? { weapon: msg.weapon } : {}),
          ...(typeof msg.ammo === "number" ? { ammo: msg.ammo } : {}),
        });
      }
      if (msg.type === "snapshot" && msg.envelope) {
        const rows = [...(msg.envelope.spawns ?? []), ...(msg.envelope.updates ?? [])] as Array<{
          entity?: unknown;
          view?: { position?: Pose };
        }>;
        for (const row of rows) {
          assert.equal(typeof row.entity, "number");
          const id = row.entity as number;
          entities.add(id);
          const position = row.view?.position;
          if (position) poses.set(id, { x: position.x, y: position.y, z: position.z });
        }
        for (const row of msg.envelope.despawns ?? []) {
          const id = (row as { entity?: unknown }).entity;
          assert.equal(typeof id, "number");
          despawns.push(id as number);
        }
        if (typeof msg.envelope.seq === "number" && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ v: 1, type: "ack", snapshotSeq: msg.envelope.seq }));
        }
      }
    });
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({
        v: 1,
        type: "hello",
        protocol: 1,
        world: view.world,
        bundleId: view.bundleId,
        authoritativeHash: view.authoritativeHash,
        ...(token ? { token } : {}),
      }));
    });
  });
  return { ws, welcome, poses, entities, despawns, gone, loadouts, health, doors, seq: 1 };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitFor<T>(ms: number, read: () => T | undefined): Promise<T> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      const value = read();
      if (value !== undefined) {
        clearInterval(timer);
        resolve(value);
      } else if (Date.now() - started > ms) {
        clearInterval(timer);
        reject(new Error("timed out"));
      }
    }, 15);
  });
}

/* --- 273b: the route the host already knows how to plan ---------------------
 * A live test client is a human pawn: `input` frames move it and the `use`
 * frame toggles the door in reach. The brain's shut-door walk
 * (`brain.ts` walkToPlace) is the reference: plan, and on `no-portal` walk to
 * the near point of the first shut door on the route, press, then re-plan.
 */

type RouteArena = ReturnType<typeof loadArena>;

let routeArena: RouteArena | undefined;

/** The arena footprint, loaded once for the two route cases. */
function footprint(): { arena: RouteArena; graph: SceneGraph } {
  routeArena ??= loadArena();
  const graph = routeArena.sceneGraph;
  if (!graph) throw new Error("no scene graph");
  return { arena: routeArena, graph };
}

/** Open when the live map says so, `locked` for a locked leaf, else shut-unlocked. */
function gateFor(actor: LiveClient): (portal: ScenePortal) => Gate {
  const { arena } = footprint();
  const rows = new Map(arena.view.doors.map((door) => [door.id, door]));
  return (portal) => {
    const id = portal.door ?? portal.id;
    if (actor.doors.get(id) === true) return "open";
    const row = rows.get(id);
    if (!row) return "open";
    return row.locked === true ? "locked" : "closed-unlocked";
  };
}

function pressUse(actor: LiveClient, doorId: string, deadline: number): Promise<boolean> {
  const end = Math.min(deadline, Date.now() + 1_200);
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      if (actor.ws.readyState === WebSocket.OPEN) actor.ws.send(JSON.stringify(useFrame(actor.seq++)));
      if (actor.doors.get(doorId) === true) {
        clearInterval(timer);
        resolve(true);
      } else if (Date.now() > end) {
        clearInterval(timer);
        resolve(false);
      }
    }, 150);
  });
}

/** Press `use` at the near point; the east door's near point needs a closer step. */
async function openDoor(actor: LiveClient, welcome: Welcome, doorId: string, deadline: number): Promise<void> {
  if (await pressUse(actor, doorId, deadline)) return;
  const { arena } = footprint();
  const door = arena.view.doors.find((row) => row.id === doorId);
  const pose = actor.poses.get(welcome.ownedEntityId);
  if (door && pose) {
    const dx = door.position[0] - pose.x;
    const dz = door.position[2] - pose.z;
    const len = Math.hypot(dx, dz) || 1;
    const end = Math.min(deadline, Date.now() + 300);
    while (Date.now() < end) {
      if (actor.ws.readyState === WebSocket.OPEN) {
        actor.ws.send(JSON.stringify({
          v: 1, type: "input", seq: actor.seq++, moveX: dx / len, moveZ: dz / len,
          yaw: Math.atan2(dx, dz), buttons: 0, entity: welcome.ownedEntityId,
        }));
      }
      await delay(50);
    }
  }
  if (await pressUse(actor, doorId, deadline)) return;
  throw new Error(`door ${doorId} did not open (open=${actor.doors.get(doorId)})`);
}

/** Follow a planned polyline; the steer loop's sidestep unsticks a door frame. */
async function followPath(
  actor: LiveClient,
  welcome: Welcome,
  points: ReadonlyArray<readonly [number, number, number]>,
  deadline: number,
  done: () => boolean,
): Promise<void> {
  let index = 0;
  let nudge = 0;
  let stillSince = Date.now();
  let stillAt = actor.poses.get(welcome.ownedEntityId);
  while (Date.now() < deadline) {
    if (done()) return;
    const pose = actor.poses.get(welcome.ownedEntityId);
    if (!pose) {
      await delay(50);
      continue;
    }
    while (index < points.length - 1 &&
      Math.hypot(pose.x - points[index]![0], pose.z - points[index]![2]) < 0.45) index += 1;
    // A waypoint leg (the door's near point) ends here; the pickup leg keeps
    // walking until the host's `gone` frame lands.
    if (index === points.length - 1 &&
      Math.hypot(pose.x - points[index]![0], pose.z - points[index]![2]) < 0.45) return;
    if (stillAt && Math.hypot(pose.x - stillAt.x, pose.z - stillAt.z) > 0.15) {
      stillAt = pose;
      stillSince = Date.now();
      nudge = 0;
    } else if (Date.now() - stillSince > 500) {
      nudge = nudge > 0 ? -0.85 : 0.85;
      stillSince = Date.now();
    }
    const target = points[index]!;
    const dx = target[0] - pose.x;
    const dz = target[2] - pose.z;
    const len = Math.hypot(dx, dz) || 1;
    let moveX = dx / len - (dz / len) * nudge;
    let moveZ = dz / len + (dx / len) * nudge;
    const scale = Math.hypot(moveX, moveZ) || 1;
    moveX /= scale;
    moveZ /= scale;
    if (actor.ws.readyState === WebSocket.OPEN) {
      actor.ws.send(JSON.stringify({
        v: 1, type: "input", seq: actor.seq++, moveX, moveZ,
        yaw: Math.atan2(moveX, moveZ), buttons: 0, entity: welcome.ownedEntityId,
      }));
    }
    await delay(50);
  }
  throw new Error(`walk stalled at point ${index}/${points.length} (${JSON.stringify(actor.poses.get(welcome.ownedEntityId))})`);
}

/** A bot-client DAG point plan over the actor's live doors and taken pickups. */
function planPoint(
  actor: LiveClient,
  welcome: Welcome,
  graph: SceneGraph,
  from: { x: number; y: number; z: number },
  to: { x: number; y: number; z: number },
  gate: (portal: ScenePortal) => Gate,
) {
  const { arena } = footprint();
  const world = createBotWorld(arena.view);
  world.applyWelcome({ pickups: welcome.pickups, doors: arena.view.doors, ammo: welcome.ammo ?? 0, keys: [] });
  for (const [id, open] of actor.doors) {
    const door = arena.view.doors.find((row) => row.id === id);
    if (door) world.applyDoor({ ...door, open });
  }
  for (const frame of actor.gone) if (typeof frame.id === "string") world.applyPickupGone(frame.id);
  return planPointDag({ world } as unknown as BotSession, graph, from, to, gate, { clearance: 0 });
}

/**
 * Plan and walk to a pickup, opening at most one shut door on the way.
 * @post the pickup's `gone` frame reaches the actor, or an Error names the stall.
 */
async function routeTo(actor: LiveClient, welcome: Welcome, targetId: string, deadlineMs: number): Promise<void> {
  const { arena, graph } = footprint();
  const target = arena.view.pickups.find((row) => row.id === targetId);
  if (!target) throw new Error(`no pickup ${targetId}`);
  const to = { x: (target.minX + target.maxX) / 2, y: 0, z: (target.minZ + target.maxZ) / 2 };
  const deadline = Date.now() + deadlineMs;
  const gone = () => actor.gone.some((frame) => frame.id === targetId);
  const landed = () => {
    if (gone()) {
      console.log(`route ${targetId} pickup gone`);
      return true;
    }
    return false;
  };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (landed()) return;
    const pose = actor.poses.get(welcome.ownedEntityId);
    if (!pose) {
      await delay(50);
      continue;
    }
    const gate = gateFor(actor);
    const plan = planPoint(actor, welcome, graph, pose, to, gate);
    if (plan.ok) {
      console.log(`route ${targetId} attempt ${attempt} points=${plan.points.length} from ${JSON.stringify(pose)}`);
      for (const point of plan.points) console.log(`    ${point.map((value) => Number(value).toFixed(2)).join(",")}`);
      await followPath(actor, welcome, plan.points, deadline, gone);
      // `planPointDag` snaps the last point to a free cell; the pickup fires only on
      // capsule overlap, so push the last 1 m at the crate itself.
      const near = actor.poses.get(welcome.ownedEntityId);
      if (!gone() && near) {
        await followPath(actor, welcome, [[near.x, near.y, near.z], [to.x, 0, to.z]],
          Math.min(deadline, Date.now() + 3_000), gone);
      }
      if (landed()) return;
      continue;
    }
    if (plan.reason !== "no-portal") throw new Error(`no path to ${targetId}: ${plan.reason}`);
    // A shut leaf is on the route: walk to its near point, press, then re-plan.
    const targetPlace = placeAt(graph, to.x, 0, to.z).id;
    const route = planRoute(graph, pose, targetPlace, gate);
    if (!route.ok) throw new Error(`no route to ${targetPlace}: ${route.reason}`);
    const here = placeAt(graph, pose.x, pose.y, pose.z).id;
    const step = route.steps.find((row) => row.portal.kind === "door" && gate(row.portal) !== "open");
    if (!step) throw new Error(`no shut door on the ${targetPlace} route`);
    const near = step.from === here ? step.enter : step.exit;
    const doorId = step.portal.door ?? step.portal.id;
    const toDoor = planPoint(actor, welcome, graph, pose, { x: near[0], y: near[1], z: near[2] }, gate);
    if (!toDoor.ok) throw new Error(`no path to ${doorId}: ${toDoor.reason}`);
    console.log(`route ${targetId}: door ${doorId} near ${near.map((value) => Number(value).toFixed(2)).join(",")} points=${toDoor.points.length}`);
    await followPath(actor, welcome, toDoor.points, deadline, gone);
    await openDoor(actor, welcome, doorId, deadline);
    // Cross the threshold before re-planning: the point route from the near side of a
    // west-lobe hall picked a doubled-back leg (273b-route.log, attempt 1).
    const crossed = actor.poses.get(welcome.ownedEntityId);
    if (crossed) {
      await followPath(actor, welcome, [
        [crossed.x, crossed.y, crossed.z],
        [step.exit[0], step.exit[1], step.exit[2]],
      ], deadline, gone);
    }
  }
  throw new Error(`route to ${targetId} stalled at ${JSON.stringify(actor.poses.get(welcome.ownedEntityId))}`);
}

function loadGlb(name: string): Promise<{ scene: THREE.Object3D }> {
  const selfHost = globalThis as { self?: unknown; createImageBitmap?: (blob: Blob) => Promise<unknown> };
  selfHost.self ??= globalThis;
  selfHost.createImageBitmap ??= async (blob: Blob) => {
    const data = new Uint8Array(await blob.arrayBuffer());
    return { width: 1, height: 1, data, close() {} };
  };
  const file = path.join(rootDir(), "web", "assets", "models", name);
  const bytes = readFileSync(file);
  const data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const loader = new GLTFLoader();
  allowKtx2(loader);
  return new Promise((resolve, reject) => {
    loader.parse(
      data,
      "",
      (gltf) => resolve({ scene: gltf.scene }),
      (err) => reject(err instanceof Error ? err : new Error(String(err))),
    );
  });
}

test("one client takes alien-weapon-1 and the other sees it gone", { timeout: 40_000 }, async () => {
  const host = await startArenaServer(0, true);
  const open: WebSocket[] = [];
  try {
    const page = await fetch(`${host.url}/arena.json`);
    const view = await page.json() as {
      world: string;
      bundleId: string;
      authoritativeHash: string;
      pickups?: PickupPlacement[];
      buildings?: Array<{ id: string; model: string }>;
      props?: Array<{ id: string }>;
      aabbs?: Array<{ source?: string; minX: number; maxX: number; minY?: number; maxY?: number; minZ: number; maxZ: number }>;
    };
    const pickups = view.pickups ?? [];
    const weapon = pickups.find((item) => item.id === "alien-weapon-1");
    assert.ok(weapon);
    assert.equal(weapon.kind, "weapon");
    assert.equal(weapon.weapon, "alien-weapon-enh");
    assert.equal(pickups.some((item) => item.id === "cover-crate-2-9"), true);
    assert.equal(pickups.some((item) => item.id === "alien-weapon-enh"), false);
    assert.equal(
      (view.buildings ?? []).some((item) => item.id === "cover-crate-2-9")
        || (view.props ?? []).some((item) => item.id === "cover-crate-2-9"),
      true,
    );

    const a = openClient(host.url, view);
    open.push(a.ws);
    const aw = await a.welcome;
    const b = openClient(host.url, view);
    open.push(b.ws);
    const bw = await b.welcome;
    assert.notEqual(aw.ownedEntityId, bw.ownedEntityId);
    for (const welcome of [aw, bw]) {
      assert.equal(welcome.pickups.includes("alien-weapon-1"), true);
      assert.equal(welcome.pickups.includes("cover-crate-2-1"), true);
      assert.equal(welcome.pickups.includes("cover-crate-2-6-1"), true);
      assert.equal(welcome.pickups.includes("cover-crate-2-9"), true);
      assert.equal(welcome.pickups.includes("alien-weapon-enh"), false);
      assert.equal(welcome.pickups.every((id) => typeof id === "string"), true);
    }
    await waitFor(2000, () => a.poses.get(aw.ownedEntityId));
    await delay(200);
    const before = [...a.entities].sort((left, right) => left - right);
    assert.ok(before.length > 0);

    // Own every player pad. Unowned wander pawns are held so they stay off the stair.
    const seats = loadArena().agents.filter((agent) => agent.role === "player").length;
    for (let n = 2; n < seats; n++) {
      const extra = openClient(host.url, view);
      open.push(extra.ws);
      const welcome = await extra.welcome;
      extra.ws.send(JSON.stringify({
        v: 1,
        type: "input",
        seq: 1,
        moveX: 0,
        moveZ: 0,
        yaw: 0,
        buttons: 0,
        entity: welcome.ownedEntityId,
      }));
    }

    // 273b: the weapon is in the pad's own place; walk the plan the host would.
    await routeTo(a, aw, "alien-weapon-1", 25_000);
    const where = `pose ${JSON.stringify(a.poses.get(aw.ownedEntityId))}`;
    const goneA = a.gone.find((frame) => frame.id === "alien-weapon-1");
    const goneB = b.gone.find((frame) => frame.id === "alien-weapon-1");
    assert.ok(goneA, `A did not see the weapon vanish ${where}`);
    assert.ok(goneB, `B did not see the weapon vanish ${where}`);
    assert.deepEqual(goneA, { t: "pickup", id: "alien-weapon-1", gone: true });
    assert.deepEqual(goneB, { t: "pickup", id: "alien-weapon-1", gone: true });
    assert.equal(typeof goneA.id, "string");
    assert.equal(a.gone.some((frame) => frame.id === "cover-crate-2-9"), false);
    assert.equal(b.gone.some((frame) => frame.id === "cover-crate-2-9"), false);
    assert.ok(a.loadouts.some((frame) => frame.weapon === "alien-weapon-enh"));
    assert.equal(b.loadouts.some((frame) => frame.weapon !== undefined), false);
    assert.ok(a.health.length > 0);
    for (const hp of a.health) assert.ok(hp <= MAX_HP, `hp ${hp}`);
    for (const hp of b.health) assert.ok(hp <= MAX_HP, `hp ${hp}`);
    assert.deepEqual([...a.entities].sort((left, right) => left - right), before);
    assert.deepEqual(a.despawns, []);
    assert.deepEqual(b.despawns, []);

    // The old socket stays open so the host still has this pawn when the token arrives.
    const again = openClient(host.url, view, aw.token);
    open.push(again.ws);
    const re = await again.welcome;
    assert.equal(re.ownedEntityId, aw.ownedEntityId);
    assert.equal(re.pickups.includes("alien-weapon-1"), false);
    assert.equal(re.pickups.includes("alien-weapon-enh"), false);
    assert.equal(re.pickups.includes("cover-crate-2-1"), true);
    assert.equal(re.pickups.includes("cover-crate-2-6-1"), true);
    assert.equal(re.pickups.includes("cover-crate-2-9"), true);
    assert.equal(re.weapon, undefined);
    assert.deepEqual(re.keys ?? [], []);
  } finally {
    for (const ws of open) {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
    }
    await host.close();
  }
});

test("two tabs see a full pawn clear a health crate and a second crate", { timeout: 60_000 }, async () => {
  const host = await startArenaServer(0, true);
  const open: WebSocket[] = [];
  try {
    const page = await fetch(`${host.url}/arena.json`);
    const view = await page.json() as {
      world: string;
      bundleId: string;
      authoritativeHash: string;
      pickups?: PickupPlacement[];
      aabbs?: Array<{ source?: string }>;
    };
    assert.equal(view.aabbs?.some((box) => box.source === "cover-crate-2-6-1-box"), true);
    assert.equal(view.aabbs?.some((box) => box.source === "cover-crate-2-1-box"), true);
    assert.equal(view.aabbs?.some((box) => box.source === "cover-crate-2-9-box"), true);
    const health = view.pickups?.find((item) => item.id === "cover-crate-2-6-1");
    const ammo = view.pickups?.find((item) => item.id === "cover-crate-2-1");
    assert.ok(health && ammo);

    const seats = loadArena().agents.filter((agent) => agent.role === "player").length;
    const a = openClient(host.url, view);
    open.push(a.ws);
    const aw = await a.welcome;
    const rest: LiveClient[] = [];
    for (let i = 1; i < seats; i += 1) {
      const client = openClient(host.url, view);
      open.push(client.ws);
      rest.push(client);
    }
    await Promise.all(rest.map((client) => client.welcome));
    const b = rest[0];
    assert.ok(b);
    assert.equal(aw.pickups.includes("cover-crate-2-6-1"), true);
    assert.equal(aw.pickups.includes("cover-crate-2-1"), true);
    await waitFor(2000, () => a.poses.get(aw.ownedEntityId));

    // 273b: the crates are `outside`; the hall's only exits are shut doors, so
    // walk the plan, press the door the route names, and re-plan.
    await routeTo(a, aw, "cover-crate-2-6-1", 25_000);
    await routeTo(a, aw, "cover-crate-2-1", 25_000);
    assert.equal(typeof a.gone.find((frame) => frame.id === "cover-crate-2-6-1")?.id, "string");
    assert.deepEqual(b.gone.find((frame) => frame.id === "cover-crate-2-1"), {
      t: "pickup",
      id: "cover-crate-2-1",
      gone: true,
    });
    assert.equal(a.gone.some((frame) => frame.id === "cover-crate-2-9"), false);
    assert.equal(b.gone.some((frame) => frame.id === "cover-crate-2-9"), false);
    assert.ok(a.health.length > 0);
    for (const hp of a.health) assert.ok(hp <= MAX_HP, `hp ${hp}`);
    for (const hp of b.health) assert.ok(hp <= MAX_HP, `hp ${hp}`);

    const again = openClient(host.url, view, aw.token);
    open.push(again.ws);
    const re = await again.welcome;
    assert.equal(re.ownedEntityId, aw.ownedEntityId);
    assert.equal(re.pickups.includes("cover-crate-2-6-1"), false);
    assert.equal(re.pickups.includes("cover-crate-2-1"), false);
    assert.equal(re.pickups.includes("cover-crate-2-9"), true);
    assert.equal(re.pickups.includes("alien-weapon-1"), true);
  } finally {
    for (const ws of open) {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
    }
    await host.close();
  }
});

test("pickup_candidates gate the npc and client groups without reordering", () => {
  const body = (id: number): PawnBody => ({ id, x: 0, y: 0, z: 0, radius: 0.45, height: 1.8, alive: true });
  const bodies = [body(1), body(2), body(3)];
  const npc = new Set([2]);
  const pad = new Set([1]);
  const ids = (kept: PawnBody[]) => kept.map((item) => item.id);
  // The shipped policy: the pad keeps its prop, the NPC is filtered out, unknown ids stay.
  assert.deepEqual(ids(pickupCandidates(bodies, npc, pad, { npc: false, client: true })), [1, 3]);
  // Both groups allowed: everything stays in order.
  assert.deepEqual(ids(pickupCandidates(bodies, npc, pad, { npc: true, client: true })), [1, 2, 3]);
  // The client flag drops the pad group but not the NPC group or an unknown id.
  assert.deepEqual(ids(pickupCandidates(bodies, npc, pad, { npc: true, client: false })), [2, 3]);
  // A body in both sets is treated as an NPC.
  assert.deepEqual(ids(pickupCandidates([body(2)], new Set([2]), new Set([2]), { npc: false, client: true })), []);
});

test("pickup_props_policy_is_the_manifest_and_the_qa_seats_are_allowed", () => {
  const loaded = loadArena();
  assert.equal(loaded.view.clientPickupProps, true);
  assert.equal(loaded.view.npcPickupProps, false);
  const npcIds = new Set(loaded.agents.filter((agent) => agent.role !== "player").map((agent) => agent.id));
  const padIds = new Set(loaded.agents.filter((agent) => agent.role === "player").map((agent) => agent.id));
  assert.ok(npcIds.size > 0);
  assert.ok(padIds.size > 0);
  const bodies: PawnBody[] = [...npcIds, ...padIds].map((id) => ({ id, x: 0, y: 0, z: 0, radius: 0.4, height: 1.8, alive: true }));
  const kept = pickupCandidates(bodies, npcIds, padIds, {
    npc: loaded.view.npcPickupProps !== false,
    client: loaded.view.clientPickupProps !== false,
  });
  assert.deepEqual(kept.map((body) => body.id), [...padIds]);
});
