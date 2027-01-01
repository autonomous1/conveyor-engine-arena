/**
 * 20 Hz executor. A GOAP plan becomes a route, a grid path, and world-space inputs.
 * Node-free: the same loop can run in the browser. The CLI owns sockets and argv.
 */
// ARCHITECTURE: The thin bot entry and mission loop: goal claim, the R3 step runtime/step binding wiring,
//   the R4 module composition (sense/policy/planner/steps), the team door pin and the crossing guard,
//   the public entry (runMission/runBrain/claimGoal/patrolLegOutcome) and the 50-name re-export surface;
//   the R5-363 stuck-`dt` duration instrumentation, the R5 314 INCOMING log and the R5 315
//   underFire (hp drop || incoming) line live here; the R5 371 operatorId pass to
//   groundMission/teamCentroid is wired here.
// Wiring: runMission/runBrain from the CLI and live tests; it drives BotSession input/world and builds one
//   mission sense (createMissionSense), the policy/grounding calls (combatFactsFor/groundMission), the planner
//   (choosePlan) and one step binding (createStepBinding) per run; the R3 `StepRuntime` (brain/runtime.ts)
//   resolves each plan step; the nav seam owns movement; the R4 modules own the observations (sense.ts),
//   the policy adapter/grounding (policy.ts), the plan choice (planner.ts) and the step adapters/attack
//   (steps.ts); the 359 shared stand-action half is used through the shared wiring; the R5 371
//   operatorId flows to groundMission/teamCentroid and the R5 314 INCOMING line reads the world's laser fact.
// Order: a step result is handled before a new plan — failed and stuck share the runtime's one retry; an
//   exhausted resolve waits the bounded cooldown and blocks the action/target for the run; the
//   committed-crossing suppression holds the four protected triggers before the planner; the mission's
//   watch replans on a door/pickup change, the 1 Hz threat watch or the 5 s safety, and only safety/threat
//   take the warm budget; the plan cache and the replan reasons stay in this loop.
// Invariants: the 50-name public export surface through brain.js is preserved; the plan cache and the
//   team door pin/crossing guard stay in this entry (the planner/steps do not own them); the entry imports
//   the four R4 modules and the R3 runtime; the moved invariants live in the module headers; a finished
//   crossing is not reversed within 10 s; every plan/replan/safety/deadline decision reads the injected
//   clock; one brain file travels with each session/run — no process-global doctrine/policy; the module
//   boundaries are the R4 import graph (policy→sense, planner→policy, steps/runtime→nav/shared); the
//   the stuck durations are measured from the first stuck tick (the 2 s follower window +
//   the debounce + the 1.5 s hold).
import type { BotCtx } from "../../../src/shared/bots/actions.js";
import { createBotContext } from "../../../src/shared/bots/actions.js";
import type { Action, Fact, Goal, Plan, WorldState } from "../../../src/shared/bots/goap.js";
import { buildWorldState, STAND } from "../../../src/shared/bots/state.js";
import { reach, standAt, type StandGoal } from "../../../src/shared/bots/goals.js";
import { INPUT_HZ } from "../../../src/shared/look.js";
import type { FollowInput, Pose } from "../../../src/shared/nav/follow.js";
import { createNavCache } from "../../../src/shared/nav/legs.js";
import { alternativeStandPoint, resolveStand, type DoorView, type Stand } from "../../../src/shared/nav/stand.js";
import { planRoute, type Gate } from "../../../src/shared/nav/route.js";
import type { ScenePortal } from "../../../src/shared/scene-graph.js";
import type { BotSession } from "./connection.js";
import type { Mission } from "./missions.js";
import { createNavigator, type NavStand, type Navigator, type NavState } from "./nav/service.js";
import type { Running, Walk } from "./nav/types.js";
import { dagStatsSnapshot, doorGate, pickupTaken, standFree } from "./nav/move.js";
import { STUCK_TICKS } from "./nav/follow.js";
import { createStepRuntime, type Step } from "./brain/runtime.js";
import { createMissionSense, waitForGraph, watchParts, pickupGone, angleDiff, teamCentroid } from "./brain/sense.js";
import { combatFactsFor, groundMission, satisfies } from "./brain/policy.js";
import { choosePlan } from "./brain/planner.js";
import { createStepBinding, delay, runAttack } from "./brain/steps.js";
import { DEFAULT_DOCTRINE, nearestCoverPoint, shutDoorBoxes, type BrainDoctrine, type BrainPolicy, type HpClock } from "./brain-json.js";
import { createMind, resetMind, type GoalId, type MindSense } from "../../../src/shared/bots/arbiter.js";
import { BOT_TUNING } from "../../../src/shared/bots/bot-tuning.js";
import { MAX_HP } from "../../../src/shared/health.js";
import { EYE_HEIGHT } from "../../../src/shared/look.js";
import { hasLineOfSight, hasLineOfSightDag } from "../../../src/shared/hitscan.js";
import {
  chooseFleeTarget,
  chooseWanderTarget,
  npcJudge,
  npcTuning,
  openOnlyGate,
  routeOutOpen,
  splitMix,
  type WanderSample,
} from "./nav/wander.js";

export { PROTECTED_REPLANS, createStepRuntime, isCrossingStep, type Step } from "./brain/runtime.js";
export type { Running, TickStatus, Walk, UseState, DoorThreadGeometry, DoorThreadStep } from "./nav/types.js";
export {
  THREAD_LOOKAHEAD,
  THREAD_SPEED_SCALE,
  THREAD_ENTER_M,
  THREAD_EXIT_M,
  THREAD_MAX_RETHREAD,
  THREAD_MIN_HALF,
  approachStalled,
  createDoorThread,
  doneClaimKey,
  doorThreadGeometry,
  landingStand,
  portalGap,
  pursuitStalled,
  queueGate,
  shutNearStand,
  standFree,
  dagStatsSnapshot,
} from "./nav/move.js";
export { combatFactsFor, combatActionsFor, combatGoalsFor, chooseCombatGoal, combatHeuristic, type VocabularyInput } from "./brain/policy.js";
export { actionsForGoal, heuristicFor } from "./brain/planner.js";
export { wallAhead, clampClearEnd, runAttack } from "./brain/steps.js";

const STEP_MS = 1000 / INPUT_HZ;

/** A pawn this far above its place's base stands on a raised surface (a crate top). */
/**
 * Extra walk-grid radius on the attack's point walks (`planPursuit`/`planToPoint`).
 * @why 281: the resolved pose sits at `pawnRadius` (`dist 0.392–0.408`), so a
 *      zero-margin grid lets the follower's chord graze the face; 6 cm keeps a
 *      clear cell off it without narrowing the 1.073 m door leaf.
 * @internal Exported for test/bot-grid-cell.test.ts.
 * @invariant The walk margin is 6 cm and the default 0 keeps every other grid
 *            (test: walk_clearance_widens_the_grid_radius).
 */
export const WALK_CLEARANCE = DEFAULT_DOCTRINE.movement.walkClearanceM;
// The executor timers, pursuit cadence, engagement band, retreat thresholds,
// stand/door/arrival tolerances, team spacing, the walk clearance, the queue
// hold/arrival, the probes, the claim TTLs, the waits and the plan budgets are
// doctrine (brain-json.ts DEFAULT_DOCTRINE; tasks 235/288). P0's defaults are
// exactly the constants this block used to hold; every reader below goes through
// `D.<group>.<key>`, and `WALK_CLEARANCE` is only the default's alias for the
// grid test. `DOOR_REACH 1.5` was already dead in the base tree (no reader) and
// is kept as `movement.doorReachM` unread — a finding.

/**
 * Mission tuning: timeout, local prediction, log sinks, planner expansion caps,
 * and the per-plan budget.
 */
export type BrainOptions = {
  /**
   * The clock for every plan/replan/safety/deadline decision. Default Date.now.
   * @why 291: the GA must replay the same decisions under one clock; a caller that
   *      omits it gets the wall clock (the default path is byte-equivalent).
   */
  now?: () => number;
  timeoutMs?: number;
  /** Integrate inputs locally. Default on. The browser client stays as it is. */
  predictOwned?: boolean;
  log?: (line: string) => void;
  error?: (line: string) => void;
  onTick?: () => void;
  /** Passed to `plan`. A huge expand budget still stops at `timeoutMs`. */
  maxExpand?: number;
  maxEvaluations?: number;
  /** Per-plan budget in ms. Default 250; the mission deadline still wins. */
  planMs?: number;
  /** 199: the declared hostile player ids (SquadView v1). Absent = NPCs only. */
  enemies?: ReadonlySet<number>;
  /**
   * The host goal claim. Default (`"goal"`/undefined) waits for the key;
   * `"advisory"` acquires without waiting (a team-issued order); `false` skips
   * the claim entirely (the hunt's free-for-all).
   */
  claim?: boolean | "goal" | "advisory";
  /** The human operator's pawn: excluded from team leader/rank (217). */
  operatorId?: number;
  /** The resolved doctrine; absent = DEFAULT_DOCTRINE (the base-tree constants). */
  doctrine?: BrainDoctrine;
  /**
   * 514: the 505 wander legs use a mission-only policy (no combat actions or
   * goals); their policy facts (the crate/combat observation) are unused.
   * Skip combatFactsFor in worldState to remove the per-tick crate placeAt
   * scan; the 505 mission's own senseNow still computes the threat/health.
   */
  skipPolicyFacts?: boolean;
  /** The policy tier; absent is a contract error at the first plan (P1). */
  policy?: BrainPolicy;
  /**
   * 505: the wander leg's open-only door policy — a shut/locked leaf is
   * unusable and no door action is grounded. The NPC wander never presses a door.
   */
  openOnly?: boolean;
  /**
   * 505: the NPC mission's pre-emption seam — checked once per brain tick; a
   * true stop ends the leg with code 3 so the mission can switch the old goal.
   * @why The old judge re-selected every tick; a leg (wander/escape/evade) must
   *      yield to a latched evade/fightback without waiting for its target window.
   */
  stop?: () => boolean;
  /** 505: the deterministic wander-sample seed (the probe's `--seed`). */
  seed?: number;
};




