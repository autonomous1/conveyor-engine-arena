/**
 * Per-match telemetry for the in-process GA host: fire/hit/wound/death rows and
 * the health transitions, with a detached `snapshot()` the harness reads.
 */
// ARCHITECTURE: A sink the in-process arena host owns; it counts the host's fire,
//   wound, death and health events for one match without a protocol frame.
// Wiring: arena-host.ts creates it before `createArenaFire` and passes it to the
//   fire and the wander loop; scripts/brain-ga.mjs reads `snapshot()` after the
//   hunt and builds the match-v2 row.
// Order: created before the first tick; the snapshot is read after the match, never
//   mid-tick; a respawn does not reset the match row.
// Invariants: the sink never sends a frame, never mutates a pawn, and a repeated
//   health row is not counted twice (test: the_sink_counts_the_sequence);
//   `snapshot()` returns detached rows.
import type { HealthFrame } from "../shared/health.js";

/** One wound: who dealt it (when attributable) and how much. */
export type MatchDamageRow = { shooter?: number; target: number; amount: number };

/** One death: the pawn and the last shooter attributed to it. */
export type MatchKillRow = { target: number; shooter?: number };

/** One health transition seen by the host (the bot's hpStart/hpMin/hpEnd). */
export type MatchHealthRow = { entity: number; hp: number; dead: boolean };

/** One match's host-side counters and rows. */
export type MatchTelemetrySnapshot = {
  /** Shots that reached the trace (hits + misses). */
  fires: number;
  /** Shots that hit a pawn capsule. */
  hits: number;
  misses: number;
  wounds: number;
  deaths: number;
  damage: readonly MatchDamageRow[];
  kills: readonly MatchKillRow[];
  health: readonly MatchHealthRow[];
};

/** The mutable sink. All methods are call-and-forget; `snapshot()` is pure. */
export type MatchTelemetry = {
  /** One resolved shot. `target` is the hit pawn, `hit` false on a miss. */
  fire(shooter: number, target: number | undefined, hit: boolean): void;
  /** One hp loss applied by the host; `amount` is the clamped delta. */
  wound(target: number, amount: number): void;
  /** One pawn reaching 0 hp. */
  death(target: number): void;
  /** One health row the host delivered (deduplicated by `entity|hp|dead`). */
  health(row: HealthFrame): void;
  /** A detached copy of the counters and rows. */
  snapshot(): MatchTelemetrySnapshot;
};

/**
 * Create the per-match sink.
 * @why The GA harness owns the in-process host, so it can observe fire/wound/death
 *      without a protocol change (research §2.3); the sink is the seam that keeps
 *      the observation out of `fire.ts`'s audit counters and out of the wire.
 * @post `wound` attributes to the shooter of the immediately preceding hit when
 *       the target matches; `death` names that last shooter.
 */
export function createMatchTelemetry(): MatchTelemetry {
  let fires = 0;
  let hits = 0;
  let wounds = 0;
  let deaths = 0;
  const damage: MatchDamageRow[] = [];
  const kills: MatchKillRow[] = [];
  const healthRows: MatchHealthRow[] = [];
  const seenHealth = new Map<number, string>();
  const lastShooter = new Map<number, number | undefined>();
  /** The last hit, so the wound that follows it can name its shooter. */
  let pending: { shooter: number; target: number } | undefined;

  return {
    fire(shooter, target, hit) {
      fires += 1;
      if (hit && target !== undefined) {
        hits += 1;
        pending = { shooter, target };
      } else {
        pending = undefined;
      }
    },
    wound(target, amount) {
      // `wound` follows `fire` in one `fireAs`; a stray wound has no shooter.
      const shooter = pending !== undefined && pending.target === target ? pending.shooter : undefined;
      pending = undefined;
      wounds += 1;
      damage.push(shooter === undefined ? { target, amount } : { shooter, target, amount });
      lastShooter.set(target, shooter);
    },
    death(target) {
      deaths += 1;
      kills.push({ target, ...(lastShooter.get(target) === undefined ? {} : { shooter: lastShooter.get(target) }) });
    },
    health(row) {
      const key = `${row.hp}|${row.dead}`;
      if (seenHealth.get(row.entity) === key) return;
      seenHealth.set(row.entity, key);
      healthRows.push({ entity: row.entity, hp: row.hp, dead: row.dead });
    },
    snapshot() {
      return {
        fires,
        hits,
        misses: fires - hits,
        wounds,
        deaths,
        damage: damage.map((row) => ({ ...row })),
        kills: kills.map((row) => ({ ...row })),
        health: healthRows.map((row) => ({ ...row })),
      };
    },
  };
}
