import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  findRegionPathV2,
  overlayShutDoorsV2,
  parseAnyBakedRegions,
  parseBakedRegions,
  parseBakedRegionsV2,
  regionsOfV2,
  type BakedRegionsFile,
  type BakedRegionsFileV2,
} from "../src/shared/nav/regions.ts";
import { pullStringV2 } from "../src/shared/nav/funnel.ts";
import { parseRegionsFrame, parseRegionsFrameV2 } from "../src/shared/bot-protocol.ts";
import { loadArena } from "../src/server/world-loader.ts";
import { nodeGameFiles } from "../src/server/game-files-node.ts";
import { npcPatrolPlaces } from "../src/server/arena-host.ts";
import type { GameFiles } from "../src/server/game-files.ts";
import { elevatorDynamicBoxes } from "../src/shared/spatial-dag.ts";
import { exactExceptionRects, exactWallRects, type ExactDag, type ExactException, type ExactPlace } from "../../blueprint-scene/src/regions-exact.ts";

const HALL = "brutalist-building-1-cbake-0.floor-1.hall";
const RADIUS = 0.46;
const HEIGHT = 1.8;
const arena = fileURLToPath(new URL("..", import.meta.url));
const readArena = <T>(file: string): T => JSON.parse(readFileSync(path.join(arena, file), "utf8")) as T;

function rectDistance(x: number, z: number, rect: { minX: number; maxX: number; minZ: number; maxZ: number }): number {
  const dx = Math.max(rect.minX - x, 0, x - rect.maxX);
  const dz = Math.max(rect.minZ - z, 0, z - rect.maxZ);
  return Math.hypot(dx, dz);
}

