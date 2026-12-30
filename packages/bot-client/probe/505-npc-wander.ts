/**
 * Task 505 — the host NPC's standalone `npc-default` goal set + the old
 * `WanderNav` random reachable wander, against a fresh local host.
 *
 * The probe starts a live arena with `npcInstances:false`, seats the 8 host NPC
 * agents 1–8 itself (role `bot`, seat, team a/b from the team files), loads the
 * standalone `brains/npc-default.json` (the old four goals, no soldier goals),
 * runs the new `wander` mission on the proto tree for 60 s, and records the
 * per-seat old goal, sampled targets, routes, plans and positions.
 *
 * The offline half (always run, and with `--goals-only`): the old
 * `arbiter.judge` priority/latch parity (the proto `npcJudge` vs the shared
 * judge at the default tuning) and the resolved brain's source chain/goal ids.
 *
 * Run: npm run probe -- --tree proto 505-npc-wander.ts --seconds 60 --seats 8 --seed 20260917
 */
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startLiveArena } from "../../../test/support/live-arena.ts";
import { connectBot } from "../src/connection.ts";
import { openNodeSocket } from "../src/node-socket.ts";
import { resolveBrainFile, type BrainPolicy } from "../src/brain-json.ts";
import { runMission } from "../src/brain.ts";
import { NPC_TUNING_DEFAULTS, npcJudge } from "../proto/nav/wander.ts";
import { createMind, judge, type Mind, type MindSense } from "../../../src/shared/bots/arbiter.ts";

const argv = process.argv.slice(2);
const arg = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const SECONDS = Number(arg("seconds") ?? 60);
const SEATS = Number(arg("seats") ?? 8);
const SEED = Number(arg("seed") ?? 20260917);
const GOALS_ONLY = argv.includes("--goals-only");
const CHILD = argv.includes("--child");
const BRAIN = arg("brain") ?? "brains/npc-default.json";
const TEAM_FILES = ["packages/bot-client/teams/team-a.json", "packages/bot-client/teams/team-b.json"];

const print = (line: string): void => { process.stdout.write(`${line}\n`); };
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

if (process.env.BOT_CLIENT_TREE !== "proto") {
  print("505 ABORT: run with --tree proto (the POC is the proto fork)");
  process.exit(2);
}
print(`probe tree=${process.env.BOT_CLIENT_TREE}`);

// ---- the resolved brain -----------------------------------------------------
const resolved = resolveBrainFile(BRAIN);
const goals = resolved.brain.policy?.goals.map((goal) => goal.id) ?? [];
const params = resolved.brain.policy?.params ?? {};
print(`BRAIN sources=${resolved.sources.join(",")} hash=${resolved.hash.slice(0, 12)}`);
print(`BRAIN source-chain has-soldier-default=${resolved.sources.some((source) => source.includes("soldier-default")) ? 1 : 0}`);
print(`BRAIN policy goals=${goals.join(",")}`);
print(`BRAIN policy params=${Object.keys(params).length} actions=${resolved.brain.policy?.actions.length ?? 0}`);
const OLD_GOALS = ["wander", "escape", "evade", "fightback"];
const SOLDIER_GOALS = ["survive", "heal", "defend", "rearm", "mission", "idle"];
const missing = OLD_GOALS.filter((id) => !goals.includes(id));
const soldier = goals.filter((id) => SOLDIER_GOALS.includes(id));
print(`BRAINGOALS old-present=${missing.length === 0 ? 1 : 0} missing=${missing.join(",") || "-"} soldier-present=${soldier.length === 0 ? 0 : 1} soldier=${soldier.join(",") || "-"}`);

