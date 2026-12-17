// Task 355 — the R3 typed step runtime. Mirrors the POC's `--runtime-check`
// cases (`packages/bot-client/tests/nav-gym.ts`): the keep/cancel/committed
// resolve, the shared failed/stuck one-retry, the persistent exhausted entry,
// the suppression, the abort/done lifecycle and the alternative action choice.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createStepRuntime, type Step } from "../packages/bot-client/src/brain/runtime.ts";
import type { Running } from "../packages/bot-client/src/nav/types.ts";

function mkStep(id: string, kind: string, arg: string, aborts?: string[]): Running {
  return {
    id,
    kind,
    arg,
    moving: true,
    started: 0,
    tick: () => "running",
    onAbort: () => {
      aborts?.push(id);
    },
  };
}

function make(log: string[]) {
  return createStepRuntime({ log: (line) => { log.push(line); } });
}

const stepLines = (lines: readonly string[], prefix: string): string =>
  lines.filter((line) => line.startsWith(prefix)).join(" | ") || "-";

test("same_target_kept", () => {
  // POC case: same-target-kept.
  const lines: string[] = [];
  const rt = make(lines);
  let creates = 0;
  const id = "standAt:point:1,0,1";
  const create = (): Running => { creates += 1; return mkStep(id, "standAt", "point:1,0,1"); };
  const first = rt.resolve({ id, kind: "standAt", arg: "point:1,0,1", reason: "initial", create });
  const second = rt.resolve({ id, kind: "standAt", arg: "point:1,0,1", reason: "safety", create });
  assert.equal(first.status, "created");
  assert.equal(second.status, "kept");
  assert.equal(second.status === "kept" ? second.step : undefined, first.status === "created" ? first.step : undefined);
  assert.equal(creates, 1);
  assert.ok(lines.some((line) => line.startsWith("STEP keep")), stepLines(lines, "STEP keep"));
});

test("target_change_cancelled", () => {
  // POC case: target-change-cancelled.
  const lines: string[] = [];
  const aborts: string[] = [];
  const rt = make(lines);
  rt.resolve({ id: "standAt:point:1,0,1", kind: "standAt", arg: "point:1,0,1", reason: "initial", create: () => mkStep("standAt:point:1,0,1", "standAt", "point:1,0,1", aborts) });
  const moved = rt.resolve({ id: "seekHealth:crate-a", kind: "seekHealth", arg: "crate-a", reason: "safety", create: () => mkStep("seekHealth:crate-a", "seekHealth", "crate-a", aborts) });
  assert.equal(moved.status, "created");
  assert.ok(aborts.includes("standAt:point:1,0,1"));
  assert.ok(lines.some((line) => line.includes("STEP abort") && line.includes("reason=target")), stepLines(lines, "STEP abort"));
});

test("committed_protected", () => {
  // POC case: committed-protected.
  const lines: string[] = [];
  const aborts: string[] = [];
  let creates = 0;
  const rt = make(lines);
  const cp = rt.resolve({ id: "crossPortal:door:outside", kind: "crossPortal", arg: "door:outside", reason: "initial", create: () => { creates += 1; return mkStep("crossPortal:door:outside", "crossPortal", "door:outside", aborts); } });
  const kept: string[] = [];
  for (const reason of ["safety", "threat", "door", "pickup"]) {
    const k = rt.resolve({ id: "seekHealth:crate-a", kind: "seekHealth", arg: "crate-a", reason, create: () => mkStep("seekHealth:crate-a", "seekHealth", "crate-a", aborts) });
    if (k.status === "kept" && cp.status === "created" && k.step === cp.step) kept.push(reason);
  }
  assert.equal(cp.status, "created");
  assert.deepEqual(kept, ["safety", "threat", "door", "pickup"]);
  assert.equal(aborts.length, 0);
  assert.equal(creates, 1);
});

