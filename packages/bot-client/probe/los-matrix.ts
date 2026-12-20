// Task 377: the live LOS truth matrix.
//
// One probe samples the running 8-bot match and compares every bot's two LOS
// paths to the server's authoritative path:
//   - the server truth: the shared DAG hitscan at EYE_HEIGHT (1.6) from the
//     shooter's eye, with the static DAG + the dynamic shut-door boxes — the
//     same path src/server/fire.ts uses (origin = pawn + EYE_HEIGHT, dag +
//     dynamic);
//   - the box helper: the shared flat `hasLineOfSight` at EYE_HEIGHT;
//   - the low-eye helper: the 376 exposed path (self eye 0.8 * pawnHeight,
//     hostile eye 0.75 * pawnHeight, DAG, no dynamic);
//   - the bot facts: observeCombat's `inCover` and the live `exposedTo`.
// It logs the false negatives/positives of the bot facts against the truth.
//
// Imported by probe/command-suite.ts (`--los-matrix`) and runnable as a thin
// 8-bot wrapper: `npm run probe -- --tree proto los-matrix.ts --attach ws://…`.
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { observeCombat, DEFAULT_DOCTRINE, type HpClock } from "../src/brain-json.ts";
import type { BotSession } from "../src/connection.ts";
import { exposedTo, shutDoorBoxes } from "../src/brain/steps.ts";
import { reactToContact, type TacticsPawn } from "../src/tactics.ts";
import { EYE_HEIGHT } from "../../../src/shared/look.ts";
import { hasLineOfSight, hasLineOfSightDag } from "../../../src/shared/hitscan.ts";

export interface LosSeat {
  index: number;
  session: BotSession;
  team: string;
}

const eyeAt = (pawn: { x: number; y: number; z: number }, height = EYE_HEIGHT) => ({
  x: pawn.x,
  y: pawn.y + height,
  z: pawn.z,
});

/**
 * Sample every seat/pair once. The bot facts are the live code's own
 * `observeCombat.inCover` and `exposedTo`; the server truth is the shared
 * DAG+dynamic hitscan at EYE_HEIGHT.
 */
