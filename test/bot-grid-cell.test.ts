import assert from "node:assert/strict";
import test from "node:test";
import { APPROACH_GRID_CELL, WALK_GRID_CELL } from "../packages/bot-client/src/brain.ts";

test("the approach and walk-leg grids use 0.1 m and 0.25 m", () => {
  assert.equal(APPROACH_GRID_CELL, 0.1);
  assert.equal(WALK_GRID_CELL, 0.25);
});
