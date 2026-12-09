/**
 * The team JSON: a team's identity, friends/foes/objective, and its per-seat
 * members (the arena model and the brain each seat connects with).
 */
// ARCHITECTURE: The team file's closed schema and loader: the root identity
//   (v/id/name/spawn/friends/foes/objective) and the ordered members (seat,
//   name, model, brain, role, risk), validated against the arena view when one
//   is passed.
// Wiring: cli.ts `--team`/`--seat` resolves the seat's member (the model and the
//   brain); probe/command-suite.ts maps each opened shell seat to its member;
//   the team files live under packages/bot-client/teams/.
// Order: load once at connect; the member's model/brain are chosen before the
//   session opens; the explicit CLI flags win over the file.
// Invariants: the schema is closed (an unknown key throws with its JSON path);
//   seats are unique positive integers; a member's brain resolves (the path
//   through `loadBrain`, the role through `resolveBrainChoice`); a view cross-
//   check never mutates the view (test: team_loader_validates_the_closed_schema).
import { readFileSync } from "node:fs";
import { loadBrain, resolveBrainChoice } from "./brain-json.js";
import type { BrainDoctrine, BrainPolicy } from "./brain-json.js";

/** A member's brain: an explicit path, or a role (+ risk) from `brains/roles.json`. */
export type TeamMemberBrain = { path?: string; role?: string; risk?: string };

/** One seat of a team. */
export type TeamMember = {
  seat: number;
  name: string;
  model: string;
  brain: TeamMemberBrain;
  role?: string;
  risk?: string;
};

/** The team's match objective (the wording is the bot lane's; the kind is required). */
export type TeamObjective = { kind: string };

/** A loaded team file. */
export type TeamFile = {
  v: 1;
  id: string;
  name: string;
  spawn: string;
  friends: string[];
  foes: string[];
  objective: TeamObjective;
  members: TeamMember[];
};

/** The arena facts a team file is cross-checked against (a narrow view). */
export type TeamArenaView = {
  modelChoices: readonly string[];
  playerSpawns?: ReadonlyArray<{ team?: string }>;
};

const ROOT_KEYS = ["v", "id", "name", "spawn", "friends", "foes", "objective", "members"];
const MEMBER_KEYS = ["seat", "name", "model", "brain", "role", "risk"];
const BRAIN_KEYS = ["path", "role", "risk"];
const OBJECTIVE_KEYS = ["kind"];

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function only(raw: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(raw)) {
    if (allowed.includes(key)) continue;
    throw new Error(`team ${path}.${key}: unknown key`);
  }
}

function section(raw: unknown, path: string): Record<string, unknown> {
  if (raw === undefined) return {};
  if (!isObject(raw)) throw new Error(`team ${path}: expected an object, got ${JSON.stringify(raw)}`);
  return raw;
}

function nonEmpty(raw: unknown, path: string): string {
  if (typeof raw !== "string" || raw.length === 0) throw new Error(`team ${path}: expected a non-empty string`);
  return raw;
}

/**
 * Load and validate one team file.
 * @post A missing/bad file, an unknown key, a duplicate seat, a bad objective or
 *       an unresolvable brain throws naming the JSON path; when `view` is given,
 *       the models and the spawn/friend/foe teams are cross-checked.
 * @invariant The loader never mutates the view it validates against
 *            (test: team_loader_validates_the_closed_schema).
 */
