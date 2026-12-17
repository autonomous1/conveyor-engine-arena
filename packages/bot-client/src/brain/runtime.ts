/**
 * Task 331 R3 — the typed step runtime.
 *
 * The runtime owns the step lifecycle and the step state, separate from the
 * planner (goal/action choice) and the navigation seam (movement + typed
 * failures): one Step instance per action/target across a safe replan, the
 * committed-crossing guard, the target-change cancellation and the one retry.
 */
// ARCHITECTURE: the step lifecycle/state owner: one typed Step per action/target across replans, the
//   committed-crossing guard, the target-change cancellation and the one failed-step retry; the planner
//   keeps choosing goals and plans and the nav seam keeps owning movement/typed failures.
// Wiring: brain.ts builds one runtime per run (`createStepRuntime`) and resolves every plan step through
//   `resolve`; the nav seam returns the Running the runtime wraps as a Step; the seam's onGoal/onAbort
//   hooks release the portal token.
// Order: built once before the run loop; the active step is resolved after each plan and ticked by the
//   brain; a replan never recreates a same-target instance.
// Invariants: one live instance per action/target; a same-target replan keeps the instance and its state;
//   a target change cancels and creates; a committed crossing survives a safety/threat/door/pickup
//   replan, and `suppress` holds those four triggers before the planner while it is committed;
//   failed and stuck share one retry per action/target and the second result returns to the planner;
//   an exhausted action/target persists for the run (the planner chooses a different action/target;
//   the exhausted entry is never re-created), while a pending retry is cancelled by a target change.
import type { Running } from "../nav/types.js";

/**
 * The R3 typed step: today's Running plus the crossing's committed flag.
 * @invariant The runtime owns the flag; the seam's onGoal/onAbort hooks release the token
 *            (test: committed_abort_hook).
 */
export type Step = Running & {
  /** True while the step is a committed crossing the runtime protects from the four replan reasons. */
  committed: boolean;
};

/** The replan reasons a committed crossing may not be replaced by (the research §4 contract). */
export const PROTECTED_REPLANS: readonly string[] = ["safety", "threat", "door", "pickup"];

/**
 * The crossing actions: the crossing step and its approach. The brain's old crossing guards
 * (goToDoor/crossPortal) and the R0 `goTo:outside` walk-back are the same set.
 * @post True for crossPortal, goToDoor and goTo:outside; false otherwise.
 */
export function isCrossingStep(kind: string, arg: string): boolean {
  return kind === "crossPortal" || kind === "goToDoor" || (kind === "goTo" && arg === "outside");
}

/** The plan step the brain asks the runtime to resolve against the active instance. */
export type ResolveInput = {
  /** The plan's step id. */
  id: string;
  kind: string;
  arg: string;
  /** The replan reason that chose this plan (`initial`/`safety`/…); only the four protected reasons matter. */
  reason: string;
  /** The binder: called only when a new instance is needed. */
  create: () => Running | undefined;
};

/** The resolve result: kept/created, unavailable (the binder refused), or exhausted. */
export type ResolveOutcome =
  | { status: "created"; step: Step; retried: boolean }
  | { status: "kept"; step: Step }
  | { status: "unavailable" }
  | { status: "exhausted" };

/** The per-run runtime: resolve the plan step, suppress protected replans, and own the active instance. */
export type StepRuntime = {
  /** Resolve the plan's next action against the active step; see the header invariants. */
  resolve(input: ResolveInput): ResolveOutcome;
  /** The step reported `failed`: one retry per step on the shared failed/stuck budget, the second returns to the planner. */
  failed(step: Step): "retry" | "exhausted";
  /** The step reported `stuck`: the same one-retry budget as `failed` (first retries, second exhausts). */
  stuck(step: Step): "retry" | "exhausted";
  /**
   * A replan trigger fired while the active step is a committed crossing: hold the four
   * protected reasons (true, logs `STEP hold`) before the planner runs; false otherwise.
   */
  suppress(reason: string): boolean;
  /** The step completed: drop its entry. */
  done(step: Step): void;
  /** The mission ended: abort the active step (its token-release hook). */
  abort(reason: string): void;
  /** The active step, if any. */
  active(): Step | undefined;
};

/** The runtime's construction options: the log sink plus the crossing/protected-replan overrides. */
export type StepRuntimeOptions = {
  log: (line: string) => void;
  /** Crossing test override; defaults to `isCrossingStep`. */
  isCrossing?: (kind: string, arg: string) => boolean;
  /** Protected replan reasons; defaults to PROTECTED_REPLANS. */
  protectedReplans?: readonly string[];
};