/**
 * The patrol leg policy (201), pure so the matrix can drive it.
 * - 0 → advance;
 * - 2 with a `no plan:` line → retry the leg once, then skip it; consecutive
 *   skips keep skipping (502/503: the 8-NPC patrol must not stop/exit 2 and
 *   trigger the 495 launcher's restart);
 * - any other 2 (refused/lost/no-ammo/died) or 3 → propagate.
 */
export type PatrolLegOutcome = { action: "advance" | "retry" | "skip" | "propagate"; consecutiveSkips: number };

/**
 * The patrol leg outcome for one leg.
 * @post The retry/skip/propagate rule above; the leg index survives a dead leg.
 */
export function patrolLegOutcome(
  code: number,
  noPlan: string | null,
  consecutiveSkips: number,
  retried: boolean,
): PatrolLegOutcome {
  if (code === 0) return { action: "advance", consecutiveSkips: 0 };
  if (code === 2 && noPlan !== null) {
    if (!retried) return { action: "retry", consecutiveSkips };
    const skips = consecutiveSkips + 1;
    // 502/503: a no-plan leg is a dead end of the patrol loop, not a reason to
    // stop/exit 2 and make the host launcher restart the 8 NPCs. Keep skipping
    // to the next place; the reachable/team patrol list is the 504.
    return { action: "skip", consecutiveSkips: skips };
  }
  return { action: "propagate", consecutiveSkips };
}

/**
 * Run one goal, or loop a patrol until the timeout. Exit 0 met, 2 no plan, 3 timeout.
 */
export async function runMission(session: BotSession, mission: Mission, opts: BrainOptions = {}): Promise<number> {
  const clock = opts.now ?? Date.now;
  if (mission.kind === "goal") return runBrain(session, mission.goal, opts);
  if (mission.kind === "stand") return runBrain(session, standAt(mission.target), opts);
  if (mission.kind === "attack") return runAttack(session, mission.target, opts);
  if (mission.kind === "wander") return runWanderMission(session, opts);
  const timeoutMs = opts.timeoutMs ?? 300_000;
  const deadline = clock() + timeoutMs;
  let index = 0;
  let consecutiveSkips = 0;
  while (clock() < deadline) {
    const place = mission.places[index]!;
    // One leg = one `reach(place)`; the ladder inside runBrain pre-empts for
    // combat and the leg resumes because its `at` fact is still unmet (201).
    let noPlan: string | null = null;
    const legLog = (line: string): void => {
      opts.log?.(line);
      const m = /no plan: ([a-z-]+)/.exec(line);
      if (m) noPlan = m[1]!;
    };
    let code = await runBrain(session, reach(place), { ...opts, timeoutMs: deadline - clock(), log: legLog });
    // 502/503: the 493 Escape fallback is the old host's no-plan fallback
    // (`planEscapeGoal`/the exit door press), not a pre-leg outside trip on
    // every leg. Run the outside goal only when this leg has no plan (the
    // trapped hall), so the 8-NPC patrol does not leave/enter every leg.
    if (code === 2 && noPlan !== null) {
      if (await runBrain(session, reach("outside"), { ...opts, timeoutMs: Math.min(5000, deadline - clock()) }) === 0) {
        opts.log?.("patrol: escape outside");
      }
    }
    let retried = false;
    let outcome = patrolLegOutcome(code, noPlan, consecutiveSkips, retried);
    if (outcome.action === "retry") {
      retried = true;
      let retryNoPlan: string | null = null;
      code = await runBrain(session, reach(place), {
        ...opts,
        timeoutMs: deadline - clock(),
        log: (line) => {
          opts.log?.(line);
          const m = /no plan: ([a-z-]+)/.exec(line);
          if (m) retryNoPlan = m[1]!;
        },
      });
      outcome = patrolLegOutcome(code, retryNoPlan, consecutiveSkips, retried);
    }
    if (outcome.action === "propagate") return code;
    if (outcome.action === "skip") {
      opts.log?.(`patrol: skip leg=${place} reason=${noPlan ?? "unknown"}`);
      consecutiveSkips = outcome.consecutiveSkips;
      index = (index + 1) % mission.places.length;
      continue;
    }
    consecutiveSkips = 0;
    index = (index + 1) % mission.places.length;
  }
  return 3;
}

/**
 * 505 — the standalone host-NPC mission: the old `createHostBotBrain` goal set
 * (`wander`/`escape`/`evade`/`fightback`) over the old `judge` latches and the
 * old `WanderNav` random reachable target. The goal set is NOT the soldier
 * policy: the selector is `npcJudge` (the old arbiter with the JSON tunables),
 * and each selected goal runs through the R2 executor with a mission-only
 * execution policy so no `survive`/`heal`/`defend`/`rearm`/`mission`/`idle`
 * goal can be chosen.
 *
 * - `wander`: a random open-door-reachable region/local target (the old
 *   `chooseWanderGoal`), walked with `runBrain(stand:point)`, open-only, no press.
 * - `escape`: `reach("outside")` — the only leg that may press a door, as the
 *   old `planEscapeGoal` did; held until the judge sees the pawn outside.
 * - `evade`: the old cover/farthest-reachable/away flee target, open-only.
 * - `fightback`: `runAttack` on the live threat that hurt this NPC.
 *
 * @post Exit 0 is never returned (the wander loop runs to the mission timeout);
 *       3 on timeout, 2 on a missing policy/graph.
 */
