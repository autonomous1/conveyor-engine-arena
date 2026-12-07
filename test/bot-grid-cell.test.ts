import assert from "node:assert/strict";
import test from "node:test";
import { APPROACH_GRID_CELL, WALK_CLEARANCE, WALK_GRID_CELL, gridFor } from "../packages/bot-client/src/brain.ts";
import type { BotSession } from "../packages/bot-client/src/connection.ts";
import type { SceneGraph } from "../src/shared/scene-graph.ts";

test("the approach and walk-leg grids use 0.1 m and 0.25 m", () => {
  assert.equal(APPROACH_GRID_CELL, 0.1);
  assert.equal(WALK_GRID_CELL, 0.25);
});

function gridSession(): BotSession {
  return {
    world: {
      // The box face at x=0.93: a cell centre at x=0.45 is 0.48 m off it, i.e.
      // beyond the 0.45 radius but inside the 0.45+0.06 margin.
      aabbs: [{ id: "wall", minX: 0.93, maxX: 2, minY: 0, maxY: 2, minZ: -1, maxZ: 1, source: "wall" }],
      doors: () => [],
      doorBody: () => undefined,
      pawnRadius: 0.45,
      pawnHeight: 1.8,
      cabs: () => [],
    },
  } as unknown as BotSession;
}

/** An empty graph is enough: navBoxes only reads the view's boxes with no source shift. */
const GRAPH = {
  formatVersion: 1,
  units: "meters",
  places: [],
  portals: [],
  placeById: new Map(),
  portalsOf: new Map(),
  shafts: [],
  skip: new Set(),
} as unknown as SceneGraph;

test("walk_clearance_widens_the_grid_radius", () => {
  const lines: string[] = [];
  const base = gridFor(gridSession(), GRAPH, [[0, 0, 0]], new Set(), 0, (line) => lines.push(line), APPROACH_GRID_CELL, 0);
  const wide = gridFor(gridSession(), GRAPH, [[0, 0, 0]], new Set(), 0, (line) => lines.push(line), APPROACH_GRID_CELL, WALK_CLEARANCE);
  assert.equal(WALK_CLEARANCE, 0.06);
  // The trace names the margin: the 281 regression check.
  assert.match(lines[0]!, /GRID cell=0\.1 .* margin=0$/);
  assert.match(lines[1]!, /GRID cell=0\.1 .* margin=0\.06$/);
  const i = Math.floor((0.45 - base.minX) / base.cell);
  const j = Math.floor((0.05 - base.minZ) / base.cell);
  const idx = j * base.w + i;
  assert.equal(base.blocked[idx], 0, "the 0.45 radius leaves the 0.48 m cell free");
  assert.equal(wide.blocked[idx], 1, "the +0.06 margin blocks the 0.48 m cell");
});
