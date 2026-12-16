// Task 344 — the R1c-2b fallback-deletion assertion. The 343 target test keeps
// the union/state contract; this test pins that the 344 fallback branches are
// gone from the target service, the walker and the brain.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const root = new URL("../packages/bot-client/src/", import.meta.url);
const read = (name: string): string => readFileSync(new URL(name, root), "utf8");

test("bot_nav_target_has_no_fallback_branches", () => {
  const service = read("nav/service.ts");
  for (const needle of ["queueGate", "queue-unreachable", "door reroute", "shut-near-side", "why=landing", "dewedge", "doorClaim"]) {
    assert.ok(!service.includes(needle), `service still contains the 344 fallback: ${needle}`);
  }
  const move = read("nav/move.ts");
  for (const needle of [
    "namedBest",
    "fallbackScore",
    "why=landing",
    "const cut = route.steps.findIndex",
    "the s1 stairwell door's default inward stand",
  ]) {
    assert.ok(!move.includes(needle), `move still contains the 344 fallback: ${needle}`);
  }
  const brain = read("brain.ts");
  assert.ok(!brain.includes("doorClaim"), "brain still contains the 344 host claim");
});
