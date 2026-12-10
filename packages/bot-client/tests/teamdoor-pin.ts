/**
 * 325 fixture — the team-door PIN and the forced MARCH step are one door.
 *
 * The 324 defect: the arm invocation pinned the hall→outside door, the staging
 * `gotoAt` invocation pinned the interior room door (nearest to the shifted
 * centroid, the goal names no place), and the forced step crossed the room door
 * while the walk aimed at the outside point through the wall.
 *
 * This is the unit/fixture seam the 325 task asks for: the pin must be the
 * hall→outside leaf even when an interior room door is nearer, and the forced
 * step must be built from the pin's own values (never a far-side mismatch).
 *
 * Run (offline, no host, no build):
 *   BOT_CLIENT_TREE=proto node --import ./scripts/probe-register.mjs \
 *     packages/bot-client/tests/teamdoor-pin.ts
 */
import assert from "node:assert/strict";
import { canonPlace, teamDoorPin, teamDoorStep } from "../proto/brain.ts";
import type { ScenePortal } from "../../../src/shared/scene-graph.ts";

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

let pass = 0;
let fail = 0;
function check(name: string, run: () => void): void {
  try {
    run();
    pass += 1;
    console.log(`ok   ${name}`);
  } catch (err) {
    fail += 1;
    console.log(`FAIL ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

check("pin is the nearest hall→outside door, not the nearer room door", () => {
  const pin = teamDoorPin(BLOCK, HALL, "outside", 1, 0);
  assert.equal(pin?.door, MAIN);
  assert.equal(pin?.far, "outside");
});

check("forced step is built from the pin: door + the pawn's own place", () => {
  const pin = teamDoorPin(BLOCK, HALL, "outside", 1, 0);
  assert.equal(teamDoorStep("goTo:outside", HALL, pin), `goToDoor:${MAIN}:${HALL}`);
});

check("an interior pin cannot force an outside walk (the 324 wall walk)", () => {
  const pin = { door: ROOM_DOOR, far: ROOM };
  assert.equal(teamDoorStep("goTo:outside", HALL, pin), undefined);
});

check("no hall→outside door → no pin, no forced step", () => {
  const only = [door(ROOM_DOOR, HALL, ROOM, 0, 0)];
  assert.equal(teamDoorPin(only, HALL, "outside", 0, 0), undefined);
  assert.equal(teamDoorStep("goTo:outside", HALL, teamDoorPin(only, HALL, "outside", 0, 0)), undefined);
});

check("a locked exit door is not pinned (the plan must route, not force)", () => {
  const pins = [door(ROOM_DOOR, HALL, ROOM, 0, 0), door(MAIN, HALL, "outside", 10, 0, true)];
  assert.equal(teamDoorPin(pins, HALL, "outside", 0, 0), undefined);
});

check("place-string `-0` suffix does not hide the portal", () => {
  const pawnHall = "brutalist-building-1-cbake-0.floor-1.hall";
  const graphHall = "brutalist-building-1-cbake.floor-1.hall";
  const graph = [door(MAIN, graphHall, "outside", 5, 0)];
  assert.equal(canonPlace(pawnHall), graphHall);
  const pin = teamDoorPin(graph, pawnHall, "outside", 0, 0);
  assert.equal(pin?.door, MAIN);
  // The step names the pawn's place, which is what `chooseStand` matches at the stand.
  assert.equal(teamDoorStep("goTo:outside", pawnHall, pin), `goToDoor:${MAIN}:${pawnHall}`);
});

check("the nearest exit wins among several leaves; ties break on the door id", () => {
  const pins = [
    door(SIDE, HALL, "outside", 0, 0),
    door(MAIN, HALL, "outside", 0, 0),
  ];
  assert.equal(teamDoorPin(pins, HALL, "outside", 50, 50)?.door, MAIN, "lexicographic tie-break is deterministic");
  assert.equal(teamDoorPin([door(MAIN, HALL, "outside", 9, 0), door(SIDE, HALL, "outside", 1, 0)], HALL, "outside", 0, 0)?.door, SIDE);
});

check("a pawn already outside is not forced back through the door", () => {
  const pin = teamDoorPin(BLOCK, HALL, "outside", 1, 0);
  assert.equal(teamDoorStep("goTo:outside", "outside", pin), undefined);
});

check("a non-exit first step is not rewritten", () => {
  const pin = teamDoorPin(BLOCK, HALL, "outside", 1, 0);
  assert.equal(teamDoorStep("goTo:room-a", HALL, pin), undefined);
});

console.log(`\n325 teamdoor-pin fixture: ${pass}/${pass + fail} PASS${fail === 0 ? "" : ` — ${fail} FAIL`}`);
process.exit(fail === 0 ? 0 : 1);
