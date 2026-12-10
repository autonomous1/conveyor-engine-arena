import assert from "node:assert/strict";
import test from "node:test";
import {
  choosePortal,
  portalAllowed,
  portalCandidates,
  type PortalCandidate,
  type PortalPreference,
} from "../src/shared/nav/route.ts";
import type { ScenePortal } from "../src/shared/scene-graph.ts";

function portal(id: string, a: string, b: string, atA: [number, number, number], atB: [number, number, number]): ScenePortal {
  return { id, kind: "door", a, b, at: { a: atA, b: atB }, width: 1, cost: 1 };
}

/** The team-a hall: the pad on the east, the target (the slot) further east. */
const PREF: PortalPreference = {
  targetPlace: "outside",
  targetPoint: { x: 12, z: 0 },
  padPoint: { x: 0, z: 0 },
};

const PAD_LEAF = portal("door-pad", "hall-a", "outside", [2, 0, 0], [10, 0, 0]);
const FAR_LEAF = portal("door-west", "hall-a", "outside", [-2, 0, 0], [-10, 0, 0]);
const ROOM_DOOR = portal("door-room", "hall-a", "room-a-1-5-8-9", [2, 0, 2], [6, 0, 8]);

function candidateOf(portalRow: ScenePortal, fromPlace: string): PortalCandidate {
  return portalCandidates(portalRow).find((candidate) => candidate.fromPlace === fromPlace)!;
}

test("choose_portal_excludes_the_interior_and_far_leaf", () => {
  const pad = candidateOf(PAD_LEAF, "hall-a");
  const far = candidateOf(FAR_LEAF, "hall-a");
  const room = candidateOf(ROOM_DOOR, "hall-a");
  assert.equal(portalAllowed(pad.fromPlace, pad.toPlace, pad.exit, PREF), true);
  assert.equal(portalAllowed(far.fromPlace, far.toPlace, far.exit, PREF), false, "the west leaf is behind the pad");
  assert.equal(portalAllowed(room.fromPlace, room.toPlace, room.exit, PREF), false, "an interior room door does not exit");
  const chosen = choosePortal([far, room, pad], PREF);
  assert.equal(chosen?.portal.id, "door-pad");
});

test("choose_portal_prefers_the_pad_side_leaf", () => {
  // Both leaves exit; the pad-side one is the nearer exit to the target.
  const chosen = choosePortal([candidateOf(FAR_LEAF, "hall-a"), candidateOf(PAD_LEAF, "hall-a")], PREF);
  assert.equal(chosen?.portal.id, "door-pad");
  // The reverse direction (entering the hall) uses the hall-side candidate.
  const inPref: PortalPreference = { targetPlace: "hall-a", targetPoint: { x: 0, z: 0 }, padPoint: { x: 12, z: 0 } };
  const entering = portalCandidates(FAR_LEAF)[0]!;
  void entering;
  const hallSide = choosePortal(portalCandidates(PAD_LEAF), inPref);
  assert.equal(hallSide?.toPlace, "hall-a");
});

test("choose_portal_keeps_the_default_without_a_preference", () => {
  const far = candidateOf(FAR_LEAF, "hall-a");
  const room = candidateOf(ROOM_DOOR, "hall-a");
  assert.equal(portalAllowed(far.fromPlace, far.toPlace, far.exit, {}), true);
  assert.equal(choosePortal([far, room], {}), far, "no preference keeps the first candidate");
  assert.equal(choosePortal([], PREF), undefined);
});

test("portal_candidates_lists_both_sides", () => {
  const candidates = portalCandidates(ROOM_DOOR);
  assert.deepEqual(candidates.map((candidate) => candidate.fromPlace).sort(), ["hall-a", "room-a-1-5-8-9"]);
});
