/**
 * Task 239 P2 — the selection driver and the two-seat A/B.
 *
 *   two-brain.ts --select <role> [--risk high]      resolve role -> brain, no host
 *   two-brain.ts --seats <id1,id2> --attach <url>   two sessions, one brain each
 *   two-brain.ts --seat <id> --attach <url>         one session (the single-seat case)
 *
 * It keeps the canonical `../src/…` imports, so `--tree proto` runs the fork
 * (selection, loader, command host) and `--tree src` would run production. Each
 * session is constructed with its OWN brain file's doctrine + policy — nothing is
 * read from a module global — so two seats can run different brains at once.
 *
 * Run: npm run probe -- --tree proto two-brain.ts --seats soldier-default,commander-flank \
 *        --attach ws://127.0.0.1:4173 --minutes 5 --label 239-ab
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { connectBot, type BotSession } from "../src/connection.ts";
import { openNodeSocket } from "../src/node-socket.ts";
import { createCommandHost } from "../src/commands.ts";
import { loadBrain, loadRoles, resolveBrainChoice } from "../src/brain-json.ts";

const argv = process.argv.slice(2);
const arg = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const URL_ = arg("url") ?? "ws://127.0.0.1:4173";
const MINUTES = Number(arg("minutes") ?? 5);
const LABEL = arg("label") ?? "239-ab";
const NAME = arg("name") ?? "p2";
const LOG_DIR = "plan/dsh-tasks/logs";
mkdirSync(LOG_DIR, { recursive: true });

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ---- selection (no host) ---------------------------------------------------
if (argv.includes("--select")) {
  const role = arg("select") ?? "";
  let choice: ReturnType<typeof resolveBrainChoice>;
  try {
    choice = resolveBrainChoice({ role, ...(arg("risk") ? { risk: arg("risk") } : {}) }, (line) => console.log(line));
  } catch (err) {
    console.error(`SELECT error=${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  if (!choice) {
    console.log(`SELECT unknown=${role} no-brain`);
    process.exit(2);
  }
  console.log(`SELECT file=${choice.path} role=${choice.role ?? "-"} risk=${choice.risk ?? "-"}`);
  process.exit(0);
}

// ---- the seats -------------------------------------------------------------
const seatsArg = arg("seats");
const seatArg = arg("seat");
const seats: string[] = seatArg ? [seatArg] : seatsArg ? seatsArg.split(",").map((s) => s.trim()) : [];
if (seats.length === 0) {
  console.error("usage: two-brain.ts --select <role> [--risk high] | --seats <id1,id2> | --seat <id> [--attach <url>] [--minutes 5] [--label <name>]");
  process.exit(2);
}
const map = loadRoles();
const token = (process.env.CE_TOKEN ?? "").trim()
  || readFileSync(join(homedir(), ".config/ce-arena/qa-token.pem"), "utf8").trim();

type SeatResult = {
  seat: number;
  brain: string;
  path: string;
  kills: number;
  shots: number;
  hp: number | null;
  minutes: number;
  elapsed: string;
  assaultPriority: string;
  retreatHp: number;
  fireS: number;
  arm: string;
  errors: string[];
};

/** One seat: its own log file, its own brain object, its own command host. */
type Seat = {
  index: number;
  brainId: string;
  entry: ReturnType<typeof loadRoles>["brains"][string];
  file: ReturnType<typeof loadBrain>;
  result: SeatResult;
  lines: string[];
  log: (line: string) => void;
  session?: BotSession;
  host?: ReturnType<typeof createCommandHost>;
  world?: BotSession["world"];
};

/**
 * Prepare one seat: its own log file and its own brain object (no module state).
 * @post The loader's `BRAIN brain=…` line is in the seat's own log, and the
 *       session connects before any seat arms or hunts (the hunt snapshots
 *       `playerIds()` at dispatch, so a seat joining later would look like an NPC).
 */
