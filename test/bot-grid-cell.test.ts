import assert from "node:assert/strict";
import test from "node:test";
import { FOLLOWER_GRID_CELL } from "../packages/bot-client/src/brain.ts";

test("the follower grid is built at 0.1 m", () => {
  assert.equal(FOLLOWER_GRID_CELL, 0.1);
});