export function loadTeam(path: string, view?: TeamArenaView): TeamFile {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new Error(`team ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`team ${path}: invalid JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  const root = section(parsed, path);
  only(root, ROOT_KEYS, path);
  if (root.v !== 1) throw new Error(`team ${path}.v: must be 1, got ${JSON.stringify(root.v)}`);
  const id = nonEmpty(root.id, `${path}.id`);
  const name = nonEmpty(root.name, `${path}.name`);
  const spawn = nonEmpty(root.spawn, `${path}.spawn`);
  const friends = stringList(root.friends, `${path}.friends`);
  const foes = stringList(root.foes, `${path}.foes`);
  const objectiveRaw = section(root.objective, `${path}.objective`);
  only(objectiveRaw, OBJECTIVE_KEYS, `${path}.objective`);
  const objective: TeamObjective = { kind: nonEmpty(objectiveRaw.kind, `${path}.objective.kind`) };
  if (!Array.isArray(root.members) || root.members.length === 0) {
    throw new Error(`team ${path}.members: expected a non-empty array`);
  }
  const members: TeamMember[] = root.members.map((row, index) => member(row, `${path}.members[${index}]`));
  const seats = new Set<number>();
  for (const memberRow of members) {
    if (seats.has(memberRow.seat)) throw new Error(`team ${path}: duplicate seat ${memberRow.seat}`);
    seats.add(memberRow.seat);
  }
  if (view) {
    members.forEach((memberRow, index) => {
      if (!view.modelChoices.includes(memberRow.model)) {
        throw new Error(`team ${path} members[${index}].model: not in modelChoices (${view.modelChoices.join(",")})`);
      }
    });
    const padTeams = new Set((view.playerSpawns ?? []).map((row) => row.team).filter((team): team is string => team !== undefined));
    const checks: Array<[string, string]> = [
      ["spawn", spawn],
      ...friends.map((team): [string, string] => ["friends", team]),
      ...foes.map((team): [string, string] => ["foes", team]),
    ];
    for (const [label, value] of checks) {
      if (!padTeams.has(value)) throw new Error(`team ${path}.${label}: unknown arena team ${JSON.stringify(value)}`);
    }
  }
  return { v: 1, id, name, spawn, friends, foes, objective, members };
}

function stringList(raw: unknown, path: string): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.some((item) => typeof item !== "string" || item.length === 0)) {
    throw new Error(`team ${path}: expected a non-empty string array`);
  }
  return [...(raw as string[])];
}

function member(raw: unknown, path: string): TeamMember {
  const row = section(raw, path);
  only(row, MEMBER_KEYS, path);
  const seat = row.seat;
  if (typeof seat !== "number" || !Number.isInteger(seat) || seat < 1) throw new Error(`team ${path}.seat: expected a positive integer`);
  const name = nonEmpty(row.name, `${path}.name`);
  const model = nonEmpty(row.model, `${path}.model`);
  const brain = brainOf(row.brain, `${path}.brain`);
  const role = row.role === undefined ? undefined : nonEmpty(row.role, `${path}.role`);
  const risk = row.risk === undefined ? undefined : nonEmpty(row.risk, `${path}.risk`);
  return { seat, name, model, brain, ...(role === undefined ? {} : { role }), ...(risk === undefined ? {} : { risk }) };
}

function brainOf(raw: unknown, path: string): TeamMemberBrain {
  const row = section(raw, path);
  only(row, BRAIN_KEYS, path);
  const file = row.path === undefined ? undefined : nonEmpty(row.path, `${path}.path`);
  const role = row.role === undefined ? undefined : nonEmpty(row.role, `${path}.role`);
  const risk = row.risk === undefined ? undefined : nonEmpty(row.risk, `${path}.risk`);
  if (file === undefined && role === undefined) throw new Error(`team ${path}: a brain needs a path or a role`);
  if (file !== undefined) {
    // The existing brain schema validates it; an unreadable/invalid file throws.
    loadBrain(file);
    return { path: file, ...(role === undefined ? {} : { role }), ...(risk === undefined ? {} : { risk }) };
  }
  if (!resolveBrainChoice({ role: role!, ...(risk === undefined ? {} : { risk }) })) {
    throw new Error(`team ${path}: no brain for role ${JSON.stringify(role)} risk ${JSON.stringify(risk ?? "-")}`);
  }
  return { role: role!, ...(risk === undefined ? {} : { risk }) };
}

/** The team's member at `seat`, or undefined. */
export function memberAt(team: TeamFile, seat: number): TeamMember | undefined {
  return team.members.find((memberRow) => memberRow.seat === seat);
}

/**
 * Resolve one member's brain to its doctrine/policy (the connect path).
 * @post The file path is loaded, or the role/risk is resolved; a missing choice
 *       throws with the seat's path.
 */
export function resolveMemberBrain(member: TeamMember): { doctrine: BrainDoctrine; policy?: BrainPolicy } {
  const choice = resolveBrainChoice({
    ...(member.brain.path === undefined ? {} : { file: member.brain.path }),
    ...(member.brain.role === undefined ? {} : { role: member.brain.role }),
    ...(member.brain.risk === undefined ? {} : { risk: member.brain.risk }),
  });
  if (!choice) throw new Error(`team member ${member.seat}: no brain for role ${String(member.brain.role)}`);
  return { doctrine: choice.file.doctrine, ...(choice.file.policy ? { policy: choice.file.policy } : {}) };
}