async function runWanderMission(session: BotSession, opts: BrainOptions = {}): Promise<number> {
  const clock = opts.now ?? Date.now;
  const log = opts.log ?? (() => {});
  const error = opts.error ?? (() => {});
  const D = opts.doctrine ?? DEFAULT_DOCTRINE;
  // 513: the 507 command host's wander handler calls runMission without the
  // explicit doctrine (the command host was given the 505 npc-default with
  // movement.teamSpreadM 0, but runMission's D falls back to DEFAULT_DOCTRINE,
  // teamSpreadM 1.2). Restore the 505 NPC's no-spread legs here; the production
  // fix is the wander handler passing doctrine (reported in the 513 report).
  const legDoctrine = opts.doctrine === undefined
    ? { ...D, movement: { ...D.movement, teamSpreadM: 0 } }
    : D;
  const deadline = clock() + (opts.timeoutMs ?? 300_000);
  if (!opts.policy) {
    error("wander: brain policy missing (the npc-default brain carries the goal set and tunables)");
    return 2;
  }
  if (!(await waitForGraph(session, deadline, error, D.movement.graphWaitMs))) return 2;
  const policy = opts.policy;
  const tuning = npcTuning(policy);
  const legPolicy: BrainPolicy = {
    params: policy.params,
    facts: policy.facts,
    actions: [],
    orders: {},
    goals: [{ id: "mission", want: {}, priority: 10, insert: "mission" }],
  };
  // The child may start before the first snapshot: `world.self()` is undefined
  // until the owned pawn arrives, while `session.seat` is the requested seat
  // immediately. Using 0 here gave every NPC the same RNG stream (all eight
  // picked the same target) — the seat/seed must be the seat, not self().
  const selfId = session.world.self()?.id ?? session.seat ?? 0;
  const seat = session.seat ?? selfId;
  const rng = splitMix((opts.seed ?? 0x505) + seat * 997);
  const mind = createMind();
  const startedAt = clock();
  let nextDagStatsAt = startedAt + 30_000;
  const secs = (): string => ((clock() - startedAt) / 1000).toFixed(2);
  let lastHp = session.world.health()?.hp ?? MAX_HP;
  let damageSeq = 0;
  let damageAt = -Infinity;
  let attackerId: number | undefined;
  let attackerAt = -Infinity;
  let hitPos: { x: number; y: number; z: number } | undefined;
  let noProgressSince = clock();
  let lastPos: { x: number; z: number } | undefined;
  let lastGoal: GoalId | undefined;
  let lastPriority: number | undefined;
  let target: WanderSample | undefined;
  let targetAt = 0;
  let wasDead = false;
  let nextRetryAt = 0;
  let escapeLogged = false;
  let evadeLogged = false;
  let fightLogged = false;
  let routeCache: { at: number; sig: string; place: string; open: boolean } = { at: -Infinity, sig: "", place: "", open: false };
  /** The previous mission log sink, so the leg's plan lines go to the run's log. */
  const legLog = (line: string): void => log(line);

  type Sensed = {
    self: { x: number; y: number; z: number; yaw: number; id: number; [key: string]: unknown };
    now: number;
    hp: number;
    place: string | undefined;
    threat?: { id?: number; x: number; y: number; z: number };
    verdict: ReturnType<typeof npcJudge>;
  };

  const senseNow = (): Sensed | undefined => {
    const self = session.world.self();
    if (!self) return undefined;
    const now = clock();
    const hp = session.world.health()?.hp ?? lastHp;
    if (hp < lastHp) {
      damageSeq += 1;
      damageAt = now;
      hitPos = { x: self.x, y: self.y, z: self.z };
      lastHp = hp;
    } else {
      lastHp = hp;
    }
    const incoming = session.world.incoming?.(now);
    if (incoming?.shooter !== undefined) {
      attackerId = incoming.shooter;
      attackerAt = now;
    }
    const threat = attackerId !== undefined ? session.world.others().find((pawn) => pawn.id === attackerId) : undefined;
    const hasThreat = attackerId !== undefined && now - attackerAt <= BOT_TUNING.memoryMs;
    const threatDist = threat ? Math.hypot(threat.x - self.x, threat.z - self.z) : undefined;
    const dag = session.world.spatialDag();
    const dynamic = shutDoorBoxes(session);
    const los = (from: { x: number; y: number; z: number }, to: { x: number; y: number; z: number }): boolean => (
      dag ? hasLineOfSightDag(dag, from, to, dynamic) : hasLineOfSight(from, to, session.world.aabbs)
    );
    // The threat's last known feet, for the judge's evade distance and the flee picker.
    const threatPoint = threat ?? hitPos;
    let threatSeen: boolean | undefined;
    if (hasThreat && threatPoint !== undefined) {
      threatSeen = los(
        { x: self.x, y: self.y + EYE_HEIGHT, z: self.z },
        { x: threatPoint.x, y: threatPoint.y + EYE_HEIGHT, z: threatPoint.z },
      );
    }
    const pos = { x: self.x, z: self.z };
    if (!lastPos || Math.hypot(pos.x - lastPos.x, pos.z - lastPos.z) >= 1) {
      lastPos = pos;
      noProgressSince = now;
    }
    const place = session.world.placeOf(self)?.id;
    const sig = session.world.doors().map((door) => `${door.id}:${door.open ? 1 : 0}:${door.locked ? 1 : 0}`).join(",");
    if (place !== routeCache.place || sig !== routeCache.sig || now - routeCache.at > 500) {
      routeCache = {
        at: now,
        sig,
        place: place ?? "",
        open: place === undefined ? false : routeOutOpen(session, { x: self.x, y: self.y, z: self.z }),
      };
    }
    const hpFrac = hp / MAX_HP;
    const dead = threat ? session.world.healthOf?.(threat.id)?.dead === true : false;
    const engageable = hasThreat && threat !== undefined && threatSeen === true
      && threatDist !== undefined && threatDist <= BOT_TUNING.engageRangeM;
    const seenAgo = now - attackerAt;
    const fight = hasThreat && attackerId !== undefined
      ? {
        threat: true,
        engageable,
        neutralized: dead,
        lost: threatSeen === false && seenAgo > BOT_TUNING.lostMs,
        forgotten: now - attackerAt > BOT_TUNING.memoryMs,
      }
      : undefined;
    // The old cover fact: only when a threat exists and the bot is under half hp.
    let cover: { block: boolean; score: number } | undefined;
    if (hasThreat && threatPoint !== undefined && hpFrac < 0.5) {
      const point = nearestCoverPoint(session, threatPoint, { x: self.x, y: self.y + EYE_HEIGHT, z: self.z },
        { x: threatPoint.x, y: threatPoint.y + EYE_HEIGHT, z: threatPoint.z }, los);
      cover = { block: point !== undefined, score: 0 };
    }
    const sensed: MindSense = {
      alive: hp > 0 && session.world.health?.()?.dead !== true,
      place,
      msNoProgress: now - noProgressSince,
      routeOut: place === undefined ? undefined : { open: routeCache.open, unlocked: routeCache.open },
      ...(damageAt > -Infinity
        ? { damage: { attacker: attackerId, ageMs: now - damageAt, seq: damageSeq }, damageAt, damageSeq }
        : {}),
      hpFrac,
      armed: session.world.weapon() !== undefined,
      ...(threatDist !== undefined ? { threatDist } : {}),
      ...(threatPoint !== undefined ? { threatPlace: session.world.placeOf(threatPoint)?.id } : {}),
      ...(hasThreat && threatPoint !== undefined ? { threatSeen } : {}),
      ...(fight !== undefined ? { fight } : {}),
      ...(cover !== undefined ? { cover } : {}),
    };
    return { self, now, hp, place, threat: threatPoint, verdict: npcJudge(mind, sensed, now, tuning) };
  };

  const announce = (s: Sensed): void => {
    if (s.verdict.goal !== lastGoal || s.verdict.priority !== lastPriority) {
      log(`NPCGOAL seat=${seat} id=${s.verdict.goal} priority=${s.verdict.priority} place=${s.place ?? "-"} trapped=${s.verdict.trapped ? 1 : 0} escapeMs=${s.verdict.escapeMs} t=${secs()}s`);
      lastGoal = s.verdict.goal;
      lastPriority = s.verdict.priority;
    }
  };

  const LEG_STOP_MARGIN = 1_000;
  /** True while the host reports this seat dead; the host respawns it at an NPC spawn point. */
  const deadNow = (): boolean => {
    const health = session.world.health?.();
    return health?.dead === true || (health?.hp ?? 1) <= 0;
  };
  while (clock() < deadline) {
    // 515: the per-seat cumulative DAG/query counters (file-only via the 514
    // console budget; the 515 report reads the command-suite log).
    if (clock() >= nextDagStatsAt) {
      nextDagStatsAt += 30_000;
      log(`DAGSTATS seat=${seat} ${JSON.stringify(dagStatsSnapshot())}`);
    }
    // Stop a leg early enough that the planner's budget cannot overrun the
    // mission deadline and log a false `no plan` at the window edge.
    if (deadline - clock() <= LEG_STOP_MARGIN) break;
    const s = senseNow();
    if (!s) {
      await delay(100);
      continue;
    }
    // 506: the wander mission is a long-lived loop. A dead NPC must not run a
    // goto; after the host respawns it at an NPC spawn point, clear the old
    // target/latches and select the next random goto. This is the old host's
    // resetMind/standDown on death.
    if (deadNow() || s.hp <= 0) {
      if (!wasDead) {
        log(`npc: dead seat=${seat} place=${s.place ?? "-"} t=${secs()}s`);
        target = undefined;
      }
      wasDead = true;
      await delay(50);
      continue;
    }
    if (wasDead) {
      wasDead = false;
      resetMind(mind);
      target = undefined;
      nextRetryAt = 0;
      damageAt = -Infinity;
      damageSeq = 0;
      attackerId = undefined;
      attackerAt = -Infinity;
      hitPos = undefined;
      lastPos = undefined;
      noProgressSince = clock();
      lastHp = s.hp;
      log(`npc: revived seat=${seat} place=${s.place ?? "-"} t=${secs()}s`);
    }
    announce(s);
    if (s.verdict.goal !== "escape") escapeLogged = false;
    if (s.verdict.goal !== "evade") evadeLogged = false;
    if (s.verdict.goal !== "fightback") fightLogged = false;
    if (s.verdict.respawn) {
      log(`npc: respawn seat=${seat} place=${s.place ?? "-"} escapeMs=${s.verdict.escapeMs} t=${secs()}s`);
    }
    const remaining = deadline - clock();
    if (remaining <= 0) break;

    if (s.verdict.goal === "wander") {
      escapeLogged = false;
      evadeLogged = false;
      fightLogged = false;
      if (target === undefined) {
        if (clock() < nextRetryAt) {
          await delay(100);
          continue;
        }
        // 513: the 505 wander target is an outside target with an
        // outside-only DAG path. The 511 current-pose `standAt` fallback was an
        // immediate arrival (the freeze) and is removed; `chooseWanderTarget`
        // now falls back to a validated nearby outside point, never the pose.
        target = chooseWanderTarget(session, s.self, rng, tuning, { outsideOnly: true, clearance: D.movement.walkClearanceM });
        if (!target) {
          log(`wander: no target seat=${seat} at=${s.self.x.toFixed(2)},${s.self.z.toFixed(2)} try=${tuning.wanderSampleTries}`);
          nextRetryAt = clock() + tuning.wanderRetryMs;
          await delay(100);
          continue;
        }
        targetAt = clock();
        log(`WANDER seat=${seat} target=${target.x.toFixed(2)},${target.z.toFixed(2)} place=${target.placeId} sample=${target.sample} route=open-only t=${secs()}s`);
        log(`wander: target seat=${seat} at=${target.x.toFixed(2)},${target.z.toFixed(2)} place=${target.placeId} sample=${target.sample}`);
        if (target.sample === "local") {
          log(`wander: local seat=${seat} at=${target.x.toFixed(2)},${target.z.toFixed(2)} place=${target.placeId} localM=${tuning.wanderLocalM}`);
        }
      }
      const legEnd = Math.min(deadline, targetAt + tuning.wanderGoalMs) - LEG_STOP_MARGIN;
      if (clock() >= legEnd) {
        log(`wander: goal-time seat=${seat} target=${target.x.toFixed(2)},${target.z.toFixed(2)} t=${secs()}s`);
        target = undefined;
        continue;
      }
      const code = await runBrain(session, standAt({ kind: "point", x: target.x, y: target.y, z: target.z }), {
        ...opts,
        doctrine: legDoctrine,
        skipPolicyFacts: true,
        policy: legPolicy,
        openOnly: true,
        claim: false,
        timeoutMs: Math.max(1, legEnd - clock()),
        stop: () => {
          if (clock() >= legEnd || deadNow()) return true;
          const now = senseNow();
          return now !== undefined && now.verdict.goal !== "wander";
        },
        log: legLog,
      });
      if (code === 0) {
        log(`wander: reached seat=${seat} target=${target.x.toFixed(2)},${target.z.toFixed(2)} t=${secs()}s`);
        target = undefined;
      } else if (code === 2) {
        log(`wander: leg-fail seat=${seat} target=${target.x.toFixed(2)},${target.z.toFixed(2)} reason=no-plan t=${secs()}s`);
        target = undefined;
        nextRetryAt = clock() + tuning.wanderRetryMs;
      } else {
        // 3 = the target window or the mission deadline (or a stop; re-announce next loop).
        const after = senseNow();
        if (after === undefined || after.verdict.goal !== "wander") target = undefined;
        else if (clock() >= legEnd) target = undefined;
      }
      continue;
    }

    if (s.verdict.goal === "escape") {
      if (!escapeLogged) {
        log(`wander: escape seat=${seat} from=${s.place ?? "-"} t=${secs()}s`);
        escapeLogged = true;
      }
      const legEnd = Math.min(deadline, clock() + tuning.wanderGoalMs) - LEG_STOP_MARGIN;
      const code = await runBrain(session, reach("outside"), {
        ...opts,
        doctrine: legDoctrine,
        skipPolicyFacts: true,
        policy: legPolicy,
        openOnly: false,
        claim: false,
        timeoutMs: Math.max(1, legEnd - clock()),
        stop: () => {
          if (clock() >= legEnd || deadNow()) return true;
          const now = senseNow();
          return now !== undefined && now.verdict.goal !== "escape";
        },
        log: legLog,
      });
      if (code === 0) {
        log(`wander: escaped seat=${seat} t=${secs()}s`);
        escapeLogged = false;
      } else if (clock() >= legEnd || code === 2) {
        escapeLogged = false;
      }
      continue;
    }

    if (s.verdict.goal === "evade") {
      const threat = s.threat ?? { x: s.self.x, y: s.self.y, z: s.self.z };
      const flee = chooseFleeTarget(session, s.self, threat, rng, tuning);
      if (!flee) {
        if (!evadeLogged) {
          log(`wander: evade seat=${seat} target=none threat=${s.threat?.id ?? "-"} t=${secs()}s`);
          evadeLogged = true;
        }
        await delay(100);
        continue;
      }
      if (!evadeLogged || lastGoal !== "evade") {
        log(`wander: evade seat=${seat} target=${flee.x.toFixed(2)},${flee.z.toFixed(2)} place=${flee.placeId} kind=${flee.kind} threat=${s.threat?.id ?? "-"} t=${secs()}s`);
        evadeLogged = true;
      }
      const legEnd = Math.min(deadline, clock() + tuning.wanderGoalMs) - LEG_STOP_MARGIN;
      const code = await runBrain(session, standAt({ kind: "point", x: flee.x, y: flee.y, z: flee.z }), {
        ...opts,
        doctrine: legDoctrine,
        skipPolicyFacts: true,
        policy: legPolicy,
        openOnly: true,
        claim: false,
        timeoutMs: Math.max(1, legEnd - clock()),
        stop: () => {
          if (clock() >= legEnd || deadNow()) return true;
          const now = senseNow();
          return now !== undefined && now.verdict.goal !== "evade";
        },
        log: legLog,
      });
      if (code === 0) {
        log(`wander: evade-reached seat=${seat} target=${flee.x.toFixed(2)},${flee.z.toFixed(2)} t=${secs()}s`);
      }
      if (code === 2) {
        // a flee point the planner cannot reach; re-evaluate and pick another
        evadeLogged = false;
      }
      continue;
    }

    // fightback: the live threat that hurt this NPC, through the R2 attack loop.
    const fightTarget = attackerId;
    if (fightTarget === undefined) {
      await delay(100);
      continue;
    }
    if (!fightLogged) {
      log(`wander: fightback seat=${seat} target=${fightTarget} priority=${s.verdict.priority} t=${secs()}s`);
      fightLogged = true;
    }
    const code = await runAttack(session, fightTarget, {
      ...opts,
      doctrine: legDoctrine,
      skipPolicyFacts: true,
      timeoutMs: Math.min(1_000, Math.max(1, remaining)),
      policy: legPolicy,
      log: legLog,
    });
    if (code === 0) {
      log(`wander: fightback done seat=${seat} target=${fightTarget} t=${secs()}s`);
      fightLogged = false;
    } else if (code === 2) {
      fightLogged = false;
    }
  }
  log(`wander: timeout seat=${seat} t=${secs()}s`);
  return 3;
}