// ---- the offline old-arbiter priority/latch parity --------------------------
if (!CHILD) {
type Grade = { goal: string; priority: number; trapped: boolean; escapeMs: number; respawn: boolean };
const FIELDS = ["goal", "priority", "trapped", "escapeMs", "respawn"] as const;
let parityCases = 0;
let parityFail = 0;

function runParityCase(name: string, steps: Array<{ now: number; sense: MindSense }>): void {
  const ours: Mind = createMind();
  const old: Mind = createMind();
  let ok = true;
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i]!;
    const a = npcJudge(ours, step.sense, step.now, NPC_TUNING_DEFAULTS) as unknown as Grade;
    const b = judge(old, step.sense, step.now) as unknown as Grade;
    for (const field of FIELDS) {
      if (a[field] !== b[field]) {
        ok = false;
        print(`GOALPARITY case=${name} step=${i} field=${field} ours=${String(a[field])} old=${String(b[field])}`);
      }
    }
  }
  parityCases += 1;
  if (!ok) parityFail += 1;
  print(`GOALPARITY case=${name} ok=${ok ? 1 : 0} steps=${steps.length}`);
}

const senseOf = (over: Partial<MindSense> & { place?: string } = {}): MindSense => ({
  alive: true,
  place: "outside",
  msNoProgress: 0,
  routeOut: { open: true, unlocked: true },
  hpFrac: 1,
  ...over,
});

const damageAtNow = (now: number, ageMs: number, seq = 1): Pick<MindSense, "damage" | "damageAt" | "damageSeq"> => ({
  damage: { attacker: 9, ageMs, seq },
  damageAt: now - ageMs,
  damageSeq: seq,
});

runParityCase("wander", [
  { now: 0, sense: senseOf() },
  { now: 5_000, sense: senseOf() },
]);

runParityCase("escape-latch-until-outside", [
  { now: 0, sense: senseOf({ place: "hall", routeOut: { open: false, unlocked: false } }) },
  { now: 30_000, sense: senseOf({ place: "hall", routeOut: { open: false, unlocked: false } }) },
  { now: 61_000, sense: senseOf({ place: "hall", routeOut: { open: false, unlocked: false } }) },
  { now: 62_000, sense: senseOf({ place: "hall", routeOut: { open: true, unlocked: true } }) },
  { now: 63_000, sense: senseOf({ place: "outside", routeOut: { open: true, unlocked: true } }) },
]);

runParityCase("escape-wedged", [
  { now: 0, sense: senseOf({ place: "hall", routeOut: { open: true, unlocked: true }, msNoProgress: 0 }) },
  { now: 61_000, sense: senseOf({ place: "hall", routeOut: { open: true, unlocked: true }, msNoProgress: 61_000 }) },
  { now: 130_000, sense: senseOf({ place: "hall", routeOut: { open: true, unlocked: true }, msNoProgress: 130_000 }) },
]);

runParityCase("escape-latch-survives-evade", [
  { now: 0, sense: senseOf({ place: "hall", routeOut: { open: false, unlocked: false } }) },
  { now: 61_000, sense: senseOf({ place: "hall", routeOut: { open: false, unlocked: false } }) },
  { now: 62_000, sense: senseOf({ place: "hall", routeOut: { open: false, unlocked: false }, ...damageAtNow(62_000, 0, 1), armed: false, threatDist: 5, threatSeen: true }) },
  { now: 70_000, sense: senseOf({ place: "hall", routeOut: { open: false, unlocked: false }, ...damageAtNow(62_000, 8_000, 1), armed: false, threatDist: 40, threatSeen: false }) },
  { now: 75_000, sense: senseOf({ place: "hall", routeOut: { open: false, unlocked: false }, ...damageAtNow(62_000, 13_000, 1), armed: false, threatDist: 40, threatSeen: false }) },
]);

