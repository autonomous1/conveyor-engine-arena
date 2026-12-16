// ARCHITECTURE: R1c-1 — the low-level movement service behind the 338 boundary.
//   The 338 `NavTarget`/`NavState`/`Navigator` types are retained for R1c-2;
//   this slice wires the low-level walk/stand/follow/thread/use helpers and the
//   brain's `begin*` adapters. It does not wire the target union, the beginDoor
//   rank chain or the fallback deletion.
// Wiring: the brain builds one LowLevelNav per run with the explicit low-level
//   state; the `begin*` machines call its methods; the 327 `crossPortal` seam
//   (navigate.ts) uses the same walk helper; the brain keeps the goal/plan and
//   the one retry (`failedGiveUp`).
// Order: `createWalker` (the moved walk helpers) -> the low-level methods ->
//   the 338 target types; R1c-2 adds the beginDoor/target-union/fallback work.
// Invariants: the 337 2-bot/place/8-bot/16-bot rows, `committedReplans=0`,
//   `typed=busy:10`, `navRetries=6` max 1, one crossing, `alt=0`; the 327 token
//   is released on goal/abort/failure/clear; no new planner, fallback, tunable
//   or JSON/GA key. `Running`/`Walk`/`UseState`/`TickStatus` are owned by
//   `nav/types.ts`; the dependency direction is brain -> nav.
import type { BotSession } from "../connection.js";
import type { BrainDoctrine } from "../brain-json.js";
import { pressDoor, type NavContext } from "./navigate.js";
import type { FollowInput, Pose } from "../../../../src/shared/nav/follow.js";
import type { Gate } from "../../../../src/shared/nav/route.js";
import type { ScenePortal } from "../../../../src/shared/scene-graph.js";
import type { createNavCache } from "../../../../src/shared/nav/legs.js";
import { createDoorThread, createWalker, landingStand, shutNearStand, standFree, type LowLevelState } from "./move.js";
import type { Running, TickStatus, UseState, Walk } from "./types.js";

/** The current goal's stand (the 338 boundary; the R1c-2 standAt/worldState). */
export type NavStand = { key: string; x: number; y: number; z: number; yaw: number };

/** The 338 target union (retained for the R1c-2 wiring; not wired here). */
export type NavTarget =
  | { kind: "goTo"; place: string }
  | { kind: "goToDoor"; door: string; place?: string }
  | { kind: "crossPortal"; door: string; place: string }
  | { kind: "standAt"; key: string }
  | { kind: "ride"; direction: "up" | "down"; portal: string }
  | { kind: "rideTo"; shaft: string; stop: string }
  | { kind: "unlock"; door: string }
  | { kind: "pickup"; pickupId: string; movement: "pickup" | "seekHealth" | "reload" }
  | { kind: "walkPoint"; x: number; z: number; movement: "walkPoint" | "takeCover" | "retreat" };

/**
 * The explicit per-run low-level state plus the 338 optional fields. R1c-1
 * fills the low-level subset; the stand/plan/door-claim/world-state fields are
 * the R1c-2 (`beginDoor`/`beginStand`) inputs and are left optional here.
 */
export type NavState = LowLevelState & {
  plan?: unknown;
  stand?: NavStand;
  resolvedStand?: NavStand;
  standYawSet?: boolean;
  doorClaim?: string;
  operatorId?: number;
  resolveStand?: (walked: Walk) => void;
  worldState?: () => Record<string, unknown>;
};

/** The R1c-2 target API; retained as the 338 boundary, not wired in R1c-1. */
export interface Navigator {
  navigate(target: NavTarget, pose: Pose): Running | undefined;
}

/** The low-level movement API the brain's `begin*` adapters call. */
export type LowLevelNav = NavContext & {
  here: () => string | undefined;
  gate: (portal: ScenePortal) => Gate;
  cache: ReturnType<typeof createNavCache>;
  walkPlace: (place: string, pose: Pose) => Walk | undefined;
  walkPoint: (pose: Pose, target: { x: number; y: number; z: number }, omit: ReadonlySet<string>) => Walk | undefined;
  standFor: (doorId: string, want: string | undefined, pose: Pose) => { x: number; y: number; z: number } | undefined;
  followFor: (walked: Walk) => ReturnType<ReturnType<typeof createWalker>["makeFollow"]>;
  threadFor: (geometry: Parameters<typeof createDoorThread>[0]) => ReturnType<typeof createDoorThread>;
  useDoor: (doorId: string, use: UseState, current: Pose, now: number, unlock?: boolean) => TickStatus;
  standFree: typeof standFree;
  landingStand: typeof landingStand;
  shutNearStand: typeof shutNearStand;
};

/**
 * Build the low-level service for one brain run. `state` is the low-level subset
 * of the 338 `NavState`; the walk helpers are the moved `createWalker` functions;
 * `useDoor` wraps the existing `pressDoor`; `threadFor` is the moved
 * `createDoorThread`. No target-union wiring and no beginDoor rank chain.
 */
export function createLowLevelNav(state: NavState): LowLevelNav {
  const walker = createWalker(state);
  return {
    session: state.session,
    doctrine: state.doctrine,
    clock: state.clock,
    log: state.log,
    send: state.send,
    walkToPoint: walker.walkToPoint,
    here: state.here,
    gate: state.gate,
    cache: state.cache,
    walkPlace: walker.walkToPlace,
    walkPoint: walker.walkToPoint,
    standFor: walker.chooseStand,
    followFor: walker.makeFollow,
    threadFor: createDoorThread,
    useDoor: (doorId, use, current, now, unlock = false) =>
      pressDoor(state.session, doorId, use, current, now, state.send, state.doctrine.movement.useWaitMs, unlock),
    standFree,
    landingStand,
    shutNearStand,
  };
}
