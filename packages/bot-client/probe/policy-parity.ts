/**
 * Task 237 P1 — the offline policy parity driver.
 *
 * Runs the combat-goap ladder states plus four live-shaped vocabulary states
 * through the brain's combat seam, and prints the grounded action set (id + cost
 * to 1e-9), the goal ladder (`id@priority`) and the chosen plan (`steps`), so a
 * `combat.ts` run and a JSON-policy run diff line for line.
 *
 * The seam is `../src/brain.ts` (redirected to `proto/brain.ts` by `--tree proto`):
 * before P1 its `policy` input is absent and it delegates to `combat.ts`; after,
 * the brain file's `policy` drives it. No host, no build.
 *
 * Run: npm run probe -- --tree proto policy-parity.ts
 */
import { readFileSync } from "node:fs";
import { loadArena } from "../../../src/server/world-loader.ts";
import { parseSceneGraph, placeAt } from "../../../src/shared/scene-graph.ts";
import { createBotContext, groundActions } from "../../../src/shared/bots/actions.ts";
import { buildWorldState } from "../../../src/shared/bots/state.ts";
import type { Action, Goal, WorldState } from "../../../src/shared/bots/goap.js";
import type { BotCtx } from "../../../src/shared/bots/actions.ts";
import type { BotSession } from "../src/connection.ts";
import { loadBrain, type BrainPolicy } from "../src/brain-json.ts";
import { combatActionsFor, combatFactsFor, combatGoalsFor, chooseCombatGoal, type VocabularyInput } from "../src/brain.ts";

const out = (row: Record<string, unknown>): void => {
  process.stdout.write(`${JSON.stringify(row)}\n`);
};

