// ARCHITECTURE: Boot loader: compile the installed game and build the
//   authoritative world, view, scene graph, regions, wander agents, and the raw
//   exact static DAG.
// Wiring: main.ts calls `loadArena`; game.ts, arena-host.ts, bot-sense.ts, and
//   bot-brain.ts consume `LoadedArena`; the view's AABBs are the host collision
//   set and the spatialDag is the raw baked mesh.
// Invariants: the view AABBs are the host collision set; the spatialDag and
//   view.spatialDag are the raw exact bake (no AABB replacement).
import { AuthoritativeWorld, applyStaticWorldDefinition } from "conveyor-engine-world";
import type { GameFiles } from "./game-files.js";
import { loadInstalledGame } from "./load-game.js";
import { nodeGameFiles } from "./game-files-node.js";
import { loadSpatialDAG, type SpatialDAG } from "../shared/spatial-dag.js";
import type { ArenaView } from "../shared/arena-view.js";
import type { Movement } from "../shared/movements.js";
import type { SceneGraph } from "../shared/scene-graph.js";
import type { BakedRegionsFile, BakedRegionsFileV2 } from "../shared/nav/regions.js";

/**
 * Wander Agent type.
 */
export type WanderAgent = {
  id: number;
  heading: number;
  gait: string;
  nextTurn: number;
  speeds: Record<string, number>;
  /** Human pad. Unset pawns wander on `spawnPoints`. */
  role?: "player";
  /**
   * The pad's faction, inherited at spawn.
   * @invariant A player respawns on a pad whose `team` equals this (test: a_dead_player_respawns_on_a_pad_of_its_own_team).
   */
  team?: string;
  /** Sampled baked-region goal. Absent on the heading roll and while idle after a failed sample. */
  goal?: { x: number; y: number; z: number };
  /** Waypoints for `goal`. The follower in the wander loop consumes these. */
  path?: ReadonlyArray<readonly [number, number, number]>;
  /**
   * A bot brain's claim. While set, `steerUnownedWander` walks to `goal` instead of sampling one.
   * `openDoors`: plan through shut unlocked doors. The brain presses each one as the bot reaches it.
   * `stance: "angry"` is FightBack. Close to the goal, the pawn stands and faces. Farther, it walks.
   */
  override?: {
    goal: { x: number; y: number; z: number };
    openDoors?: boolean;
    gait?: "walk" | "run";
    stance?: "angry";
  };
  /** The last claimed walk ended this way. The brain reads it and clears it. */
  followEnd?: "arrived" | "stuck";
};

/**
 * Loaded Arena type.
 */
export type LoadedArena = {
  world: AuthoritativeWorld;
  agents: WanderAgent[];
  view: ArenaView;
  /** Human pads. Wander pawns are not created here. */
  playerSpawns: ReadonlyArray<{ id: string; x: number; y: number; z: number; yaw: number; team?: string }>;
  /** Privileged places and portals. Absent when the manifest has no `scene.sceneGraph`. */
  sceneGraph?: SceneGraph;
  /** Privileged baked regions (the 519 v1 rect or the 526 v2 exact). Absent when no `scene.regions`. */
  regions?: BakedRegionsFile | BakedRegionsFileV2;
  /** Static spatial DAG from the raw `web/game/spatial-dag.json` (exact bake). */
  spatialDag?: SpatialDAG;
};

/**
 * Loads Arena.
 * @invariant The loaded `spatialDag`/`view.spatialDag` is the raw exact bake,
 *            not an AABB replacement; the view AABBs remain the collision set
 *            (test: exact_dag_is_the_raw_bake).
 */
export function loadArena(files?: GameFiles, env?: Record<string, string | undefined>): LoadedArena {
  const game = loadInstalledGame(files, env);
  const world = new AuthoritativeWorld({ worldVersion: game.view.world });
  world.pawnHeight = game.view.pawnHeight;
  applyStaticWorldDefinition(world, game.definition);
  const bots = game.view.npcModelChoices?.length ? game.view.npcModelChoices : game.view.modelChoices;
  const humans = game.view.modelChoices;
  const playerSpawns = (game.view.playerSpawns ?? []).map((spawn) => ({
    id: spawn.id,
    x: spawn.x,
    y: 0,
    z: spawn.z,
    yaw: spawn.yaw,
    ...(spawn.team === undefined ? {} : { team: spawn.team }),
  }));
  const agents: WanderAgent[] = [
    ...game.definition.spawnPoints.map((spawn, index) => spawnAgent(world, game, spawn, bots[index % bots.length] ?? humans[0] ?? "grok-bot", index, "walk")),
    ...playerSpawns.map((spawn, index) => spawnAgent(
      world,
      game,
      spawn,
      humans[0] ?? "grok-bot",
      game.definition.spawnPoints.length + index,
      "idle",
      "player",
      spawn.team,
    )),
  ];
  world.commit(0n);
  let spatialDag: SpatialDAG | undefined;
  try {
    const text = files?.text("./web/game/spatial-dag.json") ?? nodeGameFiles().text("./web/game/spatial-dag.json");
    if (text) {
      const raw = JSON.parse(text) as { hash?: unknown };
      const dag = loadSpatialDAG(raw);
      if (dag && typeof raw.hash === "string") {
        spatialDag = dag;
        game.view.spatialDag = raw;
        game.view.spatialDagHash = raw.hash;
      }
    }
  } catch {
    // The flat collision world remains the fallback in this slice.
  }
  return {
    world,
    agents,
    view: game.view,
    playerSpawns,
    ...(game.sceneGraph ? { sceneGraph: game.sceneGraph } : {}),
    ...(game.regions ? { regions: game.regions } : {}),
    ...(spatialDag ? { spatialDag } : {}),
  };
}

function spawnAgent(
  world: AuthoritativeWorld,
  game: ReturnType<typeof loadInstalledGame>,
  spawn: { x: number; y: number; z: number },
  assetKey: string,
  index: number,
  gait: Movement,
  role?: "player",
  team?: string,
): WanderAgent {
  const id = world.createEntity(0n, { type: "pawn", shape: "capsule", assetKey }, index + 1);
  world.enqueue({
    kind: "setTransform",
    entity: id,
    position: { x: spawn.x, y: spawn.y, z: spawn.z },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    scale: { x: 1, y: 1, z: 1 },
  });
  world.enqueue({ kind: "setBounds", entity: id, radius: game.view.pawnRadius });
  const animations = game.view.characters.find((character) => character.id === assetKey)?.animations;
  const speeds = Object.fromEntries(
    (Object.entries(animations ?? {}) as Array<[Movement, { speed: number }]>).map(([movement, entry]) => [movement, entry.speed]),
  ) as Record<Movement, number>;
  return {
    id,
    heading: index === 0 ? 0.4 : 2.2,
    gait,
    nextTurn: 10 + index * 8,
    speeds,
    ...(role ? { role } : {}),
    ...(team === undefined ? {} : { team }),
  };
}