/**
 * Wait until this pawn owns `key` in the host claim table.
 * @post True when owned (and renews every 10 s while owned); false at the deadline.
 */
export async function claimGoal(
  session: BotSession,
  key: string,
  deadline: number,
  log: (line: string) => void,
): Promise<boolean> {
  session.claims.acquire(key, 30_000);
  let waited = false;
  for (;;) {
    const row = session.world.claims().get(key);
    const self = session.world.self();
    if (row && self && row.owner === self.id) {
      const renew = setInterval(() => session.claims.acquire(key, 30_000), 10_000);
      (renew as { unref?: () => void }).unref?.();
      (session as { __claimRenew?: ReturnType<typeof setInterval> }).__claimRenew = renew;
      return true;
    }
    if (!row) session.claims.acquire(key, 30_000);
    else if (!waited) {
      waited = true;
      log(`claim wait ${key} owner=${row.owner}`);
    }
    if (Date.now() >= deadline) return false;
    await delay(100);
  }
}

/**
 * The vocabulary input: the live values a fact, a goal priority or an action cost
 * reads, from the brain file's policy tier (P1).
 */
export type DoorDone = { id: string; at: number; place: string };

/**
 * A finished door crossing is not immediately re-planned in reverse: the next
 * plan's first step is the same door within 10 s.
 * @internal Exported for test/bot-brain-team.test.ts.
 * @post Only the first step is considered; false outside the 10 s window.
 * @invariant A finished crossing is not reversed within 10 s
 *            (test: crossingGuard_suppresses_the_reverse_step_within_10s).
 */
export function crossingGuard(firstStep: string | undefined, lastDoorDone: DoorDone | undefined, now: number): boolean {
  if (firstStep === undefined || lastDoorDone === undefined) return false;
  if (now - lastDoorDone.at >= 10_000) return false;
  return firstStep.startsWith(`goToDoor:${lastDoorDone.id}:`);
}


/**
 * The crossing guard's arming input: the pending door once the following `goTo`
 * has changed the pawn's place (the far side), not on the near-stand done.
 * @internal Exported for test/bot-brain-team.test.ts.
 * @post Returns `pendingDoor` only when `here` differs from its place; undefined
 *       otherwise (the 10 s window lives in `crossingGuard`).
 * @invariant The crossing guard arms on the far-side place change, not the
 *            near-stand door-step done
 *            (test: crossingArm_returns_the_pending_door_only_on_a_place_change).
 */
export function crossingArm(pendingDoor: DoorDone | undefined, here: string | undefined): DoorDone | undefined {
  if (pendingDoor === undefined) return undefined;
  return (here ?? "-") !== pendingDoor.place ? pendingDoor : undefined;
}

/**
 * Place ids disagree on the building's `-0` suffix (`…cbake-0.floor-1.hall` in
 * the graph, `…cbake.floor-1.hall` from `placeAt`) — compare them canonically.
 * @internal Exported for test/bot-brain-pin.test.ts.
 * @post The first `-0` immediately before a dot is dropped; everything else is
 *       unchanged.
 * @why 323: the exact compare skipped every main door and the nearest fallback
 *      pinned the interior room door.
 */
export function canonPlace(place: string): string {
  return place.replace(/-0(?=\.)/, "");
}

/**
 * 325: the one door a team order exits by — a door whose sides are `from` and
 * `to`, nearest the team centroid. The forced march step is built from these
 * exact values, so the pin and the step cannot disagree.
 * @internal Exported for test/bot-brain-pin.test.ts.
 * @post The nearest unlocked door connecting the two places (compared
 *       canonically), `far` carrying the portal's own place id; undefined when
 *       no door joins them. Ties break on the door id (deterministic per seat).
 * @invariant The team door's far side is the place the plan crosses to
 *            (test: teamdoor_pin_picks_the_exit_over_the_nearest_room_door).
 * @why 324: with several leaves off the hall, "nearest door" pinned an interior
 *      room door at the staging invocation while the arm logged the exit; the
 *      forced step crossed the room door and the walk aimed at the outside
 *      point through the wall.
 */