test("committed_abort_hook", () => {
  // POC case: committed-abort-hook.
  const lines: string[] = [];
  const aborts: string[] = [];
  const rt = make(lines);
  rt.resolve({ id: "crossPortal:door:outside", kind: "crossPortal", arg: "door:outside", reason: "initial", create: () => mkStep("crossPortal:door:outside", "crossPortal", "door:outside", aborts) });
  const goal = rt.resolve({ id: "goTo:outside", kind: "goTo", arg: "outside", reason: "plan", create: () => mkStep("goTo:outside", "goTo", "outside", aborts) });
  assert.equal(goal.status, "created");
  assert.ok(aborts.includes("crossPortal:door:outside"));
  assert.ok(lines.some((line) => line.includes("STEP abort") && line.includes("reason=committed")), stepLines(lines, "STEP abort"));
});

test("one_retry", () => {
  // POC case: one-retry.
  const lines: string[] = [];
  const rt = make(lines);
  let creates = 0;
  const id = "goTo:placeA";
  const create = (): Running => { creates += 1; return mkStep(id, "goTo", "placeA"); };
  const first = rt.resolve({ id, kind: "goTo", arg: "placeA", reason: "initial", create });
  const r1 = first.status === "created" ? rt.failed(first.step) : "none";
  const retried = rt.resolve({ id, kind: "goTo", arg: "placeA", reason: "failed", create });
  const r2 = retried.status === "created" ? rt.failed(retried.step) : "none";
  const refused = rt.resolve({ id, kind: "goTo", arg: "placeA", reason: "failed", create });
  const other = rt.resolve({ id: "goTo:placeB", kind: "goTo", arg: "placeB", reason: "failed", create: () => mkStep("goTo:placeB", "goTo", "placeB") });
  assert.equal(r1, "retry");
  assert.equal(retried.status, "created");
  assert.equal(retried.status === "created" ? retried.retried : undefined, true);
  assert.equal(r2, "exhausted");
  assert.equal(refused.status, "exhausted");
  assert.equal(other.status, "created");
  assert.equal(creates, 2);
});

test("abort_hook", () => {
  // POC case: abort-hook.
  const lines: string[] = [];
  const aborts: string[] = [];
  const rt = make(lines);
  rt.resolve({ id: "crossPortal:door:outside", kind: "crossPortal", arg: "door:outside", reason: "initial", create: () => mkStep("crossPortal:door:outside", "crossPortal", "door:outside", aborts) });
  rt.abort("mission-end");
  assert.ok(aborts.includes("crossPortal:door:outside"));
  assert.ok(lines.some((line) => line.includes("STEP abort") && line.includes("reason=mission-end")), stepLines(lines, "STEP abort"));
});

test("done_frees_entry", () => {
  // POC case: done-frees-entry.
  const lines: string[] = [];
  const rt = make(lines);
  let creates = 0;
  const id = "goTo:placeA";
  const create = (): Running => { creates += 1; return mkStep(id, "goTo", "placeA"); };
  const first = rt.resolve({ id, kind: "goTo", arg: "placeA", reason: "initial", create });
  if (first.status === "created") rt.done(first.step);
  const again = rt.resolve({ id, kind: "goTo", arg: "placeA", reason: "safety", create });
  assert.equal(again.status, "created");
  assert.equal(creates, 2);
});

test("stuck_one_retry", () => {
  // POC case: stuck-one-retry.
  const lines: string[] = [];
  const rt = make(lines);
  let creates = 0;
  const id = "goTo:placeA";
  const create = (): Running => { creates += 1; return mkStep(id, "goTo", "placeA"); };
  const first = rt.resolve({ id, kind: "goTo", arg: "placeA", reason: "initial", create });
  const r1 = first.status === "created" ? rt.stuck(first.step) : "none";
  const retried = rt.resolve({ id, kind: "goTo", arg: "placeA", reason: "stuck", create });
  const r2 = retried.status === "created" ? rt.stuck(retried.step) : "none";
  const refused = rt.resolve({ id, kind: "goTo", arg: "placeA", reason: "stuck", create });
  assert.equal(r1, "retry");
  assert.equal(retried.status, "created");
  assert.equal(retried.status === "created" ? retried.retried : undefined, true);
  assert.equal(r2, "exhausted");
  assert.equal(refused.status, "exhausted");
  assert.equal(creates, 2);
});