runParityCase("evade-hurt-safe-cooldown", [
  { now: 0, sense: senseOf({ ...damageAtNow(0, 0, 1), armed: false, threatDist: 40, threatSeen: false }) },
  { now: 1_000, sense: senseOf({ ...damageAtNow(0, 1_000, 1), armed: false, threatDist: 40, threatSeen: false }) },
  { now: 2_500, sense: senseOf({ ...damageAtNow(0, 2_500, 1), armed: false, threatDist: 40, threatSeen: false }) },
  { now: 6_000, sense: senseOf({ ...damageAtNow(0, 6_000, 1), armed: false, threatDist: 40, threatSeen: false }) },
  { now: 9_500, sense: senseOf({ ...damageAtNow(0, 9_500, 1), armed: false, threatDist: 40, threatSeen: false }) },
  { now: 9_600, sense: senseOf({ ...damageAtNow(0, 9_600, 1), armed: false, threatDist: 40, threatSeen: false }) },
  { now: 15_000, sense: senseOf({ armed: false, threatDist: 40, threatSeen: false }) },
]);

runParityCase("evade-cover-bonus", [
  { now: 0, sense: senseOf({ ...damageAtNow(0, 0, 1), armed: false, threatDist: 5, threatSeen: true, cover: { block: true, score: 0 } }) },
  { now: 1_000, sense: senseOf({ ...damageAtNow(0, 1_000, 1), armed: false, threatDist: 5, threatSeen: true, cover: { block: false, score: 0 } }) },
]);

runParityCase("fightback-armed-live-threat", [
  { now: 0, sense: senseOf({ armed: true, hpFrac: 0.8, threatDist: 10, threatSeen: true, fight: { threat: true, engageable: true, neutralized: false, lost: false, forgotten: false } }) },
  { now: 1_000, sense: senseOf({ armed: true, hpFrac: 0.8, threatDist: 10, threatSeen: true, fight: { threat: true, engageable: true, neutralized: false, lost: false, forgotten: false } }) },
  { now: 2_000, sense: senseOf({ armed: true, hpFrac: 0.8, threatDist: 10, threatSeen: true, fight: { threat: true, engageable: true, neutralized: true, lost: false, forgotten: false } }) },
]);

runParityCase("fightback-loses-to-low-hp-flee", [
  { now: 0, sense: senseOf({ armed: true, hpFrac: 0.4, threatDist: 10, threatSeen: true, ...damageAtNow(0, 0, 1), fight: { threat: true, engageable: true, neutralized: false, lost: false, forgotten: false } }) },
  { now: 500, sense: senseOf({ armed: true, hpFrac: 0.4, threatDist: 10, threatSeen: true, ...damageAtNow(0, 500, 1), fight: { threat: true, engageable: true, neutralized: false, lost: false, forgotten: false } }) },
]);

runParityCase("fightback-margin-under-fire", [
  { now: 0, sense: senseOf({ armed: true, hpFrac: 0.9, threatDist: 10, threatSeen: true, ...damageAtNow(0, 0, 1), fight: { threat: true, engageable: true, neutralized: false, lost: false, forgotten: false } }) },
  { now: 500, sense: senseOf({ armed: true, hpFrac: 0.9, threatDist: 10, threatSeen: true, ...damageAtNow(0, 500, 1), fight: { threat: true, engageable: true, neutralized: false, lost: false, forgotten: false } }) },
  { now: 1_000, sense: senseOf({ armed: true, hpFrac: 0.9, threatDist: 10, threatSeen: true, ...damageAtNow(0, 1_000, 1), fight: { threat: true, engageable: true, neutralized: false, lost: false, forgotten: false } }) },
]);

runParityCase("dead-resets", [
  { now: 0, sense: senseOf({ place: "hall", routeOut: { open: false, unlocked: false } }) },
  { now: 61_000, sense: senseOf({ place: "hall", routeOut: { open: false, unlocked: false } }) },
  { now: 62_000, sense: senseOf({ alive: false }) },
]);