// ---- the evaluator validation matrix (`--eval`) ---------------------------
// Every case is a policy the loader MUST reject with a JSON path, never a
// runtime throw inside the planner. Run: … policy-parity.ts --eval
if (process.argv.includes("--eval")) {
  const { mergePolicy } = await import("../src/brain-json.ts") as { mergePolicy: (raw: unknown) => unknown };
  const good = {
    params: { a: 1 },
    facts: { f: true },
    actions: [{ id: "x", exec: "pickup", bind: "healthCrate", cost: 1 }],
    goals: [{ id: "g", want: { f: true }, priority: 1 }],
    orders: {},
  };
  const clone = (over: (b: typeof good) => void): unknown => {
    const b = JSON.parse(JSON.stringify(good)) as typeof good;
    over(b);
    return b;
  };
  const cases: Array<{ name: string; raw: unknown; path: string }> = [
    { name: "unknown-op", raw: clone((b) => { (b.facts as Record<string, unknown>).f = { bogus: [1] }; }), path: "policy.facts.f" },
    { name: "unknown-var", raw: clone((b) => { (b.facts as Record<string, unknown>).f = { var: "x.hp" }; }), path: "policy.facts.f" },
    {
      name: "depth-9",
      raw: clone((b) => {
        let e: unknown = true;
        for (let i = 0; i < 9; i += 1) e = { if: [true, e, false] };
        (b.facts as Record<string, unknown>).f = e;
      }),
      path: "policy.facts.f",
    },
    {
      name: "nodes-over-64",
      raw: clone((b) => {
        const args: unknown[] = [];
        for (let i = 0; i < 70; i += 1) args.push(true);
        (b.facts as Record<string, unknown>).f = { and: args };
      }),
      path: "policy.facts.f",
    },
    { name: "non-finite-literal", raw: clone((b) => { (b.actions[0] as Record<string, unknown>).cost = Infinity; }), path: "policy.actions[0].cost" },
    { name: "unknown-exec", raw: clone((b) => { (b.actions[0] as Record<string, unknown>).exec = "dance"; }), path: "policy.actions[0].exec" },
    { name: "goal-fact-unproduced", raw: clone((b) => { b.goals[0]!.want = { unicorn: true } as never; }), path: "policy.goals[0].want.unicorn" },
    { name: "bare-string-cost", raw: clone((b) => { (b.actions[0] as Record<string, unknown>).cost = "eight"; }), path: "policy.actions[0].cost" },
  ];
  let failed = 0;
  for (const one of cases) {
    let error = "";
    try {
      mergePolicy(one.raw);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    const ok = error !== "" && error.includes(one.path);
    if (!ok) failed += 1;
    out({ case: one.name, ok, path: one.path, error });
  }
  // A valid policy still loads.
  let validOk = true;
  try {
    mergePolicy(good);
  } catch (err) {
    validOk = false;
    out({ case: "valid", ok: false, path: "-", error: err instanceof Error ? err.message : String(err) });
  }
  if (validOk) out({ case: "valid", ok: true, path: "-", error: "" });
  process.exit(failed === 0 && validOk ? 0 : 1);
}
const perf = (id: string, from: number): void => {
  console.error(`PERF id=${id} planMs=${(performance.now() - from).toFixed(1)}`);
};
const round9 = (n: number): number => Math.round(n * 1e9) / 1e9;

// ---- the brain file: its policy decides which vocabulary runs --------------
let policy: BrainPolicy | undefined;
try {
  const brain = loadBrain("brains/soldier-default.json", (line) => console.error(line)) as { policy?: BrainPolicy };
  policy = brain.policy;
} catch (err) {
  console.error(`BRAIN error=${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
}
console.error(`PARITY vocabulary=${policy ? "policy" : "combat.ts"}`);

// ---- the real graph, and a fake session (no host, no socket) --------------
const consoleLog = console.log;
console.log = (...args: unknown[]) => console.error(...args);
const arena = loadArena();
console.log = consoleLog;
const graph = parseSceneGraph(JSON.parse(readFileSync("web/game/scene-graph.json", "utf8")), arena.view.doors).graph;
if (!graph) {
  console.error("FATAL no scene graph");
  process.exit(2);
}
type Pawn = { id: number; x: number; y: number; z: number };
type Crate = { id: string; kind: "health" | "ammo"; minX: number; maxX: number; minY: number; maxY: number; minZ: number; maxZ: number };
const crate = (id: string, kind: "health" | "ammo", x: number, z: number): Crate => ({
  id, kind, minX: x - 0.2, maxX: x + 0.2, minY: 0.2, maxY: 0.6, minZ: z - 0.2, maxZ: z + 0.2,
});
const HALL = { x: -33.14, y: 0, z: 28.5 };
const crates: Crate[] = [
  crate("health-crate-hall", "health", -29.8, 27.4),
  crate("health-crate-out", "health", -8, 20),
  crate("ammo-crate-hall", "ammo", -30.8, 27.4),
];
const doors = arena.view.doors.map((door) => ({ id: door.id, open: false, locked: door.locked === true }));
const pickups = crates.map((c) => ({ ...c, model: "crate.glb", amount: 1 }) as never);

function fakeSession(opts: {
  self?: Pawn;
  others?: Pawn[];
  hp?: number;
  ammo?: number;
  weapon?: string;
  aabbs?: Array<{ minX: number; maxX: number; minZ: number; maxZ: number; minY?: number; maxY?: number }>;
}): BotSession {
  const world = {
    self: () => opts.self,
    others: () => opts.others ?? [],
    playerIds: () => new Set<number>(),
    health: () => ({ hp: opts.hp ?? 100, dead: false }),
    healthOf: (id: number) => ({ hp: opts.hp ?? 100, dead: false, id }),
    pickups: () => new Set(crates.map((c) => c.id)),
    pickupPlacements: () => crates,
    sceneGraph: () => graph,
    placeOf: (p: { x: number; y: number; z: number }) => placeAt(graph, p.x, p.y ?? 0, p.z),
    aabbs: opts.aabbs ?? [],
    weapon: () => opts.weapon ?? "laser",
    ammo: () => opts.ammo ?? 10,
    pawnRadius: 0.35,
    pawnHeight: 1.8,
  };
  return { world } as unknown as BotSession;
}
const ctx: BotCtx = createBotContext(graph, pickups as never);
const baseInput = (over: Partial<VocabularyInput> & { self?: Pawn; mission?: Goal } = {}): { input: VocabularyInput; session: BotSession } => {
  const session = fakeSession({
    self: over.self,
    others: over.others ?? [],
    hp: over.hp,
    ammo: over.ammo,
    weapon: over.weapon,
    aabbs: over.aabbs,
  });
  const input: VocabularyInput = {
    clock: over.clock ?? { hp: over.hp ?? 100, at: -Infinity },
    now: 1_000_000,
    ...(over.target !== undefined ? { target: over.target } : {}),
    ...(over.enemies !== undefined ? { enemies: over.enemies } : {}),
    ctx,
    ...(policy ? { policy } : {}),
  };
  return { input, session };
};

const actionLine = (actions: readonly Action<BotCtx>[], state: WorldState): string => actions
  .map((a) => {
    const v = typeof a.cost === "number" ? a.cost : a.cost(state, ctx);
    return `${a.id}|${round9(v)}`;
  })
  .join(",");

/** One state: facts, the action set, the ladder, and the plan. */
function caseRow(id: string, kind: string, session: BotSession, input: VocabularyInput, state: WorldState, mission: Goal | undefined): void {
  const facts = combatFactsFor(session, input, mission);
  const merged: WorldState = { ...state, ...facts };
  const combat = combatActionsFor(session, input);
  const ladder = combatGoalsFor(session, merged, mission, input);
  const planActions = [...groundActions(graph, pickups as never, [mission ?? { want: {} }]), ...combat];
  const started = performance.now();
  const plan = chooseCombatGoal(merged, ladder, planActions, ctx, () => ({
    deadlineMs: Date.now() + 600,
    now: () => Date.now(),
    heuristic: (s) => (s.hpHigh ? 0 : 1),
  }), (g) => (g.want.threatDown === true ? combat : planActions));
  perf(id, started);
  out({
    case: id,
    kind,
    facts: Object.keys(merged).filter((k) => k !== "at" && k !== "doors" && k !== "pickups" && k !== "heldKeys" && k !== "weapon" && k !== "ammo").sort(),
    actions: actionLine(combat, merged),
    goals: ladder.map((g) => `${g.id}@${g.priority(merged)}`).join(","),
    plan: plan ? `${plan.goal}:${plan.steps.join(">")}:${plan.expanded}` : "none",
  });
}

// ---- 1. the combat-goap ladder states (synthetic, the matrix inventory) ----
const act = (id: string, pre: WorldState, eff: WorldState, cost: number): Action<BotCtx> => ({ id, pre, eff, cost });
const at = "outside";
const crateId = "health-crate-1";
const stub = fakeSession({});
const ladderState = (extra: WorldState): WorldState => ({ at, ...extra });
const SCOPE_PLACE = "brutalist-building-1-cbake.floor-1.hall";

type MatrixCase = { id: string; state: WorldState; actions: Action<BotCtx>[]; mission?: Goal };
const matrix: MatrixCase[] = [
  { id: "hp30+crate", state: ladderState({ hpWounded: true, [`avail:${crateId}`]: true }), actions: [
    act(`seekHealth:${crateId}`, { hpWounded: true, [`avail:${crateId}`]: true, at }, { hpHigh: true, [`avail:${crateId}`]: false }, 2),
  ] },
  { id: "hp80+underFire", state: ladderState({ hpHigh: true, underFire: true, threatVisible: true }), actions: [
    act("takeCover:1.0,1.0", { underFire: true, threatVisible: true }, { inCover: true, defended: true }, 1.5),
    act("returnFire:7", { hasWeapon: true, hasAmmo: true, threatVisible: true }, { threatDown: true, defended: true }, 8),
  ] },
  { id: "hp100+threat", state: ladderState({ hpHigh: true, threatVisible: true, hasWeapon: true, hasAmmo: true }), actions: [
    act("returnFire:7", { hasAmmo: true, hasWeapon: true }, { threatDown: true, defended: true }, 8),
    act("takeCover:1.0,1.0", { underFire: true, threatVisible: true }, { inCover: true, defended: true }, 1.5),
  ], mission: { id: "assault:7", want: { threatDown: true }, priority: () => 60 } },
  { id: "hp100+none", state: ladderState({ hpHigh: true }), actions: [] },
  { id: "critical+order", state: ladderState({ hpWounded: true, hpCritical: true, hasWeapon: true, hasAmmo: true, threatVisible: true, [`avail:${crateId}`]: true }), actions: [
    act(`seekHealth:${crateId}`, { hpWounded: true, [`avail:${crateId}`]: true, at }, { hpHigh: true, [`avail:${crateId}`]: false }, 2),
    act("returnFire:7", { hasAmmo: true, hasWeapon: true }, { threatDown: true, defended: true }, 16),
  ], mission: { id: "assault:7", want: { threatDown: true }, priority: () => 60 } },
  { id: "no-crate", state: ladderState({ hpWounded: true }), actions: [] },
  { id: "flip-hp80", state: ladderState({ underFire: true, threatVisible: true, hasWeapon: true, hasAmmo: true, hpHigh: true }), actions: [
    act("takeCover:9.0,9.0", { underFire: true, threatVisible: true }, { inCover: true, defended: true }, 10),
    act("returnFire:7", { hasWeapon: true, hasAmmo: true, threatVisible: true }, { threatDown: true, defended: true }, 8),
  ] },
  { id: "flip-hp40", state: ladderState({ underFire: true, threatVisible: true, hasWeapon: true, hasAmmo: true, hpWounded: true }), actions: [
    act("takeCover:9.0,9.0", { underFire: true, threatVisible: true }, { inCover: true, defended: true }, 10 * 0.6),
    act("returnFire:7", { hasWeapon: true, hasAmmo: true, threatVisible: true }, { threatDown: true, defended: true }, 8 * 2),
  ] },
  { id: "rearm-scope-reach", state: { at, hasWeapon: true }, actions: [
    act("goTo:" + SCOPE_PLACE, {}, { at: SCOPE_PLACE }, 1),
    act("reload:crate", { hasAmmo: false }, { hasAmmo: true }, 2),
  ], mission: { id: `reach:${SCOPE_PLACE}`, want: { at: SCOPE_PLACE }, priority: () => 3 } },
  { id: "rearm-scope-assault", state: { at, hasWeapon: true }, actions: [
    act("goTo:" + SCOPE_PLACE, {}, { at: SCOPE_PLACE }, 1),
    act("reload:crate", { hasAmmo: false }, { hasAmmo: true }, 2),
  ], mission: { id: "assault:7", want: { threatDown: true }, priority: () => 60 } },
];

for (const one of matrix) {
  const input: VocabularyInput = { clock: { hp: 100, at: -Infinity }, now: 1_000_000, ctx, ...(policy ? { policy } : {}), ...(one.mission ? { target: one.mission.id.startsWith("assault:") ? Number(one.mission.id.split(":")[1]) : undefined } : {}) };
  // The synthetic state IS the input: recomputing facts from a stub would add
  // `hpHigh` on top of a hand-built `hpWounded` state. The ladder is under test.
  const merged: WorldState = one.state;
  const ladder = combatGoalsFor(stub, merged, one.mission, input);
  const started = performance.now();
  const plan = chooseCombatGoal(merged, ladder, one.actions, undefined as unknown as BotCtx, () => ({
    deadlineMs: Date.now() + 600,
    now: () => Date.now(),
    heuristic: (s: WorldState) => (s.hpHigh ? 0 : 1),
  }), (g) => (g.want.threatDown === true ? one.actions : one.actions));
  perf(`matrix:${one.id}`, started);
  out({
    case: one.id,
    kind: "matrix",
    facts: Object.keys(merged).filter((k) => k !== "at" && k !== "doors" && k !== "pickups" && k !== "heldKeys" && k !== "weapon" && k !== "ammo").sort(),
    actions: actionLine(one.actions, merged),
    goals: ladder.map((g) => `${g.id}@${g.priority(merged)}`).join(","),
    plan: plan ? `${plan.goal}:${plan.steps.join(">")}:${plan.expanded}` : "none",
  });
}

// ---- 2. the live-shaped vocabulary states (a fake session) ----------------
const WALL = { minX: -32.2, maxX: -32.0, minY: 0, maxY: 3, minZ: 29.5, maxZ: 31.5 };
const threatPawn: Pawn = { id: 7, x: -13.14, y: 0, z: 28.5 };
const selfPawn: Pawn = { id: 9, x: HALL.x, y: HALL.y, z: HALL.z };
const atHall = placeAt(graph, selfPawn.x, selfPawn.y, selfPawn.z).id;

{
  const { input, session } = baseInput({ self: selfPawn, hp: 30, others: [] });
  caseRow("vocab-heal", "vocab", session, input, buildWorldState({ at: atHall, pickups: crates.map((c) => c.id), doors, weapon: "laser", ammo: 10 }), undefined);
}
{
  const { input, session } = baseInput({
    self: selfPawn, hp: 80, others: [threatPawn], aabbs: [WALL],
    clock: { hp: 80, at: 1_000_000 - 100 },
  });
  caseRow("vocab-defend", "vocab", session, input, buildWorldState({ at: atHall, pickups: crates.map((c) => c.id), doors, weapon: "laser", ammo: 10 }), undefined);
}
{
  const mission: Goal = { id: "assault:7", want: { threatDown: true }, priority: () => 60 };
  const { input, session } = baseInput({ self: selfPawn, hp: 100, others: [threatPawn], aabbs: [WALL], target: 7 });
  caseRow("vocab-assault", "vocab", session, input, buildWorldState({ at: atHall, pickups: crates.map((c) => c.id), doors, weapon: "laser", ammo: 10 }), mission);
}
{
  const mission: Goal = { id: "assault:7", want: { threatDown: true }, priority: () => 60 };
  const { input, session } = baseInput({ self: selfPawn, hp: 100, others: [threatPawn], aabbs: [WALL], target: 7, ammo: 0 });
  caseRow("vocab-rearm", "vocab", session, input, buildWorldState({ at: atHall, pickups: crates.map((c) => c.id), doors, weapon: "laser", ammo: 0 }), mission);
}
