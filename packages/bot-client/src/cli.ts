/**
 * `ce-bot` — connect and idle, or run a mission.
 * Node stays here: argv, the token file, and `ws`. The brain does not import it.
 * A kick does not stick. After the seat drops, task 14's reconnect loop joins again.
 * The `--seat`/`--team` are the 494 host seat/team request: the hello sends the
 * requested seat and the loaded TeamFile.id (not the display name); the same
 * `--seat` still selects the team-file member. No `--seat`/`--team` keeps the
 * WS/player path unchanged.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { runMission } from "./brain.js";
import { DEFAULT_BRAIN_PATH, resolveBrainChoice, type BrainDoctrine, type BrainPolicy } from "./brain-json.js";
import { loadTeam, memberAt, resolveMemberBrain, type TeamFile, type TeamMember } from "./team-json.js";

import { BotAuthRejected, BotRejected, connectBot, type BotSession } from "./connection.js";
import { missionForRole, parseMission } from "./missions.js";
import { openNodeSocket } from "./node-socket.js";

const HELP = `ce-bot connect --url <ws://host> --token-file <path> [--name <name>] [--model <id>] [--scene-graph <file>] [--regions <file>] [--role bot|qa|player] [--team <file>] [--seat <n>]
ce-bot run --url <ws://host> --token-file <path> --goal <mission> [--name <name>] [--model <id>] [--scene-graph <file>] [--regions <file>] [--role bot|qa] [--count <n>] [--timeout-s <seconds>] [--brain <file>] [--brain-role <role>] [--risk low|medium|high]

connect  Open a seat, print a world-model summary every 5s, and stay idle.
run      Chase a mission until it is met, it cannot be planned, or the timeout.

Goals:
  retrieve:<pickup>@<place>   Pick up <pickup>. The place is the goal name.
  reach:<place>               Stand in <place>.
  patrol:<place>,<place>,…   Loop reach until the timeout.
  attack:<pawnId>            Fire at a named pawn until its health frame says dead.
  idle                        Succeed immediately.

Options:
  --url           WebSocket or HTTP URL of the host
  --token-file    File containing an access JWT (hello auth field)
  --name          Display name on hello (default: bot). Ignored when --count > 1.
  --model         Character id (default: arena.json modelChoices[0])
  --scene-graph   Scene graph JSON used before the host frame arrives
  --regions       Baked regions JSON used before the host frame arrives
  --role          Expected welcome role (the SEAT role). connect has no default. run defaults to bot.
  --goal          Mission text (run only)
  --count         Connections to open (run only, default 1). Names are bot-1..bot-N when count > 1.
  --timeout-s     Seconds before run gives up (default 300)
  --brain         An explicit brain JSON (wins over the role map)
  --brain-role    A brain role from brains/roles.json (e.g. soldier, commander)
  --risk          The role's risk bundle (default: the role's default)
  --team          A team JSON (packages/bot-client/teams/*.json): the seat's member
                  supplies the model and the brain; the team id is the host team
                  (the 494 hello team); an explicit --model/--brain wins
  --seat          The first seat the team file is read at (default 1; --count adds 1);
                  when given, it is also the host seat request (the 494 hello seat)
  --dry-run       Print the resolved team member for the seat and exit
  --help          Show this help

Exit codes: 0 goal met, 1 usage or connection error, 2 no plan, 3 timeout, 4 auth or seat rejected.
`;

type Role = "bot" | "qa" | "player";

type Args = {
  help: boolean;
  command?: string;
  url?: string;
  tokenFile?: string;
  name?: string;
  model?: string;
  sceneGraph?: string;
  regions?: string;
  role?: Role;
  goal?: string;
  count?: number;
  /** 506 probe seam: the wander-sample seed (the 505 probe passed it directly). */
  seed?: number;
  timeoutS?: number;
  brain?: string;
  brainRole?: string;
  risk?: string;
  team?: string;
  seat?: number;
  dryRun?: boolean;
};

type Io = {
  log: (line: string) => void;
  error: (line: string) => void;
  /** Install SIGINT/SIGTERM only for the process entry, not when a test imports this file. */
  signals?: boolean;
  /**
   * 506 probe seam: called once per connected session, before the mission runs,
   * so the 506 probe can sample the seat's position without changing the CLI's
   * mission selection. Production leaves it unset.
   */
  onSession?: (session: BotSession) => void;
};