export function teamDoorPin(
  portals: readonly ScenePortal[],
  from: string,
  to: string,
  cx: number,
  cz: number,
  isLocked?: (portal: ScenePortal) => boolean,
): { door: string; far: string; d: number } | undefined {
  const here = canonPlace(from);
  const target = canonPlace(to);
  let best: { door: string; far: string; d: number } | undefined;
  for (const portal of portals) {
    // 446: the graph's `locked` is the baked state; the live DoorState can be
    // unlocked (the key/the 419 press). The 326 team pin still skips a door the
    // live world locks; a caller with no live state keeps the graph lock.
    if (portal.kind !== "door" || (isLocked ? isLocked(portal) : portal.locked === true)) continue;
    const a = canonPlace(portal.a);
    const b = canonPlace(portal.b);
    if (!((a === here && b === target) || (b === here && a === target))) continue;
    const door = portal.door ?? portal.id;
    const d = Math.hypot((portal.at.a[0] + portal.at.b[0]) / 2 - cx, (portal.at.a[2] + portal.at.b[2]) / 2 - cz);
    if (best === undefined || d < best.d || (d === best.d && door < best.door)) {
      best = { door, far: a === here ? portal.b : portal.a, d };
    }
  }
  return best;
}

/**
 * 325: the forced march step for a pin, or undefined when forcing would cross a
 * door whose far side is not the plan's destination. The side is the pawn's own
 * place — the same string `chooseStand` matches at the stand.
 * @internal Exported for test/bot-brain-pin.test.ts.
 * @post `goToDoor:<pin.door>:<hall>` only when the first step walks to the
 *       pin's far place and the pawn is not already outside; undefined
 *       otherwise (the plan is left to planPath).
 * @invariant Do not force a door whose far side is not the destination
 *            (test: teamdoor_step_is_skipped_without_an_exit_door).
 */
export function teamDoorStep(
  first: string,
  hall: string | undefined,
  pin: { door: string; far: string } | undefined,
): string | undefined {
  if (pin === undefined || hall === undefined || hall === "outside") return undefined;
  if (first !== `goTo:${pin.far}`) return undefined;
  return `goToDoor:${pin.door}:${hall}`;
}

/**

/**
 * Claim the goal id when the host supports claims, run the executor, and release
 * the claim on every exit.
 * @post 0 met, 2 no plan/target, 3 timeout or lost claim.
 */
export async function runBrain(session: BotSession, goal: Goal, opts: BrainOptions = {}): Promise<number> {
  // 226: team goto-at gives every seat the same goal id; a shared advisory claim
  // made the seats contend the same key and replan constantly. Scope it per seat.
  const selfKey = session.world.self()?.id ?? 0;
  const key = `${goal.id}:${selfKey}`;
  const supported = opts.claim !== false && session.world.claimsSupported?.() === true;
  if (supported && session.world.self() !== undefined) {
    if (opts.claim === "advisory") {
      // A team-issued order: acquire and go. The first owner keeps the key, the
      // rest act anyway; the host ignores a non-owner's release (claims.ts).
      const self = session.world.self();
      session.claims.acquire(key, 30_000);
      try {
        return await runBrainInner(session, goal, opts);
      } finally {
        clearInterval((session as { __claimRenew?: ReturnType<typeof setInterval> }).__claimRenew);
        if (self && session.world.claims().get(key)?.owner === self.id) session.claims.release?.(key);
      }
    }
    const claimed = await claimGoal(session, key, Date.now() + (opts.timeoutMs ?? 300_000), opts.log ?? (() => {}));
    if (!claimed) return 3;
    try {
      return await runBrainInner(session, goal, opts);
    } finally {
      clearInterval((session as { __claimRenew?: ReturnType<typeof setInterval> }).__claimRenew);
      session.claims.release?.(key);
    }
  }
  return runBrainInner(session, goal, opts);
}

