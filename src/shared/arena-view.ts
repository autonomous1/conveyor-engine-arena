/**
 * What the server derived from the game manifest and serves to the client.
 * The client renders this. It does not author collision or rules.
 *
 * `authoritativeHash` is the engine static-world hash (collision, spawns, bounds,
 * and the stable visual-layout bytes). Swapping a texture or model file changes
 * `presentationHash` only, so the handshake does not force a reconnect.
 * Changing collision, spawns, bounds, or which asset id a surface uses changes
 * `authoritativeHash` and does force a reconnect.
 * Room lights change `presentationHash` only.
 */
// ARCHITECTURE: The manifest projection the host serves and the client renders:
//   arena, doors, elevators, pickups, lights, sounds, and sprites.
// Wiring: server/game-manifest.ts builds it; server/world-loader.ts and
//   server/game.ts read it; client/arena-scene.ts, client/boot.ts, and
//   client/net.ts render it.
import type { ProfileRing } from "./building-profile.js";
import type { Movement } from "./movements.js";
import type { PickupKind, PickupPlacement } from "./pickups.js";
import type { ShadowQuality } from "./shadows.js";

/**
 * Backdrop Shape type.
 */
export type BackdropShape = "cylinder" | "dome";

/**
 * `speed` is the wander gait ratio on the host.
 * @why `referenceSpeed` (m/s the feet travel at 1x on the unscaled model) and
 *      the time-scale clamp are client-only.
 */
export type CharacterAnimation = {
  clip: string;
  speed: number;
  referenceSpeed?: number;
  minTimeScale?: number;
  maxTimeScale?: number;
};
/**
 * Prop type.
 */
export type Prop = {
  id: string;
  idNum: number;
  model: string;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
  /** Asset animation key, such as `"idle"`. Absent when the prop does not play a clip. */
  animation: string | undefined;
  /** Asset clip table. The client plays `animations[animation].clip`. */
  animations?: Record<Movement, CharacterAnimation>;
  /** Placement position. Set when the prop comes from a placements file. */
  position?: [number, number, number];
  /** Degrees about +Y, the same quarter turn as a baked placement. */
  yaw?: number;
  /** Uniform scale: asset.scale * placement.scale. */
  scale?: number;
  /** Placement type when this prop is consumed: ammo, health, or weapon. Scenery omits it. */
  type?: PickupKind;
  /** Asset id equipped when `type` is weapon. */
  weapon?: string;
};

/**
 * Clip name for a prop, from `animations[animation].clip`.
 * @post Absent when the prop is still.
 */
export function propClipName(prop: {
  animation: string | undefined;
  animations?: Partial<Record<string, { clip: string }>>;
}): string | undefined {
  if (!prop.animation || !prop.animations) return undefined;
  const clip = prop.animations[prop.animation]?.clip;
  return clip || undefined;
}

/**
 * One elevator cab. `stops` are world y, ascending. `polygon` is the cab
 * footprint in world XZ. `landings` is one point per stop, outside the door.
 */
export type ArenaElevator = {
  id: string;
  stops: number[];
  speed: number;
  waitS: number;
  polygon: Array<[number, number]>;
  landings: Array<[number, number, number]>;
  /** Room placement that rides with the cab. Absent for an unbound shaft. */
  room?: string;
  /** Building placement id from the bake. */
  building?: string;
};

/**
 * One room light. `color` is `#rrggbb`. A rect carries `yaw`, `width`, and `height`.
 */
export type ArenaLight = {
  id: string;
  type: "point" | "rect";
  position: [number, number, number];
  color: string;
  intensity: number;
  /** Point distance. Absent is unlimited (`0` on the client). */
  range?: number;
  /** Degrees about +Y. 0, 90, 180, or 270. Rect lights set it. */
  yaw?: number;
  width?: number;
  height?: number;
};

/**
 * Arena View type.
 */
