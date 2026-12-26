// ARCHITECTURE: The navigation seam's step/walk/thread types (the R1c-1 type owner).
// Wiring: `move.ts`, `service.ts` and `navigate.ts` import these types; `brain.ts` re-exports `Running`/`TickStatus`/`Walk`/`UseState`/`DoorThreadGeometry`/`DoorThreadStep` for the existing test surface.
// Order: type-only module; no runtime state.
// Invariants: the types have one owner here; the dependency direction is brain -> nav; `TickStatus` remains the one step-result vocabulary.
import type { Grid } from "../../../../src/shared/nav/grid.js";
import type { Passage } from "../../../../src/shared/nav/follow.js";
import type { Pose } from "../../../../src/shared/nav/follow.js";
export type { Pose };
import type { NavFailureReason } from "./failures.js";

/** A world-space point (x, y, z). */
export type Triple = [number, number, number];

/** The one step-result vocabulary. */
export type TickStatus = "running" | "done" | "failed" | "stuck";

/** One active navigation step: its identity, tick and the goal/abort/failure hooks. */
export type Running = {
  id: string;
  /** The binder that built it, and its raw argument: the executor's typed binding (177). */
  kind: string;
  arg: string;
  moving: boolean;
  started: number;
  tick(pose: Pose, tick: number, now: number): TickStatus;
  onDone?: () => void;
  /** R1: the crossing's token is released when the brain's goal completes. */
  onGoal?: () => void;
  /** R1: the crossing's token is released when the mission aborts/times out. */
  onAbort?: () => void;
  /** R1: the typed failure the seam reported (the log line is emitted by the seam). */
  failure?: NavFailureReason;
};

/** A planned walk: the path points, grid, door and the optional passage/thread data. */
export type Walk = {
  points: Triple[];
  grid: Grid;
  doorId?: string;
  /** 214: a shut door blocks the point route; the walk is to its near side. */
  door?: { id: string; target: { x: number; y: number; z: number } };
  /** 257: open door strips the follower may cross on this walk's 0.25 m grid. */
  passages?: Passage[];
  /** 267: the open door's threading corridor, if the walk crosses one. */
  thread?: DoorThreadGeometry;
};

/** The use-press state machine (one press, then the optional second press). */
export type UseState = {
  started: number;
  sent: boolean;
  second: boolean;
  secondAt: number;
};

/** The 267 door-thread corridor geometry (the wall normal, gap and side). */
export type DoorThreadGeometry = {
  doorId: string;
  /** The clear wall gap at the portal line (min with the portal width). */
  gap: number;
  /** The free half-width `(gap - 2·radius)/2 - 0.005` (the 5 mm inset). */
  half: number;
  ax: number;
  az: number;
  ux: number;
  uz: number;
  nx: number;
  nz: number;
  wallX: number;
  wallZ: number;
  /** +1 when the crossing runs along +u; -1 along -u. */
  side: 1 | -1;
};

/** One thread tick's input and diagnostics. */
export type DoorThreadStep = {
  entered: boolean;
  done: boolean;
  failed?: string;
  moveX: number;
  moveZ: number;
  yaw: number;
  lat: number;
  strafe: number;
  scale: number;
  rethread: number;
};
