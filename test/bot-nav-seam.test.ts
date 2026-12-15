// Task 335 — the R1 typed failure vocabulary and the `NAV fail` line the gym
// parses. `failureLine` is the seam's one constructor for the typed reason; a
// hard failure logs this exact shape and reports it as data, not as a branch.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  failureLine,
  type NavFailureReason,
} from "../packages/bot-client/src/nav/failures.ts";

const REASONS: NavFailureReason[] = [
  "no-path",
  "blocked",
  "busy",
  "timeout",
  "door-shut",
  "token-timeout",
];

test("bot_nav_seam_failureLine_formats_every_typed_reason", () => {
  for (const reason of REASONS) {
    assert.equal(
      failureLine(18, "door-1", { reason }),
      `NAV fail seat=18 door=door-1 reason=${reason}`,
    );
  }
  assert.equal(failureLine(undefined, "door-1", { reason: "busy" }), "NAV fail seat=? door=door-1 reason=busy");
  assert.equal(
    failureLine(19, "door-1", { reason: "busy", detail: "slot" }),
    "NAV fail seat=19 door=door-1 reason=busy phase=slot",
  );
});

test("bot_nav_seam_failureLine_is_the_gym_typed_failure_line", () => {
  for (const reason of REASONS) {
    const line = failureLine(18, "door-1", { reason, detail: "slot" });
    assert.match(line, /^NAV fail seat=18 door=door-1 reason=[a-z-]+ phase=slot$/);
    // The gym's counter: line.startsWith("NAV fail ") then /reason=([a-z-]+)/.
    assert.ok(line.startsWith("NAV fail "));
    assert.equal(/reason=([a-z-]+)/.exec(line)?.[1], reason);
  }
});