async function runBrainInner(session: BotSession, goal: Goal, opts: BrainOptions = {}): Promise<number> {
  const clock = opts.now ?? Date.now;
  const log = opts.log ?? (() => {});
  const error = opts.error ?? (() => {});
  const deadline = clock() + (opts.timeoutMs ?? 300_000);
  const startedAt = clock();
  const secs = () => ((clock() - startedAt) / 1000).toFixed(2);
  const D = opts.doctrine ?? DEFAULT_DOCTRINE;
  if (!(await waitForGraph(session, deadline, error, D.movement.graphWaitMs))) return 2;

  let stand: Stand | undefined;
  const standTarget = (goal as Partial<StandGoal>).stand;
  // 230: `stand:x,y,z` carries no facing; the resolved yaw (0) is a default, not
  // a contract. Requiring it made the STAND fact wait for the pawn to face 0
  // while the follow/avoid steering kept turning it (goap-tasks-21: 5 of 6
  // near-goal samples at d<=0.35 failed only on dyaw, yaw 1.0-2.3 rad; the
  // 14-43 s churn). A door stand and an explicit `stand:...,yaw` keep the check.
  const standYawSet = standTarget === undefined
    ? true
    : standTarget.kind === "door" || standTarget.yaw !== undefined;
  if (standTarget) {
    const graph = session.world.sceneGraph();
    const views: DoorView[] = [];
    for (const state of session.world.doors()) {
      const body = session.world.doorBody(state.id);
      if (body) views.push({ ...body, open: state.open, locked: state.locked });
    }
    const self = session.world.self();
    stand = graph ? resolveStand(standTarget, graph, views, self ? { from: { x: self.x, y: self.y, z: self.z } } : {}) : undefined;
    if (!stand) {
      error("stand: no target");
      return 2;
    }
  }

  /**
   * @why `planPath` may snap the goal up to 1 m to a free cell with that floor's
   *      y; the STAND fact and `beginStand` must measure the plan's point, or the
   *      action finishes where the fact can never latch (the 151 climb loop).
   *      Reset by each `beginStand`, which re-plans from the current pose.
   */
  let resolvedStand: NavStand | undefined;

  const cache = createNavCache();
  const collected = new Set<string>();
  let sticky: string | undefined;
  let actions: Action<BotCtx>[] = [];
  /** 254: the mission's own grounding; the union `actions` also carries the ladder's places. */
  let missionActions: Action<BotCtx>[] = [];
  let ctx: BotCtx | undefined;
  let placements: ReturnType<BotSession["world"]["pickupPlacements"]> = [];
  let grounded = "";
  /** 284/285: the one door a team order exits by; chosen once from the team centroid. */
  let teamDoorId: string | undefined;
  /** 325: the pinned door's far-side place (the plan's destination). */
  let teamDoorFar: string | undefined;
  /** 325: log the "no exit door" skip once, not on every replan. */
  let teamStepSkipped = false;
  let plan: Plan | undefined;
  let exec: Step | undefined;
  /** R3: the last plan was just chosen by a replan; resolve the plan step through the runtime once. */
  let replanned = false;
  /** Stops the `returnFire` executor's background `runAttack` on a replan. */
  let stopAttack: (() => void) | undefined;
  let pending = "";
  let watchDoors = "";
  let watchPickups = "";
  let watchThreat = "";
  let threatReplanAt = 0;
  let planAt = 0;
  let tick = 0;
  let stuckCount = 0;
  let stuckAt = 0;
  /**
   * R3c/R3d — the bounded wait after an exhausted action/target (0 = none) before the planner
   * chooses its different-action response (the alternative stand).
   * @why The runtime's shared failed/stuck one retry is spent; the wait lets the crowd clear,
   *      then the planner re-plans with the exhausted action filtered out and picks a different
   *      action/target (the alternative stand), instead of demoting the goal to `no plan`
   *      (code 2). The one-retry stays per action/target across the run; the same id is never
   *      re-created (no clear/same-id re-approach).
   * @invariant The wait is bounded by `doctrine.plan.exhaustedWaitMs`; the exhausted action/target
   *            is blocked for the run (test: alternative_choice).
   */
  let waitUntil = 0;
  /** R3d: the action/target ids whose one-retry is exhausted for the run (the planner filters them). */
  const blockedActions = new Set<string>();
  /** R3d: the alternative stand target (a clear point beside the mission stand), if one exists. */
  let altStand: { key: string; x: number; y: number; z: number; yaw: number } | undefined;
  let failStreak = 0;
  /** 254: the goal of the last plan; two failed first steps demote it for one plan. */
  let planGoalId: string | undefined;
  let failedGoalId: string | undefined;
  let failedGoalCount = 0;
  let demotedGoal: string | undefined;
  /** 246 instrumentation: the last place the pawn was seen in. */
  let lastPlace: string | undefined;
  /** 246: the last finished door step, for the crossing guard. */
  let lastDoorDone: DoorDone | undefined;
  /** 259: the door step awaiting its crossing; the guard arms only on the far side. */
  let pendingDoor: DoorDone | undefined;
  let lastCmd: FollowInput | undefined;
  let lastReason = "initial";
  /** The caller-owned hp clock for `underFire` (a drop within 1.5 s). */
  // Start at the live hp, not 100: a run that begins at hp 50 used to stamp a
  // "drop" on its first state build and report underFire for 1.5 s with no
  // shooter (the hunt's heal dead-end).
  let hpClock: HpClock = { hp: session.world.health?.()?.hp ?? 100, at: -Infinity };
  /** T1: the live underFire observability line (hp drop window or incoming), throttled. */
  let underFireLogged = false;
  let nextUnderFireLog = 0;

  /** The assault order's pawn id, when the mission is one. */
  const missionTarget = (): number | undefined => {
    const match = /^assault:(\d+)$/.exec(goal.id);
    return match ? Number(match[1]) : undefined;
  };
  const ensureGround = (): boolean => {
    const graph = session.world.sceneGraph();
    if (!graph) return false;
    const hash = session.world.sceneGraphHash() ?? "local";
    if (ctx && hash === grounded) return true;
    placements = session.world.pickupPlacements();
    // R4: the policy's grounding (the union, the mission's own set, the holding pickup, the
    // unlocked-door merge and the ammo drop); the brain keeps the team pin, the alternative
    // stand wiring and the grounding cache.
    const groundStarted = performance.now();
    const groundedActions = groundMission({ session, graph, goal, placements, stand, doctrine: D, log, operatorId: opts.operatorId });
    actions = groundedActions.actions;
    missionActions = groundedActions.missionActions;
    // 505: the open-only leg drops every door action (goToDoor/crossPortal/unlock):
    // the old wander/evade planned only through currently open doors and never pressed.
    if (opts.openOnly) {
      const keep = (act: Action<BotCtx>): boolean => (
        !act.id.startsWith("goToDoor:") && !act.id.startsWith("crossPortal:") && !act.id.startsWith("unlock:")
      );
      actions = actions.filter(keep);
      missionActions = missionActions.filter(keep);
    }
    // 285/325: a team order exits as a team — one door, one source. The pin is
    // the hall→outside leaf nearest the team centroid (the seats see the same
    // pawns, so they compute the same centroid and door independently); the
    // forced march step is built from these exact values, in the same
    // invocation. 324: the old pick followed the goal's *get* place, and a
    // staging `stand:point` names no place, so the nearest fallback pinned an
    // interior room door while the arm had logged the exit.
    if (!opts.openOnly && teamDoorId === undefined && opts.claim !== false) {
      const self0 = session.world.self();
      const team = self0 ? session.world.teamOf?.(self0.id) : undefined;
      const hall = self0 ? session.world.placeOf(self0)?.id : undefined;
      if (self0 && team && hall !== undefined && hall !== "outside") {
        // 327: the goal's own stand is the destination; the exit nearest it keeps
        // the crossing on the side the team must reach. The b team's arm/reload
        // centroid sat at the south crates, so the 325 pin chose the -0-7 leaf,
        // whose hall-side use volume is only 0.75 m — the 1.45 m align could not
        // press it. With no stand (arm/reload), keep the team centroid.
        const c = stand !== undefined
          ? { x: stand.x, z: stand.z }
          : (teamCentroid(session, opts.operatorId) ?? { x: self0.x, z: self0.z });
        const pin = teamDoorPin(graph.portals, hall, "outside", c.x, c.z, (portal) => {
          const id = portal.door ?? portal.id;
          const live = session.world.door(id);
          return live ? live.locked === true : portal.locked === true;
        });
        if (pin) {
          teamDoorId = pin.door;
          teamDoorFar = pin.far;
          const ids = [...session.world.playerIds()]
            .filter((id) => session.world.teamOf?.(id) === team && id !== opts.operatorId)
            .sort((a, b) => a - b);
          log(`TEAMDOOR team=${team} door=${pin.door} side=${hall} far=${pin.far} why=exit`);
          log(`TEAMPLAN team=${team} door=${pin.door} order=${ids.join(",")} crates=-`);
        } else {
          log(`TEAMDOOR team=${team} door=- side=${hall} far=- why=no-exit`);
        }
      }
    }
    if (teamDoorId) {
      const keep = (act: Action<BotCtx>): boolean =>
        !act.id.startsWith("goToDoor:") || act.id.slice("goToDoor:".length).split(":")[0] === teamDoorId;
      actions = actions.filter(keep);
      missionActions = missionActions.filter(keep);
    }
    // R3d: the shared groundActions grounds the alternative stand action for the stand goal; the
    // bot resolves the alternative point/target and logs it (no local action duplicate).
    if (stand !== undefined) {
      const altPoint = alternativeStandPoint(stand, graph, (x, y, z) => standFree(session, x, z, y, D.movement.walkClearanceM));
      if (altPoint !== undefined) {
        altStand = { key: stand.key, ...altPoint };
        log(`ALTSTAND key=${stand.key} at=${altPoint.x.toFixed(2)},${altPoint.z.toFixed(2)}`);
      } else {
        // The R3d prototype grounds the alternative only when a clear point exists; the shared
        // grounding is point-agnostic, so drop the action in this degenerate case.
        const altId = `standAlt:${stand.key}`;
        actions = actions.filter((act) => act.id !== altId);
        missionActions = missionActions.filter((act) => act.id !== altId);
      }
    }
    log(`ground actions=${actions.length} unlocked-doors=+${groundedActions.doorAdded} ms=${(performance.now() - groundStarted).toFixed(1)}`);
    ctx = createBotContext(graph, placements, {
      position: () => {
        const self = session.world.self();
        return self ? { x: self.x, y: self.y, z: self.z } : undefined;
      },
    });
    grounded = hash;
    return true;
  };

  // R4: the observations live in brain/sense.ts; the mission snapshot/here read this run's
  // sticky/collected state.
  const missionSense = createMissionSense({ session, sticky: () => sticky, collected, predictOwned: opts.predictOwned !== false, predict: D.predict });
  const here = missionSense.here;
  const snapshot = missionSense.snapshot;
  const worldState = (): WorldState => {
    // `at` is where the pawn is while an action moves; the door token is only
    // for the moment an action ended on that spot. A stale token is 20 m and
    // ~100 ms wrong, and a safety replan cannot afford it (162).
    const snap = snapshot(exec?.moving === true);
    // 505: the open-only leg — every shut leaf reads as locked, so the shared
    // route gate cannot take it (wander/evade never press a door).
    if (opts.openOnly) snap.doors = snap.doors.map((door) => (door.open ? door : { ...door, locked: true }));
    const state: Record<string, Fact> = {
      ...buildWorldState(snap),
      ...(opts.skipPolicyFacts === true
        ? {}
        : combatFactsFor(session, { clock: hpClock, now: clock(), target: missionTarget() ?? undefined, enemies: opts.enemies, policy: opts.policy }, goal)),
    };
    const self = session.world.self();
    if (stand && resolvedStand && self && Math.hypot(self.x - resolvedStand.x, self.z - resolvedStand.z) <= D.movement.standToleranceM &&
        Math.abs(self.y - resolvedStand.y) <= D.movement.standGoalY &&
        (!standYawSet || Math.abs(angleDiff(self.yaw, resolvedStand.yaw)) <= D.movement.standToleranceM)) state[STAND] = stand.key;
    return state;
  };

  const send = (command: FollowInput): void => {
    // `createFollower` / `wishTo` already ran `moveIntent`. These axes are world-space.
    lastCmd = command;
    session.input.sendInput(command);
  };

  const gate = opts.openOnly ? openOnlyGate(session) : doorGate(session);
  const navState: NavState = {
    session,
    doctrine: D,
    clock,
    log,
    send,
    here,
    gate,
    cache,
    get plan() { return plan; },
    get stand() { return stand; },
    get resolvedStand() { return resolvedStand; },
    get standYawSet() { return standYawSet; },
    get sticky() { return sticky; },
    set sticky(value) { sticky = value; },
    collected,
    operatorId: opts.operatorId,
    resolveStand: (walked) => resolveStandGoal(walked),
    worldState,
  };
  const navigator: Navigator = createNavigator(navState);
  /** R3: the typed step runtime — one instance per action/target across replans, the committed guard, one retry. */
  const runtime = createStepRuntime({ log });

  const finish = (row: Running, failed = false): void => {
    const dt = ((clock() - row.started) / 1000).toFixed(2);
    log(`finish ${row.id} t=${secs()}s dt=${dt}s${failed ? " failed" : ""}`);
  };

  /** Keep the fact and the walk on the plan's last point; `planPath` may snap it. */
  const resolveStandGoal = (walked: Walk): void => {
    if (!stand) return;
    const last = walked.points[walked.points.length - 1];
    resolvedStand = last
      ? { key: stand.key, x: last[0], y: last[1], z: last[2], yaw: stand.yaw }
      : { key: stand.key, x: stand.x, y: stand.y, z: stand.z, yaw: stand.yaw };
  };

  // R4: the step adapters live in brain/steps.ts; the brain passes the run's Navigator and the
  // alternative-stand target, and uses the binding's begin() per plan step.
  const stepBinding = createStepBinding({
    session,
    navigator,
    altStand: () => altStand,
    log,
    error,
    clock,
    deadline,
    doctrine: D,
    options: opts,
    setStopAttack: (stop) => { stopAttack = stop; },
  });
  const begin = stepBinding.begin;


  try {
  while (clock() < deadline) {
    const loopStart = clock();
    // 505: the NPC mission's pre-emption seam (a latched old goal ends the leg).
    if (opts.stop?.()) return 3;
    if (!session.world.self() || !ensureGround() || !ctx) {
      await sleepRest(loopStart);
      continue;
    }
    const activePickup = exec && (exec.kind === "pickup" || exec.kind === "seekHealth" || exec.kind === "reload")
      ? exec.arg
      : undefined;
    const pose = missionSense.poseNow(lastCmd);
    if (!pose) {
      await sleepRest(loopStart);
      continue;
    }
    const incomingNow = session.world.incoming?.(clock());
    if (incomingNow !== undefined) {
      log(`INCOMING at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} from=${incomingNow.shooter} age=${(incomingNow.ageMs / 1000).toFixed(2)}s`);
    }
    const hpNow = session.world.health?.()?.hp;
    // Track the last hp, not the running minimum: after a heal the next hit is
    // a drop again and must refresh `underFire` (F6 in the hunt review).
    if (typeof hpNow === "number" && hpNow !== hpClock.hp) {
      hpClock = hpNow < hpClock.hp
        ? { hp: hpNow, at: clock() }
        : { hp: hpNow, at: hpClock.at };
    }
    // T1: the live underFire line the 373 lacked. Same rule as observeCombat:
    // hp drop within the hurt window, or a host laser near-miss (incoming).
    const underFireNow = incomingNow !== undefined || clock() - hpClock.at < D.tactics.hurtWindowMs;
    if (underFireNow) {
      if (!underFireLogged || clock() >= nextUnderFireLog) {
        const incomingText = incomingNow === undefined
          ? "-"
          : `${incomingNow.shooter}@${(incomingNow.ageMs / 1000).toFixed(2)}s`;
        log(`UNDERFIRE underFire=1 at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} hp=${hpNow ?? "?"} incoming=${incomingText} t=${secs()}s`);
        nextUnderFireLog = clock() + 1000;
      }
    } else if (underFireLogged) {
      log(`UNDERFIRE underFire=0 at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} hp=${hpNow ?? "?"} t=${secs()}s`);
    }
    underFireLogged = underFireNow;
    const placeNow = here();
    if (placeNow !== undefined && placeNow !== lastPlace) {
      log(`PLACE seat=${session.world.self()?.id ?? "?"} from=${lastPlace ?? "-"} to=${placeNow} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} t=${secs()}s`);
      lastPlace = placeNow;
    }
    const state = worldState();
    if (satisfies(state, goal.want)) {
      if (exec && activePickup) {
        // 408: the gear fact is necessary but not sufficient; wait for the pickup
        // step's settled arrival at the safe stand before the mission returns.
        log(`GOAL fact wait pickup=${activePickup} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)}`);
      } else {
        log(`GOAL fact return 0 at=${pose.x.toFixed(2)},${pose.z.toFixed(2)}`);
        exec?.onGoal?.();
        if (exec) runtime.done(exec);
        exec = undefined;
        return 0;
      }
    }

    // R3c/R3d: the bounded wait after an exhausted action/target. Hold still until the wait ends,
    // then re-plan with the exhausted action/target filtered out so the planner chooses a
    // different action (the alternative stand), not the same id (no clear/re-approach).
    if (waitUntil > 0) {
      if (clock() < waitUntil) {
        send({ moveX: 0, moveZ: 0, yaw: pose.yaw });
        opts.onTick?.();
        await sleepRest(loopStart);
        continue;
      }
      waitUntil = 0;
      pending = "exhausted";
    }

    const parts = watchParts(session, opts.enemies);
    let reason = "";
    if (!plan) reason = pending || "initial";
    else if (clock() - planAt >= D.plan.replanMs) reason = "safety";
    else if (parts.doors !== watchDoors) reason = "door";
    else if (parts.pickups !== watchPickups && !activePickup) reason = "pickup";
    else if (parts.threat !== watchThreat && clock() - threatReplanAt >= 1_000) reason = "threat";

    // 198: a started cover walk is held >=300 ms so a moving shooter cannot
    // flap cover <-> fire between replans.
    if (reason && exec && exec.id.startsWith("takeCover:") && clock() - exec.started < 300) reason = "";
    // R3/R3b: the scattered crossing/replan guards (213/220/221/259) do not return. The
    // runtime's `suppress` holds the four protected triggers while a committed crossing is
    // active (no plan recompute; the step keeps its state); the `resolve` keep branch stays
    // as the safety net for a trigger that reaches it. A non-protected/target change still
    // reaches the planner and may abort the step (releasing its token through onAbort).
    // The fight owns the loop while `returnFire` runs: only a NEW visible
    // threat id pre-empts it; the same target moving, the 5 s safety tick and
    // door/pickup churn do not (the first run planned 39 targets, 0 shots).
    if (reason && exec?.kind === "returnFire") {
      const threatId = parts.threat === "-" ? "" : parts.threat.split(":")[0];
      const preempt = reason === "threat" && threatId !== "" && threatId !== exec.arg;
      if (!preempt) reason = "";
    }
    // R3b: the committed-crossing suppression is runtime-owned; acknowledge the held trigger so
    // it fires once (the safety timer, the door/pickup/threat watch), not every tick.
    if (reason && runtime.suppress(reason)) {
      if (reason === "safety") planAt = clock();
      else if (reason === "door") watchDoors = parts.doors;
      else if (reason === "pickup") watchPickups = parts.pickups;
      else if (reason === "threat") {
        watchThreat = parts.threat;
        threatReplanAt = clock();
      }
      reason = "";
    }
    if (reason) {
      // A replan supersedes the fight: stop the old runAttack so two attacks
      // never share the input loop.
      if (exec?.kind === "returnFire") stopAttack?.();
      stopAttack = undefined;
      const groundedCtx = ctx;
      if (!groundedCtx) return 2;
      // A macrotask between replans so the timeout and the socket can run.
      await delay(0);
      if (clock() >= deadline) return 3;
      if (reason !== "initial") log(`replan ${reason} t=${secs()}s`);
      // The cold cap follows the state change: `safety` is the only periodic
      // same-state refresh, so it stays on the warm budget. `threat` is a
      // mid-fight state change (a moving shooter) and gets 1.5 s: the hunt-3
      // heal plan measured 976 ms, over the 600 ms warm budget.
      // 199: an ordered target that is a player must be declared hostile; refuse
      // a squadmate instead of silently re-targeting the nearest NPC.
      const ordered = missionTarget();
      if (goal.want.threatDown === true && ordered !== undefined && session.world.playerIds?.().has(ordered) === true && opts.enemies?.has(ordered) !== true) {
        log(`assault: not-a-hostile id=${ordered}`);
        return 2;
      }
      const excludedGoal = demotedGoal;
      demotedGoal = undefined;
      const planStarted = clock();
      const choice = choosePlan({
        session, state, goal, target: missionTarget(), enemies: opts.enemies, policy: opts.policy,
        hpClock, options: opts, doctrine: D, deadline, clock, log, ctx: groundedCtx, placements, stand,
        actions, missionActions, blockedActions, excludedGoal, reason,
      });
      plan = choice.plan;
      // 246: a crossing is not immediately re-planned in reverse. If the plan's
      // first step is the door we just came through, drop it and re-plan once;
      // if the door is the only route, give up with code 2 instead of flipping.
      if (crossingGuard(plan?.steps[0], lastDoorDone, clock())) {
        const first = plan!.steps[0]!;
        log(`door re-issue suppressed id=${first} since=${((clock() - lastDoorDone!.at) / 1000).toFixed(1)}s place=${here() ?? "-"}`);
        plan = choice.replanWithout(first);
        if (!plan || crossingGuard(plan.steps[0], lastDoorDone, clock())) {
          log(`door: give up after crossing id=${lastDoorDone!.id} at=${lastDoorDone!.place}`);
          return 2;
        }
      }
      // 285/325: force the team door. When the plan starts with the direct exit
      // walk, queue at the pinned door first; the goTo then crosses from that
      // stand (the door executor owns the claim/queue). The pin is recomputed
      // from the pawn's CURRENT place here and the step is built from those
      // exact values, so `doorStep.door === teamDoorId` and a stale/indoor pin
      // cannot be forced (the 324 room-door-then-wall walk). Only a door whose
      // far side is the plan's destination is legal; with none, the plan is
      // left to planPath. The rewrite only fires inside the hall, so a crossing
      // is not re-stepped from outside.
      if (plan && opts.claim !== false && !opts.openOnly) {
        const first = plan.steps[0] ?? "";
        const selfNow = session.world.self();
        const hall = selfNow ? session.world.placeOf(selfNow)?.id : undefined;
        const graphNow = session.world.sceneGraph();
        const c = teamCentroid(session, opts.operatorId) ?? (selfNow ? { x: selfNow.x, z: selfNow.z } : undefined);
        // The forced step only exists for the exit walk: the far place is the
        // plan's own destination (`outside` for a staging point).
        const farWanted = first === "goTo:outside" ? "outside" : undefined;
        const pin = farWanted !== undefined && hall !== undefined && graphNow && c
          ? teamDoorPin(graphNow.portals, hall, farWanted, c.x, c.z, (portal) => {
              const id = portal.door ?? portal.id;
              const live = session.world.door(id);
              return live ? live.locked === true : portal.locked === true;
            })
          : undefined;
        // 327: the forced step is the CrossPortal macro — one token covers the
        // approach, press, crossing and clear; the plan's own `goTo:outside`
        // follows and completes immediately on the far side.
        const doorStep = pin !== undefined && hall !== undefined && farWanted !== undefined && pin.far === farWanted
          ? `crossPortal:${pin.door}:${farWanted}`
          : undefined;
        if (doorStep !== undefined && pin !== undefined && plan.steps[0] !== doorStep) {
          if (teamDoorId !== pin.door || teamDoorFar !== pin.far) {
            const teamNow = selfNow ? session.world.teamOf?.(selfNow.id) : undefined;
            log(`TEAMDOOR team=${teamNow ?? "-"} door=${pin.door} side=${hall} far=${pin.far} why=repin`);
          }
          teamDoorId = pin.door;
          teamDoorFar = pin.far;
          plan.steps.unshift(doorStep);
          log(`TEAMSTEP ${doorStep} before=${first} door=${pin.door} side=${hall} far=${pin.far}`);
        } else if (farWanted !== undefined && doorStep === undefined && hall !== undefined && hall !== "outside" && !teamStepSkipped) {
          teamStepSkipped = true;
          log(`TEAMSTEP skip why=no-exit-door hall=${hall} first=${first}`);
        }
      }
      if (plan) planGoalId = choice.attemptedGoal;
      const planMs = clock() - planStarted;
      log(`plan done ${planMs}ms steps=${plan?.steps.length ?? 0} expanded=${plan?.expanded ?? 0}`);
      replanned = true;
      stuckCount = 0;
      watchDoors = parts.doors;
      watchPickups = parts.pickups;
      watchThreat = parts.threat;
      if (reason === "threat") threatReplanAt = clock();
      planAt = clock();
      pending = "";
      lastReason = reason;
      if (!plan) {
        log(`no plan: ${noPlanReason(session, stand?.place ?? placeWanted(goal), pose, gate)}`);
        return satisfies(worldState(), goal.want) ? 0 : 2;
      }
    } else {
      watchPickups = parts.pickups;
    }

    const id = plan?.steps[0];
    if (!plan || !id) {
      pending = "plan exhausted";
      plan = undefined;
      opts.onTick?.();
      await sleepRest(loopStart);
      continue;
    }
    // R3: resolve the plan's first action through the runtime once per replan. A same
    // action/target keeps the instance (no start, no state reset); a committed crossing
    // survives a safety/threat/door/pickup replan even when the plan's first step differs;
    // a target change cancels the old instance (its onAbort releases a token) and creates.
    if (replanned || !exec) {
      replanned = false;
      const cut = id.indexOf(":");
      const plannedKind = cut < 0 ? id : id.slice(0, cut);
      const plannedArg = cut < 0 ? "" : id.slice(cut + 1);
      const resolved = runtime.resolve({
        id,
        kind: plannedKind,
        arg: plannedArg,
        reason: lastReason,
        create: () => begin(id, pose),
      });
      if (resolved.status === "kept") {
        exec = resolved.step;
      } else if (resolved.status === "created") {
        failStreak = 0;
        if (resolved.step.id.startsWith("takeCover:")) log(`cover start ${resolved.step.id}`);
        exec = resolved.step;
        log(`start ${id} t=${secs()}s reason=${lastReason}`);
        lastReason = "plan";
      } else if (resolved.status === "exhausted") {
        // R3d: the action/target is out of its one-retry budget for the run. Block it so the
        // planner chooses a different action/target (the alternative stand) and never re-creates
        // it; the bounded wait lets the crowd clear first. No clear/same-id re-approach.
        blockedActions.add(id);
        waitUntil = clock() + D.plan.exhaustedWaitMs;
        log(`planner wait id=${id} ms=${D.plan.exhaustedWaitMs} t=${secs()}s`);
        pending = "exhausted-wait";
        plan = undefined;
        exec = undefined;
        send({ moveX: 0, moveZ: 0, yaw: pose.yaw });
        opts.onTick?.();
        await sleepRest(loopStart);
        continue;
      } else {
        // Unavailable (the binder could not create the step): the existing goal-demote path
        // (the cover bind failures). The exhausted response is above, not this demote.
        failStreak += 1;
        if (planGoalId !== undefined && planGoalId === failedGoalId) failedGoalCount += 1;
        else {
          failedGoalId = planGoalId;
          failedGoalCount = 1;
        }
        if (planGoalId !== undefined && failedGoalCount >= 2) {
          demotedGoal = planGoalId;
          failedGoalId = undefined;
          failedGoalCount = 0;
          failStreak = 0;
          log(`demote goal id=${planGoalId}`);
        }
        log(`start ${id} t=${secs()}s reason=${lastReason}`);
        log(`finish ${id} t=${secs()}s dt=0.00s failed`);
        if (failStreak >= 2) return 2;
        pending = `${id} failed`;
        plan = undefined;
        exec = undefined;
        opts.onTick?.();
        await sleepRest(loopStart);
        continue;
      }
    }
    const result = exec.tick(pose, tick, clock());
    tick += 1;
    if (result === "done") {
      if (exec.kind === "goToDoor") {
        // 259: the door step ends at the NEAR stand; it is not a crossing.
        pendingDoor = { id: exec.arg.split(":")[0] ?? "", at: clock(), place: here() ?? "-" };
        log(`GUARD crossing arm side=near place=${pendingDoor.place}`);
      } else if (exec.kind === "goTo") {
        const arm = crossingArm(pendingDoor, here());
        if (arm !== undefined) {
          // 259: the crossing is the goTo that changes the place; arm here only.
          lastDoorDone = { ...arm, at: clock(), place: here() ?? "-" };
          pendingDoor = undefined;
          log(`GUARD crossing arm side=far place=${lastDoorDone.place}`);
        }
      }
      exec.onDone?.();
      runtime.done(exec);
      finish(exec);
      pending = `${exec.id} finished`;
      plan = undefined;
      exec = undefined;
      stuckCount = 0;
    } else if (result === "failed") {
      finish(exec, true);
      // R3: the runtime owns the one retry per step. The first failure returns the
      // retry to the planner (the next resolve re-creates the same action/target);
      // the second exhausts it, and the runtime then refuses that step so the planner
      // chooses a different action/goal (the goal-demote path above).
      runtime.failed(exec);
      pending = `${exec.id} failed`;
      plan = undefined;
      exec = undefined;
      stuckCount = 0;
      // 323: the hot-loop guard — a step that dies on its first ticks must not be
      // re-created at 5 Hz (the operator's endless orbit in the hall).
      await delay(1_200);
    } else if (result === "stuck") {
      stuckCount += 1;
      if (stuckCount === 1) stuckAt = clock();
      if (stuckCount >= 2) {
        // R3b: the runtime owns the one-retry budget for failed and stuck alike (the old
        // stuckOutcome signature policy is gone). The first stuck retries; the second
        // exhausts the action/target and returns to the planner (the runtime then refuses it).
        // R5 363: the stuck event duration (the follower's no-progress window + this run's
        // debounce/hold) is logged for the gate's >5 s row; the gym parses the dt.
        const outcome = runtime.stuck(exec);
        const stuckDur = (STUCK_TICKS / INPUT_HZ + (clock() - stuckAt) / 1000 + 1.5).toFixed(2);
        if (outcome === "retry") log(`stuck: avoid id=${exec.id} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} retry=1 dt=${stuckDur}s`);
        else log(`stuck: exhausted id=${exec.id} at=${pose.x.toFixed(2)},${pose.z.toFixed(2)} dt=${stuckDur}s`);
        pending = "stuck";
        plan = undefined;
        exec = undefined;
        stuckCount = 0;
        // 323: same guard on the stuck path (two ticks of grief, then a pause).
        await delay(1_500);
      }
    } else {
      stuckCount = 0;
    }
    opts.onTick?.();
    await sleepRest(loopStart);
  }
  } finally {
    runtime.abort("mission-end");
    // The runtime aborts its active step; the seam's onAbort is idempotent (it
    // releases the token once). Keep the direct hook for a step the runtime has
    // already detached (a stuck give-up).
    exec?.onAbort?.();
  }
  return 3;

}

