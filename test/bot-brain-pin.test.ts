/**
 * 326: the team-door pin and the forced march step are one door (the 325 POC).
 *
 * The 324 defect: the arm invocation pinned the hall→outside door, the staging
 * `gotoAt` invocation pinned the interior room door (nearest to the shifted
 * centroid; a `stand:point` names no place), and the forced step crossed the
 * room door while the walk aimed at the outside point through the wall.
 *
 * This is the interior-door seam the 326 migration carries: the pin must be the
 * hall→outside leaf even when an interior room door is nearer, the step is built
 * from the pin's own values, and a far-side mismatch forces nothing.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { canonPlace, teamDoorPin, teamDoorStep } from "../packages/bot-client/src/brain.ts";
import type { ScenePortal } from "../src/shared/scene-graph.ts";

const HALL = "brutalist-building-1-cbake-5.floor-1.hall";
const ROOM = "brutalist-building-1-cbake-5.room-a-1-5-8-9";
const MAIN = "brutalist-building-1-cbake-5.door-1-1-9-22-0";
const SIDE = "brutalist-building-1-cbake-5.door-1-1-9-22-4";
const ROOM_DOOR = "brutalist-building-1-cbake-5.room-a-1-5-8-9.door-1-1-9-22-5";

/** One door portal; `at` is the midpoint used for the centroid distance. */
function door(id: string, a: string, b: string, x: number, z: number, locked = false): ScenePortal {
  return {
    id,
    kind: "door",
    a,
    b,
    door: id,
    ...(locked ? { locked: true } : {}),
    at: { a: [x, 0, z], b: [x, 0, z] },
    width: 1.1,
    cost: 1,
  };
}

/** The 324 shape: the room door is nearest the staging centroid; the exit is 10 m off. */
const BLOCK = [
  door(ROOM_DOOR, HALL, ROOM, 1, 0),
  door(MAIN, HALL, "outside", 10, 0),
  door(SIDE, HALL, "outside", 20, 0),
];

test("teamdoor_pin_picks_the_exit_over_the_nearest_room_door", () => {
  const pin = teamDoorPin(BLOCK, HALL, "outside", 1, 0);
  assert.equal(pin?.door, MAIN);
  assert.equal(pin?.far, "outside");
});

test("teamdoor_step_is_built_from_the_pin", () => {
  const pin = teamDoorPin(BLOCK, HALL, "outside", 1, 0);
  assert.equal(teamDoorStep("goTo:outside", HALL, pin), `goToDoor:${MAIN}:${HALL}`);
});

test("teamdoor_step_refuses_an_interior_pin", () => {
  const pin = { door: ROOM_DOOR, far: ROOM };
  assert.equal(teamDoorStep("goTo:outside", HALL, pin), undefined);
});

test("teamdoor_step_is_skipped_without_an_exit_door", () => {
  const only = [door(ROOM_DOOR, HALL, ROOM, 0, 0)];
  assert.equal(teamDoorPin(only, HALL, "outside", 0, 0), undefined);
  assert.equal(teamDoorStep("goTo:outside", HALL, teamDoorPin(only, HALL, "outside", 0, 0)), undefined);
});

test("teamdoor_pin_skips_a_locked_exit", () => {
  const pins = [door(ROOM_DOOR, HALL, ROOM, 0, 0), door(MAIN, HALL, "outside", 10, 0, true)];
  assert.equal(teamDoorPin(pins, HALL, "outside", 0, 0), undefined);
});

test("teamdoor_pin_matches_place_strings_canonically", () => {
  const pawnHall = "brutalist-building-1-cbake-0.floor-1.hall";
  const graphHall = "brutalist-building-1-cbake.floor-1.hall";
  const graph = [door(MAIN, graphHall, "outside", 5, 0)];
  assert.equal(canonPlace(pawnHall), graphHall);
  const pin = teamDoorPin(graph, pawnHall, "outside", 0, 0);
  assert.equal(pin?.door, MAIN);
  // The step names the pawn's place, which is what `chooseStand` matches at the stand.
  assert.equal(teamDoorStep("goTo:outside", pawnHall, pin), `goToDoor:${MAIN}:${pawnHall}`);
});

test("teamdoor_pin_breaks_ties_on_the_door_id", () => {
  const pins = [
    door(SIDE, HALL, "outside", 0, 0),
    door(MAIN, HALL, "outside", 0, 0),
  ];
  assert.equal(teamDoorPin(pins, HALL, "outside", 50, 50)?.door, MAIN, "lexicographic tie-break is deterministic");
  assert.equal(teamDoorPin([door(MAIN, HALL, "outside", 9, 0), door(SIDE, HALL, "outside", 1, 0)], HALL, "outside", 0, 0)?.door, SIDE);
});

test("teamdoor_step_is_skipped_outside", () => {
  const pin = teamDoorPin(BLOCK, HALL, "outside", 1, 0);
  assert.equal(teamDoorStep("goTo:outside", "outside", pin), undefined);
});

test("teamdoor_step_does_not_rewrite_a_non_exit_step", () => {
  const pin = teamDoorPin(BLOCK, HALL, "outside", 1, 0);
  assert.equal(teamDoorStep("goTo:room-a", HALL, pin), undefined);
});
