/**
 * Task 235 P0 — the doctrine defaults-parity trace. Offline: no host, no session.
 *
 * The probe keeps its canonical `../src/…` imports; `npm run probe -- --tree proto
 * doctrine-parity.ts` runs the fork. The stdout ndjson is the *decision* trace
 * (`id:name:ok:code:why` + the plan/args/pose fields) and is the byte-identical
 * artifact: run it on the base tree (all constants in code) and again after the
 * Doctrine wiring, and `diff` the two files. Wall-clock ms is not in the artifact
 * (it cannot be byte-stable); it goes to stderr as `PERF … planMs=…`.
 *
 * The resolved doctrine is reported on stderr (`BRAIN doctrine=…`), never stdout,
 * so a run before the loader exists still produces the same artifact.
 *
 * Run: npm run probe -- --tree proto doctrine-parity.ts [--edit]
 */
import { existsSync, readFileSync } from "node:fs";
import { loadArena } from "../../../src/server/world-loader.ts";
import { parseSceneGraph } from "../../../src/shared/scene-graph.ts";
import { createBotContext, groundActions, placeOfPickup, type BotCtx } from "../../../src/shared/bots/actions.ts";
import { plan, type Action, type Goal, type Plan, type WorldState } from "../../../src/shared/bots/goap.ts";
import { buildWorldState } from "../../../src/shared/bots/state.ts";
import { reach, standAt, type StandGoal } from "../../../src/shared/bots/goals.ts";
import { resolveStand } from "../../../src/shared/nav/stand.ts";
import { createMotionPredictor, type PredictPose } from "../src/predict.ts";
import { assaultGoal, chooseCombatGoal, combatGoals, combatHeuristic } from "../src/combat.ts";
import { parseCommand } from "../src/commands.ts";
import type { PickupPlacement } from "../../../src/shared/pickups.ts";
import type { FloorBox } from "../../../src/shared/movements.ts";

const argv = process.argv.slice(2);
const EDIT = argv.includes("--edit");
const PLAN_MS = 600;
const COLD_MS = 10_000;