/** The place a goal names, if any (`at` for reach goals; stand goals use the stand). */
function placeWanted(goal: Goal): string | undefined {
  const at = goal.want.at;
  return typeof at === "string" ? at : undefined;
}

/**
 * Why the plan was empty. A goal behind a locked door whose key is not held is
 * named `door-locked`; anything else stays `unsatisfiable`.
 * @post Lowercase-hyphen, matching the command host's `no plan: ([a-z-]+)` capture.
 */
function noPlanReason(session: BotSession, place: string | undefined, pose: Pose, gate: (portal: ScenePortal) => Gate): string {
  if (!place) return "unsatisfiable";
  const graph = session.world.sceneGraph();
  if (!graph || !graph.placeById.has(place)) return "unsatisfiable";
  const route = planRoute(graph, pose, place, gate);
  const alt = route.lockedAlternative;
  if (!alt || alt.doors.length === 0) return "unsatisfiable";
  const held = new Set(session.world.keys());
  const blocked = alt.doors.some((door) => door.key === undefined || !held.has(door.key));
  return blocked ? "door-locked" : "unsatisfiable";
}


async function sleepRest(started: number): Promise<void> {
  const left = STEP_MS - (Date.now() - started);
  if (left > 0) await delay(left);
}

/* --- 267: door threading ---------------------------------------------------
 * A local controller for the 0.17 m aperture: centerline exit with a 0.4 m
 * lookahead, a 0.27 input scale (1.35 m/s at MOVE_SPEED 5), no side probes /
 * slide / avoid, and a bounded re-thread. The corridor's half-width comes from
 * the wall gap at the portal line (min with the portal width), per the 2026-12-04
 * review. The live walk uses it within 1.5 m of the leaf; the matrix driver
 * imports these two functions (no re-implementation).
 */

/** 267: the thread's lookahead to the centerline point (research §6). */
/** 267: the input scale cap — 0.27 × MOVE_SPEED 5 = 1.35 m/s (review §2.2). */
/** 267: enter the thread within this distance of the wall plane. */
/** 267: exit once this far past the wall plane (the leaf). */
/** 267: re-thread attempts before the thread fails (no point nav). */
/** 267: a corridor narrower than this half-width is not traversable. */

/** 267: a door-threading corridor derived from the aperture geometry. */


/** 267: one thread tick. */



