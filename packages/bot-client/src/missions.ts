/**
 * CLI mission text. Patrol is a loop of `reach` goals; there is no patrol goal in the planner.
 */
// ARCHITECTURE: Mission text grammar (reach, retrieve, patrol, stand/path, attack, idle, wander) and the
//   role→mission selection.
// Wiring: runMission enters through parseMission; the CLI parses the launcher order and applies
//   missionForRole for the seat's brain role.
// Order: parse the launcher order first; the npc role overrides it with the 505 wander mission.
// Invariants: a non-npc role keeps the parsed order; the npc role's mission is the 505 wander loop;
//   the launcher's patrol argv is not the NPC mission.
import type { Goal } from "../../../src/shared/bots/goap.js";
import { idle, reach, retrieve, standAt } from "../../../src/shared/bots/goals.js";
import type { StandTarget } from "../../../src/shared/nav/stand.js";

/**
 * A parsed order: one goal, a patrol loop, or a stand target.
 */
export type Mission =
  | { kind: "goal"; goal: Goal }
  | { kind: "patrol"; places: string[] }
  | { kind: "stand"; target: StandTarget }
  | { kind: "attack"; target: number }
  | { kind: "wander" };

/**
 * `retrieve:<pickup>@<place>`, `reach:<place>`, `patrol:<place,place,…>`,
 * `stand:<x>,<y>,<z>[,yaw]` (or its `path:` point alias), `attack:<pawnId>`,
 * `wander` (the old host NPC goal set), or `idle`.
 */
export function parseMission(text: string): Mission | undefined {
  if (text === "idle") return { kind: "goal", goal: idle() };
  if (text === "wander") return { kind: "wander" };
  if (text.startsWith("attack:")) {
    const raw = text.slice("attack:".length);
    if (!/^[1-9][0-9]*$/.test(raw)) return undefined;
    const target = Number(raw);
    return Number.isSafeInteger(target) ? { kind: "attack", target } : undefined;
  }
  if (text.startsWith("stand:door:")) {
    const body = text.slice("stand:door:".length);
    let doorId = body;
    let side: "in" | "out" | undefined;
    const cut = body.lastIndexOf(":");
    if (cut > 0) {
      const last = body.slice(cut + 1);
      if (last === "in" || last === "out") {
        side = last;
        doorId = body.slice(0, cut);
      }
    }
    if (!token(doorId)) return undefined;
    return { kind: "stand", target: side ? { kind: "door", doorId, side } : { kind: "door", doorId } };
  }
  if (text.startsWith("stand:")) {
    const parts = text.slice("stand:".length).split(",").map((part) => Number(part));
    if ((parts.length !== 3 && parts.length !== 4) || parts.some((value) => !Number.isFinite(value))) return undefined;
    const [x, y, z, yaw] = parts as [number, number, number, number?, ...number[]];
    return { kind: "stand", target: yaw === undefined ? { kind: "point", x, y, z } : { kind: "point", x, y, z, yaw } };
  }
  if (text.startsWith("path:")) {
    const parts = text.slice("path:".length).split(",").map((part) => Number(part));
    if ((parts.length !== 3 && parts.length !== 4) || parts.some((value) => !Number.isFinite(value))) return undefined;
    const [x, y, z, yaw] = parts as [number, number, number, number?, ...number[]];
    return { kind: "stand", target: yaw === undefined ? { kind: "point", x, y, z } : { kind: "point", x, y, z, yaw } };
  }
  if (text.startsWith("reach:")) {
    const place = text.slice("reach:".length);
    if (!token(place)) return undefined;
    return { kind: "goal", goal: reach(place) };
  }
  if (text.startsWith("retrieve:")) {
    const body = text.slice("retrieve:".length);
    const at = body.lastIndexOf("@");
    if (at <= 0) return undefined;
    const pickup = body.slice(0, at);
    const place = body.slice(at + 1);
    if (!token(pickup) || !token(place)) return undefined;
    return { kind: "goal", goal: retrieve(pickup, place) };
  }
  if (text.startsWith("patrol:")) {
    const places = text.slice("patrol:".length).split(",").map((part) => part.trim()).filter((part) => part.length > 0);
    if (places.length < 2 || places.some((place) => !token(place))) return undefined;
    return { kind: "patrol", places };
  }
  return undefined;
}

/**
 * The seat's mission: the `npc` role owns the 505 wander mission, not the
 * launcher's generic team `patrol` goal; every other role keeps the parsed
 * order (the team player bots keep their team patrol).
 * @post The npc role returns the 505 `wander` mission even when the launcher
 *       passed `--goal patrol:<team places>`; any other role returns `parsed`
 *       unchanged.
 */
export function missionForRole(role: string | undefined, parsed: Mission | undefined): Mission | undefined {
  return role === "npc" ? { kind: "wander" } : parsed;
}

function token(value: string): boolean {
  return value.length > 0 && !/[\s,]/.test(value);
}
