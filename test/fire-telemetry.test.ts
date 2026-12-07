import assert from "node:assert/strict";
import test from "node:test";
import { createMatchTelemetry } from "../src/server/telemetry.ts";

const frame = (entity: number, hp: number, dead = false) => ({ t: "health" as const, entity, hp, dead });

test("the_sink_counts_the_sequence", () => {
  // Two shooters, one miss, three wounds, one death; the duplicate health row is
  // the same transition and is not counted twice.
  const sink = createMatchTelemetry();
  sink.fire(7, 9, true);
  sink.wound(9, 25);
  sink.health(frame(9, 75));
  sink.health(frame(9, 75));
  sink.fire(7, undefined, false);
  sink.fire(8, 9, true);
  sink.wound(9, 25);
  sink.health(frame(9, 50));
  sink.fire(7, 9, true);
  sink.wound(9, 50);
  sink.health(frame(9, 0, true));
  sink.death(9);

  const snap = sink.snapshot();
  assert.equal(snap.fires, 4);
  assert.equal(snap.hits, 3);
  assert.equal(snap.misses, 1);
  assert.equal(snap.wounds, 3);
  assert.equal(snap.deaths, 1);
  assert.deepEqual(snap.damage, [
    { shooter: 7, target: 9, amount: 25 },
    { shooter: 8, target: 9, amount: 25 },
    { shooter: 7, target: 9, amount: 50 },
  ]);
  assert.deepEqual(snap.kills, [{ target: 9, shooter: 7 }]);
  assert.deepEqual(snap.health, [
    { entity: 9, hp: 75, dead: false },
    { entity: 9, hp: 50, dead: false },
    { entity: 9, hp: 0, dead: true },
  ]);
});

test("the_snapshot_is_detached", () => {
  const sink = createMatchTelemetry();
  sink.fire(1, 2, true);
  sink.wound(2, 10);
  const first = sink.snapshot();
  (first.damage[0] as { amount: number }).amount = 999;
  const second = sink.snapshot();
  assert.equal(second.damage[0]!.amount, 10, "a snapshot mutation does not reach the sink");
});

test("a_stray_wound_has_no_shooter", () => {
  // A grenade (or any wound without a preceding hit) is attributed to no shooter.
  const sink = createMatchTelemetry();
  sink.wound(4, 40);
  assert.deepEqual(sink.snapshot().damage, [{ target: 4, amount: 40 }]);
});