function parseArgs(argv: readonly string[]): Args {
  const out: Args = { help: false };
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      out.help = true;
      continue;
    }
    const value = (): string => {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) throw new Error(`missing value for ${arg}`);
      i += 1;
      return next;
    };
    if (arg === "--url") out.url = value();
    else if (arg === "--token-file") out.tokenFile = value();
    else if (arg === "--name") out.name = value();
    else if (arg === "--model") out.model = value();
    else if (arg === "--scene-graph") out.sceneGraph = value();
    else if (arg === "--regions") out.regions = value();
    else if (arg === "--goal") out.goal = value();
    else if (arg === "--count") {
      const text = value();
      const count = Number(text);
      if (!Number.isInteger(count) || count < 1) throw new Error(`bad count ${text}`);
      out.count = count;
    } else if (arg === "--timeout-s") {
      const text = value();
      const timeoutS = Number(text);
      if (!Number.isFinite(timeoutS) || timeoutS <= 0) throw new Error(`bad timeout ${text}`);
      out.timeoutS = timeoutS;
    } else if (arg === "--seed") {
      const text = value();
      const seed = Number(text);
      if (!Number.isFinite(seed)) throw new Error(`bad seed ${text}`);
      out.seed = seed;
    } else if (arg === "--team") out.team = value();
    else if (arg === "--dry-run") out.dryRun = true;
    else if (arg === "--seat") {
      const text = value();
      const seat = Number(text);
      if (!Number.isInteger(seat) || seat < 1) throw new Error(`bad seat ${text}`);
      out.seat = seat;
    }
    else if (arg === "--brain") out.brain = value();
    else if (arg === "--brain-role") out.brainRole = value();
    else if (arg === "--risk") {
      const risk = value();
      if (risk !== "low" && risk !== "medium" && risk !== "high") throw new Error(`bad risk ${risk}`);
      out.risk = risk;
    }
    else if (arg === "--role") {
      const role = value();
      if (role !== "bot" && role !== "qa" && role !== "player") throw new Error(`bad role ${role}`);
      out.role = role;
    } else if (arg.startsWith("--")) throw new Error(`unknown option ${arg}`);
    else rest.push(arg);
  }
  out.command = rest[0];
  if (rest.length > 1) throw new Error(`unexpected ${rest.slice(1).join(" ")}`);
  return out;
}

function rejectCode(err: unknown): number {
  if (err instanceof BotAuthRejected) return 4;
  if (err instanceof BotRejected && err.code === "SERVER_FULL") return 4;
  return 1;
}