export type ArenaView = {
  bundleId: string;
  bundleVersion: string;
  authoritativeHash: string;
  presentationHash: string;
  collisionContentHash: string;
  world: string;
  bounds: { minX: number; maxX: number; minY: number; maxY: number; minZ: number; maxZ: number };
  /** Omitted when the manifest has no floor block. */
  floor?: { y: number; texture: string };
  walls: Array<{
    face: "north" | "south" | "east" | "west";
    minX: number;
    maxX: number;
    minZ: number;
    maxZ: number;
    height: number;
    model: string;
    /** World meters. Omitted on an old manifest: the face anchor. */
    position?: [number, number, number];
    /** Degrees about +Y, the same y-up-90 turn as a baked placement. Omitted: the face anchor. */
    yaw?: number;
    /** Uniform visual scale. Omitted: 1. This is the baked stencil scale, not a fit to the wall span. */
    scale?: number;
  }>;
  /** Instances loaded from `scene.placements`. The mesh uses this scale, not the asset scale. */
  buildings: Array<{
    id: string;
    model: string;
    position: [number, number, number];
    yaw: number;
    scale: number;
    /**
     * SVG outline in model space, unscaled, around the model origin.
     * Model +X and +Z. Absent when this placement has no path.
     * Not part of either content hash.
     */
    profile?: ProfileRing[];
    /** Degrees. The SVG group yaw, before the mesh quaternion. */
    authorYaw?: number;
  }>;
  /** Omitted when the manifest has no sky block. */
  sky?: { kind: "sky-dome"; texture: string; shape: BackdropShape; radius: number; height: number };
  /** Omitted when the manifest has no cityscape block. */
  cityscape?: { texture: string; shape: BackdropShape; radius: number; height: number };
  /** Omitted when the manifest has no shadows block. */
  shadows?: { quality: ShadowQuality };
  /**
   * How long a door leaf takes to swing, from `scene.doorSwing`. Client animation only:
   * the host opens and closes a door at once. Absent means 400 ms each way.
   */
  doorSwing?: { openMs: number; closeMs: number };
  /**
   * Character spawn and despawn effects, from `scene.characterBeam`. Client visuals and sounds
   * only. Absent: characters appear and go at once, with no beam.
   */
  characterBeam?: ArenaCharacterBeam;
  props: Array<Prop>;
  /**
   * Placements the host can remove. Ids are strings. Decorative props are absent.
   * The bounds are the prop AABB already drawn for that placement.
   */
  pickups?: PickupPlacement[];
  /**
   * Local prop clips. Props are string ids, not entities, so this is not a world command.
   * The host does not run the mixer. Each client plays the same clip.
   */
  propClips?: Array<{ id: string; clip: string }>;
  /**
   * Hinged panels from a doors placements file. `model` is that placement's
   * GLB uri, the same lookup a prop uses. The file faces out on +Z with the
   * hinge at the mesh origin. Placement yaw is the wall face, applied once.
   * `open` yaws only the hinge node. The frame stays on that yaw. There is no AABB.
   * `locked` starts the leaf shut until the pawn uses `key`. Neither field is a collider.
   */
  doors: Array<{
    id: string;
    model: string;
    position: [number, number, number];
    yaw: number;
    hinge: "left" | "right";
    size: [number, number, number];
    open: boolean;
    /** Absent or false: `open` toggles. True: the host starts the leaf shut. */
    locked?: boolean;
    /** Pickup placement id. The host reads it only while `locked` is true. */
    key?: string;
  }>;
  characters: Array<{ id: string; model: string; scale: number; animations: Record<Movement, CharacterAnimation> }>;
  /** Human-selectable character ids, in `player.clientPlayer.modelChoices` order. */
  modelChoices: string[];
  /** Wander-pawn character ids from `player.npcPlayer.modelChoices`. Absent when bots use `modelChoices`. */
  npcModelChoices?: string[];
  /** Client players may take prop pickups (`player.clientPlayer.pickupProps`). Absent: true. */
  clientPickupProps?: boolean;
  /** NPC wander pawns may take prop pickups (`player.npcPlayer.pickupProps`). Absent: true. */
  npcPickupProps?: boolean;
  /**
   * Model URIs whose asset says `"instance": "static"`. Repeated placements of
   * one of these share one InstancedMesh per source mesh. URIs absent from this
   * list are cloned. Skinned pawns are never instanced, even if listed.
   */
  staticModels: string[];
  /**
   * `minY` / `maxY` are present when the obstacle has a vertical span.
   * `mesh` is set for a prop obstacle (`<id>-box`). The host min/max stay the
   * mesh bounds. The debug wireframe draws that box slightly larger.
   * `source` is that obstacle's placement id, such as `cover-crate-2-9-box`,
   * or the elevator's dynamic label (`lift:<id>`). It is not part of the
   * collision hash. A taken pickup removes its box. The host's `blockedBy`
   * maps the kernel obstacle id to this source.
   */
  aabbs: Array<{ id: number; minX: number; maxX: number; minZ: number; maxZ: number; minY?: number; maxY?: number; mesh?: boolean; source?: string }>;
  /** Raw baked spatial DAG. The flat `aabbs` stay until tasks 60/61. */
  spatialDag?: unknown;
  /** Hash of `spatialDag`. Not part of `authoritativeHash` in this slice. */
  spatialDagHash?: string;
  pawnRadius: number;
  pawnHeight: number;
  /**
   * Spawn marks for the scene map. `yaw` is degrees about +Y, the same number
   * the placements file stores. Omitted on a host that predates the map.
   * Not part of either content hash.
   */
  spawns?: Array<{ id: string; x: number; z: number; yaw: number }>;
  /**
   * Human pads from `scene.playerSpawnPoints`. Wander spawns stay in `spawns`.
   * `team` is the pad's faction, from the baked `team`; an unteamed map omits it.
   * Not part of either content hash.
   */
  playerSpawns?: Array<{ id: string; x: number; z: number; yaw: number; team?: string }>;
  /**
   * Room lights from `scene.lights`. Empty when that field is absent.
   * Part of `presentationHash` only.
   */
  lights: ArenaLight[];
  /**
   * Elevator cabs from `scene.elevators`. Omitted when there are none.
   * Not part of either content hash.
   */
  elevators?: ArenaElevator[];
  /**
   * Thrown grenade mesh. Absent when the manifest has no `grenade` model.
   */
  grenade?: string;
  /**
   * First-contact mode for the bound grenade launcher, from the `grenade` model's
   * `projectile.impact`. `"explode"` detonates on the first surface or pawn.
   * `"bounce"` is the toss (one bounce, then a stop). Absent: the host uses `"explode"`.
   * Not part of either content hash.
   */
  grenadeImpact?: "explode" | "bounce";
  /**
   * Direct-hit damage for a grenade, from the `grenade` model's `projectile.damage`.
   * Absent: the host uses half of max health. Not part of either content hash.
   */
  grenadeDamage?: number;
  /**
   * Grenade blast sprite sheet from the `grenade-explosion` texture asset and its `sprite` block.
   * Absent when the manifest has no such asset. Not part of either content hash.
   */
  explosion?: ArenaExplosionSheet;
  /**
   * Laser hit sprite sheet from the `laser-impact` texture asset and its `sprite` block.
   * Absent when the manifest has no such asset or the optional file is missing; the client
   * then uses `explosion`. Not part of either content hash.
   */
  laserImpact?: ArenaExplosionSheet;
  /**
   * Surface grenade blast sprite sheet from the `grenade-surface-explosion` texture
   * asset and its `sprite` block. Absent when the manifest has no such asset or the
   * optional file is missing; the client then uses `explosion`. Not part of either
   * content hash.
   */
  surfaceExplosion?: ArenaExplosionSheet;
  /**
   * Sound effects from the `audio` assets `laser-blast`, `grenade-launch`, `grenade-blast`, `crate-pickup`, `key-pickup`, `medkit-pickup`, `door-open`, `door-close`, `elevator-start`, `beam-spawn-sfx`, and `beam-despawn-sfx`
   * and their `sound` blocks. A key is absent when the manifest has no such asset.
   * Not part of either content hash.
   */
  sounds?: ArenaSounds;
  /**
   * Multiplayer socket for a static client. `ws:` or `wss:` only.
   * Absent: the page origin. The solo build ignores it and uses an in-tab host.
   * Not part of either content hash.
   */
  wsUrl?: string;
  /**
   * Set when the host process was started with `ARENA_NOCLIP=1`.
   * The client shows the Noclip switch only then. Not part of either content hash.
   */
  noclip?: boolean;
  /**
   * True when the host was started with `ARENA_AUTH=required`.
   * The page asks for a key before opening the socket. Not part of either content hash.
   */
  authRequired?: boolean;
};