test("nav_exact_regions_parse_and_path", { timeout: 180_000 }, () => {
  // The whole-arena v2 staged bake (the 526 coder test's staged --out; the
  // served v1 web/game/regions.json is not touched).
  const temp = mkdtempSync(path.join(tmpdir(), "526-"));
  try {
    const siblingCli = path.resolve(arena, "../blueprint-scene/src/cli.ts");
    const staged = path.join(temp, "regions.v2.json");
    execFileSync(process.execPath, [
      siblingCli, "scene-graph",
      "--buildings", path.join(arena, "web/game/buildings.placements.json"),
      "--floors", path.join(arena, "dev/scenes/arena-1/designs/floorplans"),
      "--rooms", path.join(arena, "web/assets/models"),
      "--doors", path.join(arena, "web/game/doors.placements.json"),
      "--room-doors", path.join(arena, "web/game/rooms.placements.json"),
      "--props", path.join(arena, "web/game/props.placements.json"),
      "--bounds", path.join(arena, "web/game/bounds.json"),
      "--radius", "0.4", "--clearance", "0.06", "--height", "1.8",
      "--exact", "1",
      "--dag", path.join(arena, "web/game/spatial-dag.json"),
      "--out", path.join(temp, "scene-graph.json"),
      "--exact-out", staged,
    ], { cwd: arena, stdio: "pipe", timeout: 120_000 });
    const v2Text = readFileSync(staged, "utf8");
    const v2Raw = JSON.parse(v2Text) as Record<string, unknown>;

    // The shared v2 parser; the whole-arena counts; the 523 one-place; the outside.
    const v2 = parseBakedRegionsV2(v2Raw).file as BakedRegionsFileV2;
    assert.ok(v2);
    assert.equal(v2.version, 2);
    assert.equal(v2.radius, RADIUS);
    assert.equal(v2.height, HEIGHT);
    assert.equal(v2.places.length, 108);
    let regions = 0;
    let portals = 0;
    let stands = 0;
    for (const place of v2.places) {
      regions += place.regions.length;
      portals += place.portals.length;
      stands += place.doorStands?.length ?? 0;
    }
    assert.equal(regions, 1165);
    assert.equal(portals, 1185);
    assert.equal(stands, 148);
    const hall = regionsOfV2(v2, HALL)!;
    assert.equal(hall.regions.length, 20);
    assert.equal(hall.portals.length, 19);
    const hallPlace = v2.places.find((place) => place.placeId === HALL)!;
    assert.equal(hallPlace.doorStands?.length, 6);
    assert.equal(JSON.stringify(hallPlace).length, 6594);
    const outside = regionsOfV2(v2, "outside")!;
    assert.equal(outside.regions.length, 317);
    assert.equal(outside.portals.length, 370);
    assert.equal(parseAnyBakedRegions(v2Raw).file?.version, 2);

    // The v1 compatibility: the served 519 rect file and the v1 parser/search.
    const v1Raw = readArena<Record<string, unknown>>("web/game/regions.json");
    const v1 = parseBakedRegions(v1Raw).file as BakedRegionsFile;
    assert.ok(v1);
    assert.equal(v1.version, 1);
    assert.equal(v1.places.length, 108);
    let v1Regions = 0;
    let v1Portals = 0;
    for (const place of v1.places) {
      v1Regions += place.regions.length;
      v1Portals += place.portals.length;
    }
    assert.equal(v1Regions, 1203);
    assert.equal(v1Portals, 1231);

    // The shared v2 path on the hall (the polygon regions + the vertical portals).
    const hallCentres = hall.regions.map((region) => {
      let x = 0;
      let z = 0;
      for (const point of region.polygon) {
        x += point[0];
        z += point[1];
      }
      return [x / region.polygon.length, 0, z / region.polygon.length] as [number, number, number];
    });
    const start = hallCentres[0]!;
    const goal = hallCentres[hallCentres.length - 1]!;
    const hallPath = findRegionPathV2(hall, start, goal);
    assert.ok(hallPath);
    assert.ok(hallPath.portals.length > 0);
    const pulled = pullStringV2({ start: hallPath.start, goal: hallPath.goal, regions: hallPath.regions, portals: hallPath.portals });
    assert.ok(pulled.length >= 2);
    // The door portal: the last step is axis-aligned only when the caller marks it a door.
    const doorStand = hallPlace.doorStands![0]!;
    const doorPath = findRegionPathV2(hall, start, doorStand.at);
    assert.ok(doorPath);
    assert.ok(pullStringV2({ start: doorPath.start, goal: doorPath.goal, regions: doorPath.regions, portals: doorPath.portals }, { lastPortalIsDoor: true }).length >= 2);

    // The v2 shut-door overlay drops a vertical door portal (the 519 behavior).
    const shut = overlayShutDoorsV2(hall, [{ id: "d", position: [0, 0, 0], yaw: 0, hinge: "left", size: [1, 1, 1] }], new Set(["d"]));
    assert.equal(shut.portals.length, hall.portals.length);

    // The whole-arena 118 meaningful oblique place edges / 29 oblique places (the
    // six sub-mm near-axis edges are not meaningful; the 523 hall's 6).
    const scene = readArena<{ places: ExactPlace[] }>("web/game/scene-graph.json");
    let obliqueEdges = 0;
    let obliquePlaces = 0;
    for (const place of scene.places) {
      let edges = 0;
      for (let i = 0; i < place.polygon.length; i += 1) {
        const a = place.polygon[i]!;
        const b = place.polygon[(i + 1) % place.polygon.length]!;
        if (Math.min(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1])) > 1e-3) edges += 1;
      }
      obliqueEdges += edges;
      if (edges > 0) obliquePlaces += 1;
    }
    assert.equal(obliqueEdges, 118);
    assert.equal(obliquePlaces, 29);

    // The 0.460 m clearance of the v2 hall's region edges from the bare exact
    // walls and the prop/elevator exception (the 523 one-place check).
    const dagFile = readArena<{ chunks: Array<{ positions: number[]; indices: number[] }> }>("web/game/spatial-dag.json");
    const dag: ExactDag = dagFile.chunks[0]!;
    const place = scene.places.find((item) => item.id === HALL)!;
    const loadedV1 = loadArena();
    const props = readArena<{ obstacles: Array<{ min: [number, number, number]; max: [number, number, number] }> }>("web/game/props.placements.json");
    const view = (loadedV1 as unknown as { view: { aabbs: Array<{ id: number; minX: number; maxX: number; minY?: number; maxY?: number; minZ: number; maxZ: number }>; elevators?: Array<{ id: string; bounds?: { minX: number; maxX: number; minZ: number; maxZ: number }; polygon?: Array<[number, number]> }> } }).view;
    const lifts = (elevatorDynamicBoxes(view.elevators ?? [], view.aabbs) as Array<{ box: { id: number; minX: number; maxX: number; minY?: number; maxY?: number; minZ: number; maxZ: number } }>).map((row) => row.box);
    const exceptions: ExactException[] = [
      ...props.obstacles.map((box) => ({ minX: box.min[0], maxX: box.max[0], minY: box.min[1], maxY: box.max[1], minZ: box.min[2], maxZ: box.max[2] })),
      ...lifts.map((box) => ({ minX: box.minX, maxX: box.maxX, minY: box.minY, maxY: box.maxY, minZ: box.minZ, maxZ: box.maxZ })),
    ];
    const bareWalls = exactWallRects(dag, place, 0, HEIGHT);
    const bareExceptions = exactExceptionRects(exceptions, place, 0, HEIGHT);
    let minimum = Infinity;
    for (const region of hall.regions) {
      for (let i = 0; i < region.polygon.length; i += 1) {
        const a = region.polygon[i]!;
        const b = region.polygon[(i + 1) % region.polygon.length]!;
        const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 0.05));
        for (let k = 0; k <= steps; k += 1) {
          const t = k / steps;
          const x = a[0] + (b[0] - a[0]) * t;
          const z = a[1] + (b[1] - a[1]) * t;
          for (const rect of bareWalls) minimum = Math.min(minimum, rectDistance(x, z, rect));
          for (const rect of bareExceptions) minimum = Math.min(minimum, rectDistance(x, z, rect));
        }
      }
    }
    assert.ok(minimum >= RADIUS - 2e-3, `the v2 hall minimum region-edge clearance is ${minimum}`);

    // The 518/486 cases: the v2 outside path exists at the 9 seat targets and
    // the 486 starts/targets (the 519 v1 outside-only data; the bot v2 is 527/528).
    const targets: Array<{ from: { x: number; z: number }; to: { x: number; z: number } }> = [
      { from: { x: -19.36, z: -1.53 }, to: { x: -61.08, z: 47.22 } },
      { from: { x: 22.81, z: 1.8 }, to: { x: -38.96, z: 46.24 } },
      { from: { x: 23.06, z: -2.12 }, to: { x: -39.73, z: 10.14 } },
      { from: { x: -19.87, z: 1.84 }, to: { x: -31.56, z: -7.89 } },
      { from: { x: -19.1, z: -5.45 }, to: { x: 26.1, z: -0.65 } },
      { from: { x: 22.3, z: 5.16 }, to: { x: 4.97, z: 11.49 } },
      { from: { x: -20.07, z: 5.21 }, to: { x: 36.91, z: 27.32 } },
      { from: { x: 22.1, z: 8.54 }, to: { x: 22.86, z: 10.59 } },
    ];
    for (const target of targets) {
      const path = findRegionPathV2(outside, [target.from.x, 0, target.from.z], [target.to.x, 0, target.to.z]);
      assert.ok(path, `no v2 outside path for ${target.from.x},${target.from.z} -> ${target.to.x},${target.to.z}`);
    }
    const stuck: Array<{ from: [number, number, number]; to: [number, number, number] }> = [
      { from: [8.69, 0, 11.55], to: [-14.67, 0, 30.52] },
      { from: [-5.0, 0, 20.45], to: [-13.47, 0, 29.32] },
      { from: [34.97, 0, -4.29], to: [-14.67, 0, 28.12] },
      { from: [-25.56, 0, 32.46], to: [-47.15, 0, 31.66] },
    ];
    for (const pair of stuck) {
      const path = findRegionPathV2(outside, pair.from, pair.to);
      assert.ok(path, `no v2 outside path for the 486 start ${pair.from[0]},${pair.from[2]}`);
    }

    // The v2 frame + the v1 frame compatibility.
    const hash = "a".repeat(64);
    const v2Frame = parseRegionsFrameV2({ t: "regions", v: 2, hash, regions: v2Raw });
    assert.ok(v2Frame);
    assert.equal(v2Frame!.regions.version, 2);
    assert.equal(parseRegionsFrame({ t: "regions", v: 2, hash, regions: v2Raw }), undefined);
    const v1Frame = parseRegionsFrame({ t: "regions", v: 1, hash, regions: v1Raw });
    assert.ok(v1Frame);

    // The host accepts/loads the v2 regions (the manifest compile + the parser;
    // the host frame version is derived from the loaded version).
    const base = nodeGameFiles(arena);
    const files: GameFiles = {
      text: (ref) => ref === "./web/game/regions.json" ? v2Text : base.text(ref),
      bytes: (uri) => base.bytes(uri),
    };
    const loaded = loadArena(files);
    assert.equal(loaded.regions?.version, 2);
    assert.ok((loaded.regions as BakedRegionsFileV2).places.length === 108);
    assert.ok(Array.isArray(npcPatrolPlaces(loaded, "a")));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