print(`GOALTUNING wander=${NPC_TUNING_DEFAULTS.wanderPriority} escape=${NPC_TUNING_DEFAULTS.escapePriority} evadeHurt=${NPC_TUNING_DEFAULTS.evadeHurtPriority} evadeUnderFire=${NPC_TUNING_DEFAULTS.evadeUnderFirePriority} fight=${NPC_TUNING_DEFAULTS.fightPriority} coverBonus=${NPC_TUNING_DEFAULTS.coverBonus}`);
print(`GOALPARITY cases=${parityCases} fail=${parityFail}`);
if (parityFail > 0 || missing.length > 0 || soldier.length > 0 || resolved.sources.some((source) => source.includes("soldier-default"))) {
  print("505 ABORT: offline goal-set/priority evidence failed; not starting the host");
  process.exit(1);
}
if (GOALS_ONLY) {
  print("505 goals-only done");
  process.exit(0);
}
}

// ---- per-seat stats + the 8 host NPC seats --------------------------------
const teamMembers = new Map<number, { name: string; team: string }>();
for (const file of TEAM_FILES) {
  const team = JSON.parse(readFileSync(file, "utf8")) as { id: string; members?: Array<{ seat: number; name?: string }> };
  for (const member of team.members ?? []) {
    teamMembers.set(member.seat, { name: member.name ?? `seat-${member.seat}`, team: team.id });
  }
}

type SeatStats = {
  seat: number;
  name: string;
  team: string;
  targets: Set<string>;
  npcGoals: Record<string, number>;
  wander: number;
  local: number;
  noTarget: number;
  noPlan: number;
  doors: number;
  escapes: number;
  soldierGoals: number;
  planStarts: number;
  planDone: number;
  underFire: number;
  attacks: number;
};
const stats: SeatStats[] = [];
for (let seat = 1; seat <= SEATS; seat += 1) {
  const member = teamMembers.get(seat) ?? { name: `npc-${seat}`, team: seat <= SEATS / 2 ? "a" : "b" };
  stats.push({
    seat,
    name: member.name,
    team: member.team,
    targets: new Set(),
    npcGoals: {},
    wander: 0,
    local: 0,
    noTarget: 0,
    noPlan: 0,
    doors: 0,
    escapes: 0,
    soldierGoals: 0,
    planStarts: 0,
    planDone: 0,
    underFire: 0,
    attacks: 0,
  });
}

function capture(seat: number, line: string): void {
  const st = stats.find((row) => row.seat === seat);
  if (!st) return;
  const target = /WANDER seat=(\d+) target=(-?[\d.]+),(-?[\d.]+) place=(\S+) sample=(\w+)/.exec(line);
  if (target) {
    st.targets.add(`${target[2]},${target[3]}`);
    st.wander += 1;
    if (target[5] === "local") st.local += 1;
  }
  const goal = /NPCGOAL seat=(\d+) id=(\w+) priority=([\d.]+)/.exec(line);
  if (goal) {
    st.npcGoals[goal[2]!] = (st.npcGoals[goal[2]!] ?? 0) + 1;
    if (SOLDIER_GOALS.includes(goal[2]!)) st.soldierGoals += 1;
  }
  if (line.includes("no plan:")) st.noPlan += 1;
  if (line.includes("DOOROPEN") || line.includes("goToDoor") || line.includes("crossPortal")) st.doors += 1;
  if (line.includes("wander: escape")) st.escapes += 1;
  if (line.includes("wander: no target")) st.noTarget += 1;
  if (line.includes("PLANSTART")) st.planStarts += 1;
  if (line.includes("plan done")) st.planDone += 1;
  if (line.includes("UNDERFIRE")) st.underFire += 1;
  if (line.includes("attack:")) st.attacks += 1;
}