async function openSeat(index: number, brainId: string): Promise<Seat> {
  const entry = map.brains[brainId];
  if (!entry) throw new Error(`unknown brain id "${brainId}" (roles.json: ${Object.keys(map.brains).join(",")})`);
  const logPath = `${LOG_DIR}/${LABEL}-seat${index}-${brainId}.log`;
  writeFileSync(logPath, "");
  const lines: string[] = [];
  const log = (line: string): void => {
    lines.push(line);
    appendFileSync(logPath, `${line}\n`);
    console.log(`S${index}| ${line}`);
  };
  const file = loadBrain(entry.path, log);
  const assault = /"if":\[\{"var":"missionAssault"\},(\d+),/.exec(JSON.stringify(file.policy ?? {}));
  const result: SeatResult = {
    seat: index,
    brain: file.id,
    path: entry.path,
    kills: 0,
    shots: 0,
    hp: null,
    minutes: MINUTES,
    elapsed: "-",
    assaultPriority: assault ? assault[1]! : "-",
    retreatHp: file.doctrine.attack.retreatHp,
    fireS: Number((file.policy?.params as Record<string, number> | undefined)?.fireS ?? "-"),
    arm: "none",
    errors: [],
  };
  log(`SEAT ${index} brain=${file.id} role=${file.role ?? "-"} risk=${file.risk ?? "-"} path=${entry.path} retreatHp=${result.retreatHp} fireS=${result.fireS} assaultPriority=${result.assaultPriority}`);
  const url = arg("attach") ?? URL_;
  const session = await connectBot({
    url,
    token,
    name: `${NAME}-${index}`,
    role: "qa",
    openSocket: openNodeSocket,
    onLog: (line) => log(`[conn] ${line}`),
  });
  const world = session.world;
  const joinAt = Date.now();
  while ((!world.self() || !world.sceneGraph()) && Date.now() - joinAt < 15_000) await sleep(50);
  const me = world.self();
  if (!me || !world.sceneGraph()) {
    result.errors.push("no-self-or-graph");
    log(`SEAT ${index} abort why=no-self-or-graph`);
    return { index, brainId, entry, file, result, lines, log, session, world };
  }
  log(`SEAT ${index} join self=${me.id} place=${world.placeOf(me)?.id ?? "?"} weapon=${world.weapon() ?? "none"} players=[${[...world.playerIds()].join(",")}]`);
  const host = createCommandHost({ session, log, doctrine: file.doctrine, ...(file.policy ? { policy: file.policy } : {}) });
  return { index, brainId, entry, file, result, lines, log, session, host, world };
}

/** Arm one seat (getkey then arm), staggered so two seats do not race one prop. */
async function armSeat(seat: Seat): Promise<void> {
  if (!seat.host || seat.result.errors.length > 0) return;
  const { index } = seat;
  const key = await seat.host.dispatch({ id: `p2-s${index}-key`, name: "getkey", args: {} });
  seat.log(`SEAT ${index} getkey ok=${key.ok ? 1 : 0} why=${key.ok ? "-" : key.why}`);
  const arm = await seat.host.dispatch({ id: `p2-s${index}-arm`, name: "arm", args: {} });
  seat.result.arm = seat.world?.weapon() ?? "none";
  seat.log(`SEAT ${index} arm ok=${arm.ok ? 1 : 0} why=${arm.ok ? "-" : arm.why} weapon=${seat.result.arm}`);
  if (!arm.ok) seat.result.errors.push("not-armed");
}

/** Hunt one seat and fold its own HUNT lines into the result. */
async function huntSeat(seat: Seat): Promise<void> {
  if (!seat.host || seat.result.errors.length > 0) return;
  const { index } = seat;
  const hunt = await seat.host.dispatch({ id: `p2-s${index}-hunt`, name: "hunt", args: { minutes: MINUTES } });
  const data = (hunt.ok ? hunt.data : undefined) as { kills?: number; shots?: number; hp?: number | null; minutes?: number } | undefined;
  const result = seat.result;
  result.kills = data?.kills ?? 0;
  result.shots = data?.shots ?? 0;
  result.hp = data?.hp ?? null;
  result.minutes = data?.minutes ?? MINUTES;
  const end = seat.lines.find((l) => l.startsWith("HUNT end "));
  result.elapsed = end ? (/elapsed=(\S+)/.exec(end)?.[1] ?? "-") : "-";
  seat.log(`SEAT ${index} hunt ok=${hunt.ok ? 1 : 0} kills=${result.kills} shots=${result.shots} hp=${result.hp} pourquoi=${hunt.ok ? "-" : hunt.why}`);
}

// Order matters: every seat joins before any seat arms, and every seat is armed
// before any hunt — the hunt snapshots `playerIds()` at dispatch, and a seat that
// joined mid-hunt would be treated as an NPC and refused (`not-a-hostile`).
const opened: Seat[] = [];
for (let i = 0; i < seats.length; i += 1) opened.push(await openSeat(i + 1, seats[i]!));
// Safety: two bots are only allowed while the operator is a spectator. If the
// roster has a pawn that is not one of our seats, abort before arming.
await sleep(800);
const own = opened.map((seat) => seat.world?.self()?.id).filter((id): id is number => id !== undefined);
const seen = [...(opened[opened.length - 1]?.world?.playerIds() ?? [])];
const extra = seen.filter((id) => !own.includes(id));
// One bot beside a playing operator is allowed; two are not.
if (extra.length > 0 && opened.length > 1) {
  opened[opened.length - 1]?.log(`ABORT operator-present players=[${seen.join(",")}] own=[${own.join(",")}] extra=[${extra.join(",")}]`);
  for (const seat of opened) seat.session?.close();
  await sleep(500);
  console.log("SEATS aborted=operator-present");
  process.exit(3);
}
for (let i = 0; i < opened.length; i += 1) {
  if (i > 0) await sleep(6_000);
  await armSeat(opened[i]!);
}
await Promise.all(opened.map((seat) => huntSeat(seat)));
for (const seat of opened) {
  seat.session?.close();
  await sleep(300);
}
const results = opened.map((seat) => seat.result);
console.log("SEATS " + JSON.stringify(results));
const failed = results.filter((r) => r.errors.length > 0);
process.exit(failed.length === 0 ? 0 : 1);