function rejectLine(err: unknown): string {
  if (err instanceof BotRejected && err.code === "SERVER_FULL") return "SERVER_FULL: no free seat";
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * Parse argv and run. Returns the process exit code. Does not call `process.exit`.
 */
export async function runCli(argv: readonly string[], io: Partial<Io> = {}): Promise<number> {
  const log = io.log ?? ((line: string) => console.log(line));
  const error = io.error ?? ((line: string) => console.error(line));
  const sessions: BotSession[] = [];
  const stop = (): void => {
    for (const session of sessions) session.close();
  };
  if (io.signals) {
    process.on("SIGINT", () => {
      stop();
      process.exit(0);
    });
    process.on("SIGTERM", () => {
      stop();
      process.exit(0);
    });
  }

  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    error(err instanceof Error ? err.message : String(err));
    log(HELP);
    return 1;
  }
  if (args.help) {
    log(HELP);
    return 0;
  }
  if (args.command === undefined) {
    log(HELP);
    return 1;
  }
  if (args.command !== "connect" && args.command !== "run") {
    error(`unknown command ${args.command}`);
    log(HELP);
    return 1;
  }
  let team: TeamFile | undefined;
  try {
    if (args.team !== undefined) team = loadTeam(args.team);
  } catch (err) {
    error(err instanceof Error ? err.message : String(err));
    return 1;
  }
  if (args.dryRun === true) {
    if (!team) {
      error("--dry-run needs --team");
      return 1;
    }
    const seat = args.seat ?? 1;
    const member = memberAt(team, seat);
    if (!member) {
      error(`team ${args.team}: no member at seat ${seat}`);
      return 1;
    }
    const explicitBrain = args.brain !== undefined || args.brainRole !== undefined;
    const brain = explicitBrain
      ? `explicit:${args.brain ?? `role:${String(args.brainRole)}`}`
      : member.brain.path !== undefined
        ? `path:${member.brain.path}`
        : `role:${String(member.brain.role)}${member.brain.risk === undefined ? "" : ` risk:${member.brain.risk}`}`;
    log(`TEAM seat=${seat} name=${member.name} model=${args.model ?? member.model} brain=${brain}`);
    return 0;
  }

  if (!args.url || !args.tokenFile) {
    error(`${args.command} needs --url and --token-file`);
    log(HELP);
    return 1;
  }
  if (args.command === "run" && !args.goal) {
    error("run needs --goal");
    log(HELP);
    return 1;
  }
  const parsedMission = args.command === "run" ? parseMission(args.goal ?? "") : undefined;
  // 506: the seat's brain role owns the mission. The 495/504 launcher passes
  // the generic team patrol goal to every NPC; the npc role's mission is the
  // 505 wander loop, not that order. A team/soldier role keeps the patrol.
  const missionRole = args.brainRole ?? (args.brain !== undefined && /(^|\/)npc-default\.json$/.test(args.brain) ? "npc" : undefined);
  const mission = missionForRole(missionRole, parsedMission);
  if (args.command === "run" && !mission) {
    error(`bad goal ${args.goal}`);
    log(HELP);
    return 1;
  }
  if (args.command === "run") {
    log(`MISSION selected=${mission!.kind} role=${missionRole ?? "-"} goal=${args.goal ?? "-"}`);
  }

  let token = "";
  let sceneGraph: unknown;
  let regions: unknown;
  try {
    token = readFileSync(args.tokenFile, "utf8").trim();
    if (args.sceneGraph) sceneGraph = JSON.parse(readFileSync(args.sceneGraph, "utf8")) as unknown;
    if (args.regions) regions = JSON.parse(readFileSync(args.regions, "utf8")) as unknown;
  } catch (err) {
    error(err instanceof Error ? err.message : String(err));
    log(HELP);
    return 1;
  }


  /** The explicit brain flags win over the team member's brain. */
  const explicitBrain = args.brain !== undefined || args.brainRole !== undefined;
  let doctrine: BrainDoctrine | undefined;
  let policy: BrainPolicy | undefined;
  if (args.command === "run" && team === undefined) {
    try {
      const choice = resolveBrainChoice(
        {
          ...(args.brain === undefined ? {} : { file: args.brain }),
          ...(args.brainRole === undefined ? {} : { role: args.brainRole }),
          ...(args.risk === undefined ? {} : { risk: args.risk }),
        },
        (line) => log(line),
      );
      if (!choice) {
        error(`SELECT unknown=${args.brainRole ?? "?"} no-brain`);
        return 2;
      }
      doctrine = choice.file.doctrine;
      policy = choice.file.policy;
    } catch (err) {
      error(err instanceof Error ? err.message : String(err));
      return 1;
    }
  }
  const count = args.command === "run" ? args.count ?? 1 : 1;
  const role = args.command === "run" ? args.role ?? "bot" : args.role;
  const timeoutMs = (args.timeoutS ?? 300) * 1000;
  const baseSeat = args.seat ?? 1;
  /** The per-seat brain of a team run (the explicit flags win). */
  const seatBrains: Array<{ doctrine?: BrainDoctrine; policy?: BrainPolicy }> = [];

  try {
    for (let i = 0; i < count; i += 1) {
      const seat = baseSeat + i;
      const member = team === undefined ? undefined : memberAt(team, seat);
      if (team !== undefined && member === undefined) {
        error(`team ${args.team}: no member at seat ${seat}`);
        stop();
        return 1;
      }
      const model = args.model ?? member?.model;
      if (args.command === "run") {
        if (member !== undefined && !explicitBrain) {
          const brain = resolveMemberBrain(member);
          seatBrains.push({ doctrine: brain.doctrine, ...(brain.policy ? { policy: brain.policy } : {}) });
        } else if (member !== undefined) {
          const choice = resolveBrainChoice({
            ...(args.brain === undefined ? {} : { file: args.brain }),
            ...(args.brainRole === undefined ? {} : { role: args.brainRole }),
            ...(args.risk === undefined ? {} : { risk: args.risk }),
          });
          if (!choice) {
            error(`SELECT unknown=${args.brainRole ?? "?"} no-brain`);
            return 2;
          }
          seatBrains.push({ doctrine: choice.file.doctrine, ...(choice.file.policy ? { policy: choice.file.policy } : {}) });
        } else {
          seatBrains.push({ doctrine, ...(policy ? { policy } : {}) });
        }
      }
      const name = count > 1 ? `bot-${i + 1}` : args.name ?? "bot";
      const session = await connectBot({
        url: args.url,
        token,
        name,
        ...(role ? { role } : {}),
        ...(model ? { model } : {}),
        ...(args.seat !== undefined ? { seat } : {}),
        ...(team !== undefined ? { team: team.id } : {}),
        ...(sceneGraph !== undefined ? { sceneGraph } : {}),
        ...(regions !== undefined ? { regions } : {}),
        openSocket: openNodeSocket,
        onLog: (line) => error(line),
      });
      sessions.push(session);
      io.onSession?.(session);
    }
  } catch (err) {
    stop();
    error(rejectLine(err));
    return rejectCode(err);
  }

  if (args.command === "connect") {
    const session = sessions[0]!;
    const print = () => log(session.world.summary());
    print();
    const timer = setInterval(print, 5_000);
    return new Promise(() => {
      // SIGINT/SIGTERM close the session when this process is the entry.
      void timer;
    });
  }

  const teamDoctrine = team === undefined ? undefined : seatBrains;
  const codes = await Promise.all(sessions.map((session, index) => {
    const brain = teamDoctrine?.[index];
    return runMission(session, mission!, {
      timeoutMs,
      ...(brain?.doctrine !== undefined ? { doctrine: brain.doctrine } : {}),
      ...(brain?.policy !== undefined ? { policy: brain.policy } : {}),
      ...(args.seed !== undefined ? { seed: args.seed } : {}),
      log,
      error,
    });
  }));
  stop();
  return codes.find((code) => code !== 0) ?? 0;
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  runCli(process.argv.slice(2), { signals: true }).then((code) => {
    process.exit(code);
  }).catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