/** One stable ndjson row; stdout only, so the parity diff is the decision trace. */
function row(fields: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(fields)}\n`);
}
function perf(id: string, from: number): void {
  console.error(`PERF id=${id} planMs=${(performance.now() - from).toFixed(1)}`);
}
const poseText = (p: PredictPose | undefined): string => p
  ? `${p.x.toFixed(4)},${p.y.toFixed(4)},${p.z.toFixed(4)},${p.yaw.toFixed(4)}`
  : "none";

// ---- 0. the brain file (absent on the base tree) ---------------------------
// The tree switch fires after resolution, so a probe cannot import a module that
// exists only in the fork (`../src/brain-json.ts`). The driver reads the file
// itself: the same JSON the loader resolves, tree-agnostic, and present only
// after the P0 wiring. The loader's own `BRAIN doctrine=` dump is the live run's.
type PredictTier = { snapM: number; blend: number };
const BRAIN_PATH = process.env.CE_BRAIN ?? "brains/soldier-default.json";
let fileDoctrine: Record<string, unknown> | undefined;
if (existsSync(BRAIN_PATH)) {
  const brain = JSON.parse(readFileSync(BRAIN_PATH, "utf8")) as { id?: string; doctrine?: Record<string, unknown> };
  fileDoctrine = brain.doctrine;
  console.error(`BRAIN file=${BRAIN_PATH} id=${brain.id ?? "?"}`);
  console.error(`BRAIN doctrine=${JSON.stringify(brain.doctrine)}`);
} else {
  console.error(`DOCTRINE source=absent (no ${BRAIN_PATH}; base tree, constants in code)`);
}
const predictTier = (): PredictTier | undefined => {
  const tier = fileDoctrine?.predict as Partial<PredictTier> | undefined;
  return tier && typeof tier.snapM === "number" && typeof tier.blend === "number"
    ? { snapM: tier.snapM, blend: tier.blend }
    : undefined;
};
// The extra argument is a JS no-op on the base tree (its signature is 1-arg):
// the base trace stays the base trace, and the wired tree reads the file.
const predict = (): ReturnType<typeof createMotionPredictor> =>
  (createMotionPredictor as unknown as (owned: boolean, tier?: PredictTier) => ReturnType<typeof createMotionPredictor>)(true, predictTier());
const parse = (raw: { name: string; args?: Record<string, unknown> }): ReturnType<typeof parseCommand> =>
  fileDoctrine
    ? (parseCommand as unknown as (raw: typeof raw, doctrine: Record<string, unknown>) => ReturnType<typeof parseCommand>)(raw, fileDoctrine)
    : parseCommand(raw);

// ---- 1. the predictor: the default snap/blend ------------------------------
{
  const boxes: FloorBox[] = [{ minX: -50, maxX: 50, minZ: -50, maxZ: 50, minY: 0, maxY: 0 }];
  const p = predict();
  const steps: Array<[string, { x: number; y: number; z: number; yaw: number }, { moveX: number; moveZ: number; yaw: number } | undefined]> = [
    ["init", { x: 0, y: 0, z: 0, yaw: 0 }, undefined],
    ["blend-0.20", { x: 0.6, y: 0, z: 0, yaw: 0 }, { moveX: 1, moveZ: 0, yaw: 0 }],
    ["blend-0.36", { x: 0.75, y: 0, z: 0, yaw: 0 }, { moveX: 1, moveZ: 0, yaw: 0 }],
    ["blend-0.48", { x: 0.8, y: 0, z: 0.1, yaw: 0.1 }, { moveX: 1, moveZ: 0, yaw: 0.1 }],
    ["snap-3.0", { x: 5, y: 0, z: 0, yaw: 0 }, { moveX: 0, moveZ: 0, yaw: 0 }],
    ["blend-under-snap-0.99", { x: 4.01, y: 0, z: 0.02, yaw: 0 }, { moveX: 0, moveZ: 0, yaw: 0 }],
  ];
  for (const [id, auth, cmd] of steps) {
    const out = p.advance(auth, cmd, boxes, 0.35);
    row({ id: `predict:${id}`, name: "predict", ok: true, code: 0, why: "-", pose: poseText(out) });
  }
}

// ---- 2. the handler defaults (the parser seam) -----------------------------
{
  const raw: Array<{ id: string; args?: Record<string, unknown> }> = [
    { id: "hunt" },
    { id: "patrol", args: { places: ["outside", "brutalist-building-1-cbake.floor-1.hall"] } },
    { id: "defend" },
    { id: "defend", args: { minutes: 1 } },
    { id: "projectile" },
    { id: "projectile", args: { throws: 9 } },
  ];
  for (const one of raw) {
    const parsed = parse({ name: one.id, ...(one.args ? { args: one.args } : {}) });
    const isError = "error" in parsed;
    row({
      id: `parse:${one.id}${one.args ? `:${JSON.stringify(one.args)}` : ""}`,
      name: "parse",
      ok: !isError,
      code: isError ? 1 : 0,
      why: isError ? parsed.error : "-",
      args: isError ? null : parsed,
    });
  }
}

// ---- 3. the combat-ladder plan states (tests/combat-goap.ts) ---------------
const act = (id: string, pre: WorldState, eff: WorldState, cost: number): Action<BotCtx> => ({ id, pre, eff, cost });
const at = "outside";
const crate = "health-crate-1";
const ladderState = (extra: WorldState): WorldState => ({ at, ...extra });
/** One ladder plan: chosen goal, first step, full step list, expansion count. */
function ladder(id: string, state: WorldState, actions: Action<BotCtx>[], goal?: Goal): void {
  const started = performance.now();
  const found: Plan | undefined = chooseCombatGoal(state, combatGoals(state, goal), actions, undefined as unknown as BotCtx, () => ({
    deadlineMs: Date.now() + PLAN_MS,
    now: () => Date.now(),
    heuristic: (s: WorldState) => (s.hpHigh ? 0 : 1),
  }));
  perf(id, started);
  row({
    id: `goap:${id}`,
    name: "ladder",
    ok: found !== undefined,
    code: found ? 0 : 2,
    why: found ? "plan" : "no-plan",
    goal: found?.goal ?? "none",
    first: found?.steps[0] ?? null,
    steps: found?.steps ?? null,
    expanded: found?.expanded ?? 0,
  });
}

ladder("hp30+crate", ladderState({ hpWounded: true, [`avail:${crate}`]: true }), [
  act(`seekHealth:${crate}`, { hpWounded: true, [`avail:${crate}`]: true, at }, { hpHigh: true, [`avail:${crate}`]: false }, 2),
]);
ladder("hp80+underFire", ladderState({ hpHigh: true, underFire: true, threatVisible: true }), [
  act("takeCover:1.0,1.0", { underFire: true, threatVisible: true }, { inCover: true, defended: true }, 1.5),
  act("returnFire:7", { hasWeapon: true, hasAmmo: true, threatVisible: true }, { threatDown: true, defended: true }, 8),
]);
ladder("hp100+threat", ladderState({ hpHigh: true, threatVisible: true, hasWeapon: true, hasAmmo: true }), [
  act("returnFire:7", { hasAmmo: true, hasWeapon: true }, { threatDown: true, defended: true }, 8),
  act("takeCover:1.0,1.0", { underFire: true, threatVisible: true }, { inCover: true, defended: true }, 1.5),
], assaultGoal(7));
ladder("hp100+none", ladderState({ hpHigh: true }), []);
ladder("critical+order", ladderState({ hpWounded: true, hpCritical: true, hasWeapon: true, hasAmmo: true, threatVisible: true, [`avail:${crate}`]: true }), [
  act(`seekHealth:${crate}`, { hpWounded: true, [`avail:${crate}`]: true, at }, { hpHigh: true, [`avail:${crate}`]: false }, 2),
  act("returnFire:7", { hasAmmo: true, hasWeapon: true }, { threatDown: true, defended: true }, 16),
], assaultGoal(7));
ladder("no-crate", ladderState({ hpWounded: true }), []);
for (const [id, wounded] of [
  ["flip-hp80", false],
  ["flip-hp40", true],
] as const) {
  const state: WorldState = { at, underFire: true, threatVisible: true, hasWeapon: true, hasAmmo: true, ...(wounded ? { hpWounded: true } : { hpHigh: true }) };
  ladder(id, state, [
    act("takeCover:9.0,9.0", { underFire: true, threatVisible: true }, { inCover: true, defended: true }, wounded ? 10 * 0.6 : 10),
    act("returnFire:7", { hasWeapon: true, hasAmmo: true, threatVisible: true }, { threatDown: true, defended: true }, wounded ? 8 * 2 : 8),
  ]);
}

// ---- 4. the real graph: reach, stand, door, pickup, closure, floor ---------
// `loadArena` prints one prop line per placement; keep stdout the artifact.
const consoleLog = console.log;
console.log = (...args: unknown[]) => console.error(...args);
const arena = loadArena();
console.log = consoleLog;
const graph = parseSceneGraph(JSON.parse(readFileSync("web/game/scene-graph.json", "utf8")), arena.view.doors).graph;
if (!graph) {
  console.error("FATAL no scene graph");
  process.exit(2);
}
const HALL = "brutalist-building-1-cbake.floor-1.hall";
const doorView = arena.view.doors.map((door) => ({ ...door, open: false, locked: door.locked === true }));
const KEY: PickupPlacement = {
  id: "key", kind: "key", model: "key.glb", amount: 1,
  minX: -7.1, maxX: -6.7, minY: 0.8, maxY: 1.2, minZ: 27.2, maxZ: 27.6,
} as PickupPlacement;
const HALL_CRATE: PickupPlacement = {
  id: "health-crate-hall", kind: "health", model: "crate.glb", amount: 1,
  minX: -30, maxX: -29.6, minY: 0.2, maxY: 0.6, minZ: 27.2, maxZ: 27.6,
} as PickupPlacement;
const pickups = [KEY, HALL_CRATE];
const allDoors = arena.view.doors.map((door) => ({ id: door.id, open: false, locked: door.locked === true }));
const baseState = (): WorldState => buildWorldState({ at, pickups: pickups.map((p) => p.id), doors: allDoors });
const ctx = createBotContext(graph, pickups);
/** A fresh deadline per plan: one shared one expires the later cases. */
const opts = (): { deadlineMs: number; now: () => number; heuristic: () => number } => ({ deadlineMs: Date.now() + COLD_MS, now: () => Date.now(), heuristic: () => 0 });

/** One plan over the real graph; `extra` is the goal's own action set. */
function graphPlan(id: string, goal: Goal, state: WorldState, extra: Action<BotCtx>[] = [], stand?: ReturnType<typeof resolveStand>): void {
  const started = performance.now();
  const actions = [...groundActions(graph, pickups, [goal], stand), ...extra];
  const found = plan(state, goal, actions, ctx, opts());
  perf(id, started);
  row({
    id: `graph:${id}`,
    name: "plan",
    ok: found !== undefined,
    code: found ? 0 : 2,
    why: found ? "plan" : "no-plan",
    goal: found?.goal ?? "none",
    first: found?.steps[0] ?? null,
    steps: found?.steps ?? null,
    expanded: found?.expanded ?? 0,
  });
}

// 4a reach the hall across the shut exits.
graphPlan("reach-hall", reach(HALL), baseState());
// 4b stand at a point inside the hall.
{
  const bounds = graph.placeById.get(HALL)?.bounds;
  const x = bounds ? (bounds.minX + bounds.maxX) / 2 : -30;
  const z = bounds ? (bounds.minZ + bounds.maxZ) / 2 : 27;
  const target = { kind: "point" as const, x: Math.round(x * 100) / 100, y: graph.placeById.get(HALL)?.y ?? 0, z: Math.round(z * 100) / 100 };
  const stand = resolveStand(target, graph, doorView, { from: { x: -13.9, y: 0, z: 16.5 } });
  const goal = standAt(target) as StandGoal;
  graphPlan("stand-hall", goal, baseState(), [], stand);
}
// 4c stand at one side of the first door on the building.
{
  const portal = graph.portals.find((item) => item.kind === "door" && doorView.some((door) => door.id === (item.door ?? item.id)));
  const doorId = portal ? (portal.door ?? portal.id) : undefined;
  if (!doorId) {
    row({ id: "graph:stand-door", name: "plan", ok: false, code: 2, why: "no-door", goal: "none", first: null, steps: null, expanded: 0 });
  } else {
    const target = { kind: "door" as const, doorId };
    const stand = resolveStand(target, graph, doorView, { from: { x: -13.9, y: 0, z: 16.5 } });
    graphPlan("stand-door", standAt(target) as StandGoal, baseState(), [], stand);
  }
}
// 4d pick up the key in the hall (cross the shut doors).
{
  const place = placeOfPickup(graph, KEY);
  graphPlan("pickup-key", { id: `retrieve:${KEY.id}@${place}`, want: { [`holding:${KEY.id}`]: true }, priority: () => 5 }, baseState());
}
// 4e the locked-door closure: a wounded survive plan needs the key first.
// The action set is large (277), so the search gets the floor heuristic and a
// 60 s cap: a flat Dijkstra at 10 s was still expanding (nondeterministic cut).
{
  const state = { ...baseState(), hpWounded: true } as WorldState;
  const cratePlace = placeOfPickup(graph, HALL_CRATE);
  const seek = act(`seekHealth:${HALL_CRATE.id}`, { hpWounded: true, [`avail:${HALL_CRATE.id}`]: true, at: cratePlace }, { hpHigh: true, [`avail:${HALL_CRATE.id}`]: false }, 1);
  const goal: Goal = { id: "survive", want: { hpHigh: true }, priority: () => 80 };
  const actions = [...groundActions(graph, pickups, [{ want: { at: cratePlace } }]), seek];
  const started = performance.now();
  const found = plan(state, goal, actions, ctx, {
    deadlineMs: Date.now() + 60_000,
    now: () => Date.now(),
    heuristic: combatHeuristic(goal, actions, ctx),
  });
  perf("closure", started);
  row({
    id: "graph:closure", name: "plan", ok: found !== undefined,
    code: found ? 0 : 2, why: found ? "plan" : "no-plan",
    goal: found?.goal ?? "none", first: found?.steps[0] ?? null,
    steps: found?.steps ?? null, expanded: found?.expanded ?? 0,
  });
}
// 4f the floor heuristic over a far place (the plan must still be found).
{
  const FAR = "brutalist-building-2-cbake-3.rect21094-3-6";
  const farBounds = graph.placeById.get(FAR)?.bounds;
  if (!farBounds) {
    row({ id: "graph:floor", name: "plan", ok: false, code: 2, why: "no-place", goal: "none", first: null, steps: null, expanded: 0 });
  } else {
    const farX = (farBounds.minX + farBounds.maxX) / 2;
    const farZ = (farBounds.minZ + farBounds.maxZ) / 2;
    const farCrate: PickupPlacement = {
      id: "health-crate-far", kind: "health", model: "crate.glb", amount: 1,
      minX: farX - 0.2, maxX: farX + 0.2, minY: 0.2, maxY: 0.6, minZ: farZ - 0.2, maxZ: farZ + 0.2,
    } as PickupPlacement;
    const farPlace = placeOfPickup(graph, farCrate);
    const farState = { ...buildWorldState({ at, pickups: [KEY.id, farCrate.id], doors: allDoors }), hpWounded: true } as WorldState;
    const seekFar: Action<BotCtx> = {
      id: `seekHealth:${farCrate.id}`,
      pre: { hpWounded: true, [`avail:${farCrate.id}`]: true, at: farPlace },
      eff: { hpHigh: true, [`avail:${farCrate.id}`]: false },
      cost: (s, c) => Math.max(0.5, c.routeCost(String(s.at), farPlace, s)) / 4,
    };
    const farCtx = createBotContext(graph, [KEY, farCrate]);
    const started = performance.now();
    const found = plan(farState, { id: "survive", want: { hpHigh: true }, priority: () => 80 }, [...groundActions(graph, [KEY, farCrate], [{ want: { at: farPlace } }]), seekFar], farCtx, opts());
    perf("floor", started);
    row({
      id: "graph:floor",
      name: "plan",
      ok: found !== undefined,
      code: found ? 0 : 2,
      why: found ? "plan" : "no-plan",
      goal: found?.goal ?? "none",
      first: found?.steps[0] ?? null,
      steps: found?.steps ?? null,
      expanded: found?.expanded ?? 0,
    });
  }
}

// ---- 5. the edit probe (not part of the parity artifact) -------------------
// `--edit` shows what a JSON value moves: the resolved doctrine and the same
// predictor inputs under the resolved blend and under 0.5. Stderr only.
if (EDIT) {
  const tier = predictTier();
  if (!tier) {
    console.error("EDIT skipped=no-doctrine (base tree)");
  } else {
    const boxes: FloorBox[] = [{ minX: -50, maxX: 50, minZ: -50, maxZ: 50, minY: 0, maxY: 0 }];
    for (const blend of [tier.blend, 0.5]) {
      const p = (createMotionPredictor as unknown as (owned: boolean, tier: PredictTier) => ReturnType<typeof createMotionPredictor>)(true, { ...tier, blend });
      p.advance({ x: 0, y: 0, z: 0, yaw: 0 }, undefined, boxes, 0.35);
      const out = p.advance({ x: 0.6, y: 0, z: 0, yaw: 0 }, { moveX: 1, moveZ: 0, yaw: 0 }, boxes, 0.35);
      console.error(`EDIT blend=${blend} pose=${poseText(out)}`);
    }
  }
}
