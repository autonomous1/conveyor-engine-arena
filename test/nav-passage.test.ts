import assert from "node:assert/strict";
import test from "node:test";
import { doorPassage } from "../dist/shared/nav/follow.js";
import { capsuleOverlapsAabb } from "../dist/shared/pickups.js";
import { portalGap } from "../packages/bot-client/src/brain.ts";
import type { ScenePortal } from "../dist/shared/scene-graph.js";

/** The hall leaf: two 0.2 m frames, 1.073 m gap. */
const GAP = 1.073;
const HEIGHT = 1.8;
const FRAMES = [
  { minX: 4.8, maxX: 5, minZ: 0, maxZ: 2 - GAP / 2, minY: 0, maxY: 2.1 },
  { minX: 4.8, maxX: 5, minZ: 2 + GAP / 2, maxZ: 4, minY: 0, maxY: 2.1 },
];
/** The crossing line through the leaf, from the near landing to the far one. */
const PORTAL = {
  kind: "door",
  width: GAP,
  at: { a: [4.3, 0, 2], b: [5.7, 0, 2] },
} as unknown as ScenePortal;

const FRAMES_1070 = [
  { ...FRAMES[0]!, maxZ: 2 - 1.070 / 2 },
  { ...FRAMES[1]!, minZ: 2 + 1.070 / 2 },
];

test("portalGap_returns_the_wall_gap_not_the_width", () => {
  assert.ok(Math.abs(portalGap(FRAMES, PORTAL, { x: 4.9, z: 2 }) - 1.073) < 1e-9);
  assert.ok(Math.abs(portalGap(FRAMES_1070, PORTAL, { x: 4.9, z: 2 }) - 1.070) < 1e-9);
  const gap = portalGap(FRAMES_1070, PORTAL, { x: 4.9, z: 2 });
  assert.ok(Math.abs(doorPassage(PORTAL, 0.40, gap)!.halfWidth - 0.130) < 1e-9);
  assert.ok(Math.abs(doorPassage(PORTAL, 0.45, 1.070)!.halfWidth - 0.080) < 1e-9);
  assert.equal(doorPassage(PORTAL, 0.45, 0.91), undefined);
  assert.ok(Math.abs(doorPassage(PORTAL, 0.45, 1.073)!.halfWidth - 0.0815) < 1e-9);
});

test("doorPassage_at_30deg_is_capsule_clear_at_the_live_half", () => {
  const angle = Math.PI / 6;
  const p40 = doorPassage(PORTAL, 0.40, 1.070);
  assert.ok(p40);
  const lat40 = { x: 4.9 - Math.sin(angle) * p40.halfWidth, z: 2 + Math.cos(angle) * p40.halfWidth };
  assert.equal(capsuleOverlapsAabb(lat40.x, 0, lat40.z, 0.40, HEIGHT, FRAMES[1]!), false);
  const p45 = doorPassage(PORTAL, 0.45, 1.070);
  assert.ok(p45);
  const lat45 = { x: 4.9 - Math.sin(angle) * p45.halfWidth, z: 2 + Math.cos(angle) * p45.halfWidth };
  assert.equal(capsuleOverlapsAabb(lat45.x, 0, lat45.z, 0.45, HEIGHT, FRAMES[1]!), false);
});
