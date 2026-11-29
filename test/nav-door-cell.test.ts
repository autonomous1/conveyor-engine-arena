import assert from "node:assert/strict";
import test from "node:test";
import { buildGrid, findLocalPath } from "../dist/shared/nav/grid.js";
import { capsuleOverlapsAabb } from "../dist/shared/pickups.js";

const RADIUS = 0.45;
const HEIGHT = 1.8;
/** The narrowest leaf on the map (1.0472 m). */
const GAP = 1.0472;
const AREA = { minX: 0, minZ: 0, maxX: 10, maxZ: 4 };
const FRAMES = [
  { minX: 4.8, maxX: 5, minZ: 0, maxZ: 2 - GAP / 2, minY: 0, maxY: 2.1 },
  { minX: 4.8, maxX: 5, minZ: 2 + GAP / 2, maxZ: 4, minY: 0, maxY: 2.1 },
];
const FROM = { x: 3.5, z: 2 };
const TO = { x: 6.5, z: 2 };
const SHIFTS = [0, 0.05, 0.1, 0.15, 0.2];

function sweep(cell: number, shift: number) {
  const grid = buildGrid(
    { ...AREA, minX: AREA.minX + shift, maxX: AREA.maxX + shift },
    FRAMES,
    { cell, radius: RADIUS, height: HEIGHT, baseY: 0 },
  );
  return findLocalPath(grid, FROM, TO);
}

test("the 1.0472 m leaf is free at 0.1 m and alignment-dependent at 0.25 m", () => {
  // r=0.45 leaves a 0.1472 m strip between the inflated frames. A 0.1 m grid
  // always puts a free cell centre in it; a 0.25 m grid can miss the strip
  // entirely, which is the 251 narrowest-door alignment lottery.
  for (const shift of SHIFTS) {
    const path = sweep(0.1, shift);
    assert.ok(path, `cell=0.1 shift=${shift}: no path`);
    for (const [x, y, z] of path) {
      for (const frame of FRAMES) {
        assert.equal(
          capsuleOverlapsAabb(x, y, z, RADIUS, HEIGHT, frame),
          false,
          `cell=0.1 shift=${shift}: path point ${x.toFixed(2)},${z.toFixed(2)} overlaps a frame`,
        );
      }
    }
  }
  const missing = SHIFTS.filter((shift) => sweep(0.25, shift) === undefined);
  assert.ok(missing.length > 0, "cell=0.25 found a path for every origin shift");
});