if (CHILD) {
  const seat = Number(arg("seat") ?? 0);
  const url = arg("url") ?? "";
  const team = arg("team");
  const name = arg("name") ?? `npc-${seat}`;
  const token = process.env.CE_TOKEN ?? "";
  if (!Number.isInteger(seat) || seat < 1 || url.length === 0 || token.length === 0) {
    print("CHILD error bad args (need --seat, --url and CE_TOKEN)");
    process.exit(2);
  }
  const st = stats[seat - 1]!;
  const startedAt = Date.now();
  try {
    const session = await connectBot({
      url,
      token,
      name,
      role: "bot",
      seat,
      ...(team ? { team } : {}),
      openSocket: openNodeSocket,
    });
    const self0 = session.world.self();
    print(`CONNECT seat=${seat} name=${name} team=${team ?? "-"} self=${self0?.id ?? "-"} place=${self0 ? session.world.placeOf(self0)?.id ?? "-" : "-"}`);
    const t0 = Date.now();
    const sampling = setInterval(() => {
      const self = session.world.self();
      if (!self) return;
      const place = session.world.placeOf(self)?.id ?? "-";
      const hp = session.world.health?.()?.hp ?? "?";
      print(`OBS t=${((Date.now() - t0) / 1000).toFixed(0)}s seat=${seat} at=${self.x.toFixed(2)},${self.z.toFixed(2)} place=${place} hp=${hp} team=${team ?? "-"} goal=${Object.entries(st.npcGoals).map(([id, n]) => `${id}:${n}`).join(",") || "-"}`);
    }, 5_000);
    const policy = resolved.brain.policy as BrainPolicy;
    let code = 3;
    try {
      code = await runMission(session, { kind: "wander" }, {
        timeoutMs: SECONDS * 1_000,
        policy,
        doctrine: resolved.brain.doctrine,
        seed: SEED,
        log: (line) => {
          const full = `[npc:${seat}] ${line}`;
          print(full);
          capture(seat, line);
        },
        error: (line) => print(`[npc:${seat}] ERROR ${line}`),
      });
    } catch (err) {
      print(`[npc:${seat}] ERROR ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    }
    clearInterval(sampling);
    const self2 = session.world.self();
    const health = session.world.health?.();
    const alive = self2 !== undefined && health?.dead !== true;
    const place = self2 ? session.world.placeOf(self2)?.id ?? "-" : "-";
    print(`FINAL seat=${seat} alive=${alive ? 1 : 0} place=${place} hp=${health?.hp ?? "?"} code=${code} elapsed=${((Date.now() - startedAt) / 1_000).toFixed(1)}`);
    await session.close();
    process.exit(0);
  } catch (err) {
    print(`FINAL seat=${seat} alive=0 place=- hp=? code=2 elapsed=${((Date.now() - startedAt) / 1_000).toFixed(1)} error=${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

// ---- the live 60 s base cell (8 out-of-process bot sessions) --------------
// The 8 bot-client brains must run in their own processes: 8 in the host's
// event loop starved the 20 Hz tick (the first 505 attempt ran 80 ticks in
// 60 s, so the pawns barely moved). The parent owns the host and spawns one
// child per seat; production does the same through the 495 launcher.
let arena: Awaited<ReturnType<typeof startLiveArena>> | undefined;
const childProcs: Array<ReturnType<typeof spawn>> = [];
const finalStates = new Map<number, { alive: boolean; place: string; hp: string; code: string }>();
const startedAt = Date.now();

function spawnChild(st: SeatStats): Promise<number> {
  const args = [
    "--import", "./scripts/probe-register.mjs",
    fileURLToPath(import.meta.url),
    "--child",
    "--seat", String(st.seat),
    "--url", arena!.url,
    "--team", st.team,
    "--name", st.name,
    "--seconds", String(SECONDS),
    "--seed", String(SEED),
  ];
  const child = spawn(process.execPath, args, {
    cwd: process.cwd(),
    env: { ...process.env, BOT_CLIENT_TREE: "proto", CE_TOKEN: arena!.token },
    stdio: ["ignore", "pipe", "pipe"],
  });
  childProcs.push(child);
  const onLine = (line: string): void => {
    print(line);
    capture(st.seat, line);
    const final = /^FINAL seat=(\d+) alive=(\d) place=(\S*) hp=(\S*) code=(\S+)/.exec(line);
    if (final) {
      finalStates.set(Number(final[1]), { alive: final[2] === "1", place: final[3]!, hp: final[4]!, code: final[5]! });
    }
  };
  let buffer = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      onLine(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf("\n");
    }
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8").trim();
    if (text.length > 0) print(`[npc:${st.seat}] stderr ${text}`);
  });
  return new Promise((resolve) => {
    child.on("error", (err) => {
      print(`CHILD error seat=${st.seat} ${err.message}`);
      resolve(1);
    });
    child.on("close", (code) => {
      if (buffer.trim().length > 0) onLine(buffer.trim());
      print(`CHILD exit seat=${st.seat} code=${code ?? "-"}`);
      resolve(code ?? 1);
    });
  });
}

try {
  arena = await startLiveArena({ npcInstances: false });
  print(`HOST url=${arena.url} npcInstances=0`);
  const t0 = Date.now();
  print(`RUN t0=${new Date(t0).toISOString()} seconds=${SECONDS} seats=${SEATS} seed=${SEED} mode=8-children`);

  const codes = await Promise.all(stats.map((st) => spawnChild(st)));
  const elapsed = ((Date.now() - t0) / 1_000).toFixed(1);

  for (const st of stats) {
    print(`SEAT seat=${st.seat} code=${codes[st.seat - 1]} targets=${st.targets.size} wander=${st.wander} local=${st.local} noTarget=${st.noTarget} noPlan=${st.noPlan} doors=${st.doors} escapes=${st.escapes} soldierGoals=${st.soldierGoals} plans=${st.planDone} underFire=${st.underFire} attacks=${st.attacks}`);
  }
  const finalRows = stats.map((st) => finalStates.get(st.seat));
  const alive = finalRows.filter((row) => row?.alive === true).length;
  const outside = finalRows.filter((row) => row?.place === "outside").length;
  const connected = finalRows.filter((row) => row !== undefined).length;
  const minTargets = Math.min(...stats.map((st) => st.targets.size));
  const totalNoPlan = stats.reduce((sum, st) => sum + st.noPlan, 0);
  const totalEscapes = stats.reduce((sum, st) => sum + st.escapes, 0);
  const totalDoors = stats.reduce((sum, st) => sum + st.doors, 0);
  const totalSoldier = stats.reduce((sum, st) => sum + st.soldierGoals, 0);
  print(`SUMMARY elapsed=${elapsed}s connected=${connected}/${SEATS} alive=${alive}/${SEATS} outside=${outside}/${SEATS} minTargets=${minTargets} noPlan=${totalNoPlan} escapes=${totalEscapes} doors=${totalDoors} soldierGoals=${totalSoldier}`);
  const failures: string[] = [];
  if (connected !== SEATS) failures.push("connected");
  if (alive !== SEATS) failures.push("alive");
  if (outside !== SEATS) failures.push("outside");
  if (minTargets < 4) failures.push("targets");
  if (totalNoPlan !== 0) failures.push("noPlan");
  if (totalEscapes !== 0) failures.push("escapes");
  if (totalDoors !== 0) failures.push("doors");
  if (totalSoldier !== 0) failures.push("soldierGoals");
  print(`SUMMARY checks=${failures.length === 0 ? "ok" : "fail"} failed=${failures.join(",") || "-"}`);
  if (failures.length > 0) process.exitCode = 1;
  print(`505 DONE`);
} catch (err) {
  print(`505 ERROR ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  for (const child of childProcs) {
    if (child.exitCode === null && child.killed === false) {
      try {
        child.kill();
      } catch {
        // already gone
      }
    }
  }
  try {
    await arena?.close();
  } catch {
    // already closed
  }
  print(`505 closed elapsed=${((Date.now() - startedAt) / 1_000).toFixed(1)}s`);
}