/**
 * The host's named collision blocker for a pawn in the latest tick. `kind`
 * names the blocker (the elevator, door, pickup, prop, pawn, bounds, or a plain
 * AABB); `component` is the world component that pushed. `push` is the signed
 * displacement along `axis`.
 */
export type BlockedBy = {
  kind: "elevator" | "door" | "pickup" | "prop" | "pawn" | "bounds" | "aabb";
  component: "aabb" | "pawn" | "bounds";
  id?: number;
  source?: string;
  axis: "x" | "z";
  push: number;
  moved: boolean;
  x: number;
  y: number;
  z: number;
};

/**
 * The live per-tick blocker carried by the host's snapshot envelope (the 435).
 * The welcome's connect-time `blockedBy` (the 431) stays separate; this field
 * is the owned pawn's live blocker in that tick and is absent when free.
 */
export type SnapshotBlockedBy = {
  blockedBy?: BlockedBy;
};

/**
 * One animated sprite sheet: frames left to right, rows top to bottom.
 */
export type ArenaExplosionSheet = {
  texture: string;
  columns: number;
  rows: number;
  frameCount: number;
  frameWidth: number;
  frameHeight: number;
  fps: number;
  /** World size of the sprite in metres (height; width is height × frame aspect). */
  size: number;
  /** Sprite size for a laser hit point, in metres. Optional `sprite.laserImpactSize`; absent means 0.8. */
  laserImpactSize?: number;
  blending: "normal" | "additive";
  /**
   * Optional sheet rotation in degrees, applied as `SpriteMaterial.rotation` (radians) on the client.
   * Beam-despawn uses 90 so its horizontal art plays as a vertical beam.
   */
  rotation?: number;
  /**
   * Surface blasts only: where the art's ground line sits, as a fraction of the frame
   * height from the bottom (0 = bottom edge). That line is placed on the impact point.
   */
  anchorY?: number;
};