type Entry = {
  kind: string;
  arg: string;
  /** The active instance, if one is attached. */
  step?: Step;
  /** Failed-step retries used (0 or 1). */
  retries: number;
  /** The failed-step retry budget is exhausted. */
  exhausted: boolean;
};

/**
 * Build the step runtime for one brain run.
 * @post One map keyed by the action/target; the active instance survives a same-target replan and a
 *       protected replan while it is a committed crossing.
 */
export function createStepRuntime(options: StepRuntimeOptions): StepRuntime {
  const { log } = options;
  const isCrossing = options.isCrossing ?? isCrossingStep;
  const protectedReplans = new Set(options.protectedReplans ?? PROTECTED_REPLANS);
  const entries = new Map<string, Entry>();
  let activeKey: string | undefined;
  const keyOf = (kind: string, arg: string): string => `${kind}:${arg}`;
  const activeStep = (): Step | undefined => (activeKey === undefined ? undefined : entries.get(activeKey)?.step);
  /**
   * Retire a failed or stuck instance on the entry's shared one-retry budget.
   * @post The first result retries (retries 1, detached, `STEP retry`); the second marks the
   *       entry exhausted (`STEP abort ... reason=exhausted`) and the action/target is refused.
   */
  const retire = (step: Step, reason: "failed" | "stuck"): "retry" | "exhausted" => {
    const key = keyOf(step.kind, step.arg);
    const entry = entries.get(key);
    if (entry === undefined || entry.step !== step) return "exhausted";
    entry.step = undefined;
    if (activeKey === key) activeKey = undefined;
    if (entry.retries < 1) {
      entry.retries = 1;
      log(`STEP retry id=${step.id} attempt=2 reason=${reason}`);
      return "retry";
    }
    entry.exhausted = true;
    log(`STEP abort id=${step.id} reason=exhausted`);
    return "exhausted";
  };

  return {
    resolve(input) {
      const active = activeStep();
      if (active !== undefined && activeKey !== undefined) {
        if (active.kind === input.kind && active.arg === input.arg) {
          log(`STEP keep id=${input.id} reason=${input.reason}`);
          return { status: "kept", step: active };
        }
        // A committed crossing is not replaceable by a safety/threat/door/pickup replan.
        if (active.committed && protectedReplans.has(input.reason)) {
          log(`STEP keep id=${active.id} reason=${input.reason} committed=1`);
          return { status: "kept", step: active };
        }
        // Target change: cancel the old instance (its onAbort releases a held token) and create.
        log(`STEP abort id=${active.id} reason=${active.committed ? "committed" : "target"}`);
        active.onAbort?.();
        entries.delete(activeKey);
        activeKey = undefined;
      }
      const key = keyOf(input.kind, input.arg);
      // R3d: a different target cancels a pending retry of another action/target, but an
      // exhausted action/target persists for the run (the one-retry is per action/target
      // across the run; the planner must choose a different action, never re-create this one).
      for (const other of [...entries.keys()]) {
        if (other === key) continue;
        const row = entries.get(other);
        if (row !== undefined && !row.exhausted) entries.delete(other);
      }
      let entry = entries.get(key);
      if (entry === undefined) {
        entry = { kind: input.kind, arg: input.arg, retries: 0, exhausted: false };
        entries.set(key, entry);
      }
      if (entry.exhausted) {
        log(`STEP refuse id=${input.id} reason=exhausted`);
        return { status: "exhausted" };
      }
      const run = input.create();
      if (!run) return { status: "unavailable" };
      const step = run as Step;
      step.committed = isCrossing(input.kind, input.arg);
      entry.step = step;
      activeKey = key;
      if (step.committed) log(`STEP commit id=${input.id} kind=${input.kind} arg=${input.arg}`);
      log(`STEP create id=${input.id} kind=${input.kind} retried=${entry.retries > 0 ? 1 : 0}`);
      return { status: "created", step, retried: entry.retries > 0 };
    },

    failed(step) {
      return retire(step, "failed");
    },

    stuck(step) {
      return retire(step, "stuck");
    },

    suppress(reason) {
      const active = activeStep();
      if (active === undefined || !active.committed || !protectedReplans.has(reason)) return false;
      log(`STEP hold id=${active.id} reason=${reason} committed=1`);
      return true;
    },

    done(step) {
      const key = keyOf(step.kind, step.arg);
      const entry = entries.get(key);
      if (entry?.step === step) entries.delete(key);
      if (activeKey === key) activeKey = undefined;
    },

    abort(reason) {
      const active = activeStep();
      if (active === undefined) return;
      log(`STEP abort id=${active.id} reason=${reason}`);
      active.onAbort?.();
      if (activeKey !== undefined) entries.delete(activeKey);
      activeKey = undefined;
    },

    active: activeStep,
  };
}
