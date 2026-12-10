/**
 * 326: the arm's hall-lock (313/314), carried from the proto into `commands.ts`.
 *
 * A seat whose own place still has a weapon crate must not leave it; the wider
 * pool is consulted only when the local pool is empty. A crate that reported a
 * `stuck: avoid` is skipped so one unreachable crate cannot burn the mission.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { armCandidate, type Prop } from "../packages/bot-client/src/commands.ts";

function prop(id: string, place: string, d = 1): Prop {
  return {
    item: { id, kind: "weapon", minX: 0, maxX: 0, minZ: 0, maxZ: 0 },
    place,
    d,
    route: d,
    samePlace: place === "hall",
    rank: d,
  };
}

const HALL = "brutalist-building-1-cbake-5.floor-1.hall";
const OTHER = "brutalist-building-1-cbake-1.floor-1.hall";
const NONE = new Set<string>();

test("arm_hall_lock_prefers_a_local_crate_over_a_nearer_other_place_one", () => {
  const pool = [prop("far-local", HALL, 9), prop("near-other", OTHER, 1)];
  assert.equal(armCandidate(pool, HALL, undefined, NONE, NONE)?.item.id, "far-local");
});

test("arm_hall_lock_falls_back_to_the_wider_pool_when_the_hall_has_none", () => {
  // `availableProps` returns the ranked pool; armCandidate preserves that order.
  const pool = [prop("a", OTHER, 3), prop("b", OTHER, 1)].sort((l, r) => l.rank - r.rank);
  assert.equal(armCandidate(pool, HALL, undefined, NONE, NONE)?.item.id, "b");
});

test("arm_pin_wins_inside_the_consulted_pool", () => {
  const pool = [prop("a", HALL, 1), prop("b", HALL, 2)];
  assert.equal(armCandidate(pool, HALL, "b", NONE, NONE)?.item.id, "b");
});

test("arm_pin_outside_the_hall_is_ignored_while_local_crates_exist", () => {
  const pool = [prop("local", HALL, 5), prop("other", OTHER, 1)];
  assert.equal(armCandidate(pool, HALL, "other", NONE, NONE)?.item.id, "local");
});

test("arm_skips_a_crate_that_reported_a_stuck", () => {
  const pool = [prop("stuck", HALL, 1), prop("next", HALL, 2)];
  assert.equal(armCandidate(pool, HALL, undefined, NONE, new Set(["stuck"]))?.item.id, "next");
});

test("arm_pin_that_already_stuck_is_not_retried", () => {
  const pool = [prop("pinned", HALL, 1), prop("next", HALL, 2)];
  assert.equal(armCandidate(pool, HALL, "pinned", new Set(), new Set(["pinned"]))?.item.id, "next");
});