/**
 * Timings in ms, plus the optional beam overlay sheets (`beam-spawn`, `beam-despawn` assets).
 * A sheet is left out when its file is absent. `size` of a sheet is its world height in metres
 * (defaults to the pawn height; frames are square, so the sprite is square).
 * @why Beam playback length is `frameCount / fps` (2 s at 48/24) and is
 *      independent of `fadeMs` (1.7 s).
 */
export type ArenaCharacterBeam = {
  /** Fade in on a spawn and fade out on a despawn. Independent of how long the beam sheet plays. */
  fadeMs: number;
  /** The despawn beam and fade-out start this long after the despawn event; the character stays still until then. */
  despawnDelayMs: number;
  /** The despawn sound plays this long after the event (0: at once). */
  despawnSoundDelayMs: number;
  /** A despawn caused by a death starts this long after the death. */
  deathHoldMs: number;
  spawn?: ArenaExplosionSheet;
  despawn?: ArenaExplosionSheet;
};

/**
 * One decoded-once sound effect. `uri` is under `/assets/`, like every other asset.
 */
export type ArenaSoundEffect = {
  uri: string;
  /** Effect gain under the master volume. 1 is unity; values above 1 boost, up to 2. */
  volume: number;
  /** Overlapping plays at once. A new play past the cap stops the oldest. */
  maxVoices: number;
  /** Other players' plays use a panner at their world point. Your own never do. */
  positional: boolean;
  /** Panner distance in metres where the gain starts to fall (inverse model). */
  refDistance: number;
  /** Pickup kinds (`ammo`, `health`, `weapon`, `key`) that play this effect when taken. */
  pickupKinds?: string[];
};

/**
 * Arena Sound Name type.
 */
export type ArenaSoundName = "laser" | "grenadeLaunch" | "grenadeBlast" | "cratePickup" | "keyPickup" | "medkitPickup" | "doorOpen" | "doorClose" | "elevatorStart" | "beamSpawn" | "beamDespawn";

/**
 * Arena Sounds type.
 */
export type ArenaSounds = Partial<Record<ArenaSoundName, ArenaSoundEffect>>;