test("stuck_shares_failed_budget", () => {
  // POC case: stuck-shares-failed-budget.
  const lines: string[] = [];
  const rt = make(lines);
  let creates = 0;
  const id = "goTo:placeA";
  const create = (): Running => { creates += 1; return mkStep(id, "goTo", "placeA"); };
  const first = rt.resolve({ id, kind: "goTo", arg: "placeA", reason: "initial", create });
  const r1 = first.status === "created" ? rt.failed(first.step) : "none";
  const retried = rt.resolve({ id, kind: "goTo", arg: "placeA", reason: "failed", create });
  const r2 = retried.status === "created" ? rt.stuck(retried.step) : "none";
  assert.equal(r1, "retry");
  assert.equal(retried.status, "created");
  assert.equal(r2, "exhausted");
  assert.equal(creates, 2);
});

test("committed_suppressed", () => {
  // POC case: committed-suppressed.
  const lines: string[] = [];
  const aborts: string[] = [];
  const rt = make(lines);
  const cp = rt.resolve({ id: "crossPortal:door:outside", kind: "crossPortal", arg: "door:outside", reason: "initial", create: () => mkStep("crossPortal:door:outside", "crossPortal", "door:outside", aborts) });
  const held: string[] = [];
  for (const reason of ["safety", "threat", "door", "pickup"]) {
    if (rt.suppress(reason)) held.push(reason);
  }
  const nonProtected = rt.suppress("plan");
  const rt2 = make([]);
  rt2.resolve({ id: "standAt:point:1,0,1", kind: "standAt", arg: "point:1,0,1", reason: "initial", create: () => mkStep("standAt:point:1,0,1", "standAt", "point:1,0,1") });
  const nonCrossing = rt2.suppress("safety");
  assert.equal(cp.status, "created");
  assert.deepEqual(held, ["safety", "threat", "door", "pickup"]);
  assert.equal(nonProtected, false);
  assert.equal(nonCrossing, false);
  assert.equal(aborts.length, 0);
  assert.ok(lines.some((line) => line.includes("STEP hold") && line.includes("reason=safety") && line.includes("committed=1")), stepLines(lines, "STEP hold"));
});

test("alternative_choice", () => {
  // POC case: alternative-choice. The primary exhausts its one retry, the
  // distinct alternative is created, and the exhausted primary persists.
  const lines: string[] = [];
  const rt = make(lines);
  let creates = 0;
  const firstId = "standAt:point:1,0,1";
  const altId = "standAlt:point:1,0,1";
  const createFirst = (): Running => { creates += 1; return mkStep(firstId, "standAt", "point:1,0,1"); };
  const createAlt = (): Running => { creates += 1; return mkStep(altId, "standAlt", "point:1,0,1"); };
  const a1 = rt.resolve({ id: firstId, kind: "standAt", arg: "point:1,0,1", reason: "initial", create: createFirst });
  if (a1.status === "created") rt.failed(a1.step);
  const a2 = rt.resolve({ id: firstId, kind: "standAt", arg: "point:1,0,1", reason: "failed", create: createFirst });
  if (a2.status === "created") rt.failed(a2.step);
  const a3 = rt.resolve({ id: firstId, kind: "standAt", arg: "point:1,0,1", reason: "failed", create: createFirst });
  const alt = rt.resolve({ id: altId, kind: "standAlt", arg: "point:1,0,1", reason: "exhausted", create: createAlt });
  const a4 = rt.resolve({ id: firstId, kind: "standAt", arg: "point:1,0,1", reason: "exhausted", create: createFirst });
  assert.equal(a3.status, "exhausted");
  assert.equal(alt.status, "created");
  assert.equal(a4.status, "exhausted");
  assert.equal(creates, 3);
  assert.ok(lines.some((line) => line.includes("STEP refuse") && line.includes(`id=${firstId}`)), stepLines(lines, "STEP refuse"));
});

// Keep the type import exercised: the runtime's Step is Running plus `committed`.
const typedStep: Step | undefined = undefined;
void typedStep;