export function sampleLosMatrix(
  seats: readonly LosSeat[],
  opts: { now: number; log: (line: string) => void; everyMs?: number },
): void {
  const seated = seats
    .map((seat) => ({ seat, self: seat.session.world.self() }))
    .filter((row): row is { seat: LosSeat; self: NonNullable<ReturnType<BotSession["world"]["self"]>> } => row.self !== undefined);
  const teamOfSelf = new Map<number, string>();
  for (const row of seated) teamOfSelf.set(row.self.id, row.seat.team);
  for (const row of seated) {
    const { seat, self } = row;
    try {
      const session = seat.session;
      const world = session.world;
      const dag = world.spatialDag();
      const dynamic = shutDoorBoxes(session);
      const boxes = [...world.aabbs, ...dynamic];
      const others = world.others();
      const selfTeam = seat.team;
      const teammateIds = new Set(seated.filter((r) => r.seat.team === selfTeam).map((r) => r.self.id));
      const enemyRows = others.filter((pawn) => !teammateIds.has(pawn.id));
      const enemies = new Set(enemyRows.map((pawn) => pawn.id));
      const clock: HpClock = { hp: 0, at: opts.now - 10_000 };
      const observeStart = performance.now();
      const observation = observeCombat(session, clock, opts.now, { enemies });
      const msObserve = performance.now() - observeStart;
      const inCover = observation.vars.inCover;
      const exposedStart = performance.now();
      const exposed = exposedTo(session, self, enemies);
      const msExposed = performance.now() - exposedStart;
      // 378: the T1 per-observation cost (reactToContact + overwatchFor +
      // pickFlank/flankScore/coverScore). The live pointOk (standFree) is
      // approximated by true so the measure is the LOS/flank work; the
      // baseline vs the 378 cache uses the same inputs.
      const t1Start = performance.now();
      const squadT1: TacticsPawn[] = seated
        .filter((r) => r.seat.team === selfTeam)
        .map((r) => ({ id: r.self.id, x: r.self.x, y: r.self.y, z: r.self.z, yaw: r.self.yaw ?? 0, ammo: 1 }));
      const threatT1 = enemyRows
        .map((pawn) => ({
          id: pawn.id,
          x: pawn.x,
          y: pawn.y,
          z: pawn.z,
          yaw: (pawn as { yaw?: number }).yaw ?? 0,
          ammo: 1,
          d: Math.hypot(pawn.x - self.x, pawn.z - self.z),
        }))
        .sort((a, b) => a.d - b.d || a.id - b.id)[0];
      const t1Tactics = squadT1.length >= 2 && threatT1 !== undefined
        ? reactToContact(squadT1, threatT1, boxes, DEFAULT_DOCTRINE.tactics, {
          underFire: false,
          pointOk: () => true,
          los: (from, to) => hasLineOfSightDag(dag, from, to, dynamic),
        })
        : undefined;
      const msTactics = performance.now() - t1Start;
      void t1Tactics;
      let serverExposed = false;
      let inCover376 = true;
      let exposed376 = false;
      for (const other of others) {
        const d = Math.hypot(other.x - self.x, other.z - self.z);
        const enemy = !teammateIds.has(other.id);
        const srv = hasLineOfSightDag(dag, eyeAt(self), eyeAt(other), dynamic);
        const box = hasLineOfSight(eyeAt(self), eyeAt(other), boxes);
        const low = hasLineOfSightDag(
          dag,
          eyeAt(self, world.pawnHeight * 0.8),
          eyeAt(other, world.pawnHeight * 0.75),
        );
        const lowDyn = hasLineOfSightDag(
          dag,
          eyeAt(self, world.pawnHeight * 0.8),
          eyeAt(other, world.pawnHeight * 0.75),
          dynamic,
        );
        const lowBox = hasLineOfSight(
          eyeAt(self, world.pawnHeight * 0.8),
          eyeAt(other, world.pawnHeight * 0.75),
          boxes,
        );
        const inv = hasLineOfSight(eyeAt(other), eyeAt(self), boxes);
        const inv20 = inv && d <= 20;
        if (enemy && srv) serverExposed = true;
        if (enemy && inv20) inCover376 = false;
        if (enemy && low) exposed376 = true;
        opts.log(
          `LOSPAIR self=${self.id} other=${other.id} team=${seat.team}/${teamOfSelf.get(other.id) ?? "-"} enemy=${enemy ? 1 : 0} d=${d.toFixed(1)} srv=${srv ? 1 : 0} box=${box ? 1 : 0} dag=${srv ? 1 : 0} low=${low ? 1 : 0} lowDyn=${lowDyn ? 1 : 0} lowBox=${lowBox ? 1 : 0} inv=${inv ? 1 : 0} inv20=${inv20 ? 1 : 0}`,
        );
      }
      const fnInCover = inCover && serverExposed;
      const fpInCover = !inCover && !serverExposed;
      const fnExposed = !exposed && serverExposed;
      const fpExposed = exposed && !serverExposed;
      const fnInCover376 = inCover376 && serverExposed;
      const fpInCover376 = !inCover376 && !serverExposed;
      const fnExposed376 = !exposed376 && serverExposed;
      const fpExposed376 = exposed376 && !serverExposed;
      opts.log(
        `LOSSAMPLE self=${self.id} team=${seat.team} enemies=${enemies.size} inCover=${inCover ? 1 : 0} exposed=${exposed ? 1 : 0} srvExposed=${serverExposed ? 1 : 0} fnInCover=${fnInCover ? 1 : 0} fpInCover=${fpInCover ? 1 : 0} fnExposed=${fnExposed ? 1 : 0} fpExposed=${fpExposed ? 1 : 0} inCover376=${inCover376 ? 1 : 0} exposed376=${exposed376 ? 1 : 0} fnInCover376=${fnInCover376 ? 1 : 0} fpInCover376=${fpInCover376 ? 1 : 0} fnExposed376=${fnExposed376 ? 1 : 0} fpExposed376=${fpExposed376 ? 1 : 0} msObserve=${msObserve.toFixed(2)} msExposed=${msExposed.toFixed(2)} msTactics=${msTactics.toFixed(2)} eye=${EYE_HEIGHT} lowSelf=${(world.pawnHeight * 0.8).toFixed(2)} lowOther=${(world.pawnHeight * 0.75).toFixed(2)} boxes=${boxes.length} dyn=${dynamic.length} dag=${dag ? 1 : 0}`,
      );
    } catch (err) {
      opts.log(`LOSERROR seat=${seat.index} why=${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

const isMain = (() => {
  const arg = process.argv[1];
  if (arg === undefined) return false;
  try {
    return resolve(arg) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isMain) {
  const argv = process.argv.slice(2);
  const attach = (() => {
    const at = argv.indexOf("--attach");
    return at >= 0 ? argv[at + 1] ?? "" : "";
  })();
  const label = (() => {
    const at = argv.indexOf("--label");
    return at >= 0 ? argv[at + 1] ?? "377-los-truth-matrix" : "377-los-truth-matrix";
  })();
  if (attach.length === 0) {
    console.error("usage: los-matrix.ts --attach ws://127.0.0.1:4173 [--label <base>]");
    process.exit(2);
  }
  const child = spawn(
    process.execPath,
    [
      "--import",
      "./scripts/probe-register.mjs",
      "packages/bot-client/probe/command-suite.ts",
      "--teams",
      "packages/bot-client/teams/team-a.json,packages/bot-client/teams/team-b.json",
      "--match-seats",
      "8",
      "--match-until",
      "destroy",
      "--los-matrix",
      "--attach",
      attach,
      "--label",
      label,
    ],
    { cwd: process.cwd(), env: process.env, stdio: "inherit" },
  );
  child.on("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 1);
  });
}
