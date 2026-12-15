// Task 335 — the 327 `PortalQueue` contract ported from the prototype fixture
// (`packages/bot-client/tests/portal-queue.ts`) into node:test. The two test
// names required by the `@invariant` tags are `portal_queue_grants_one_at_a_time`
// and `portal_queue_is_fifo_by_arrival`; every `now` is explicit, so no test
// reads the wall clock.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PortalQueue } from "../packages/bot-client/src/portal-queue.ts";

const DOOR = "door-1";

test("portal_queue_grants_the_idle_first_request", () => {
  const q = new PortalQueue();
  const a = q.request(DOOR, 1, 0, 1_000);
  assert.deepEqual(a, { index: 0, granted: true });
  assert.equal(q.granted(DOOR, 1), true);
});

test("portal_queue_grants_one_at_a_time", () => {
  const q = new PortalQueue();
  q.request(DOOR, 1, 0, 1_000);
  const b = q.request(DOOR, 2, 0, 1_001);
  assert.equal(b.index, 1);
  assert.equal(b.granted, false);
  assert.equal(q.granted(DOOR, 2), false);
  assert.deepEqual(q.status(DOOR), { active: 1, waiting: [1, 2] });
});

test("portal_queue_is_fifo_by_arrival", () => {
  const q = new PortalQueue();
  q.request(DOOR, 1, 0, 1_000);
  q.request(DOOR, 2, 0, 1_001);
  q.request(DOOR, 3, 0, 1_002);
  q.release(DOOR, 1, 1_003);
  assert.equal(q.granted(DOOR, 2), true);
  assert.equal(q.granted(DOOR, 3), false);
  q.release(DOOR, 2, 1_004);
  assert.equal(q.granted(DOOR, 3), true);
});

test("portal_queue_priority_jumps_arrival_but_not_the_holder", () => {
  const q = new PortalQueue();
  q.request(DOOR, 1, 0, 1_000);
  q.request(DOOR, 2, 0, 1_001);
  q.request(DOOR, 3, 1, 1_002); // wounded/leader/scout
  assert.equal(q.granted(DOOR, 1), true, "the active holder is not pre-empted");
  q.release(DOOR, 1, 1_003);
  assert.equal(q.granted(DOOR, 3), true, "the priority ticket is the next head");
  q.release(DOOR, 3, 1_004);
  assert.equal(q.granted(DOOR, 2), true);
});

test("portal_queue_request_is_idempotent", () => {
  const q = new PortalQueue();
  q.request(DOOR, 1, 0, 1_000);
  q.request(DOOR, 2, 0, 1_001);
  const again = q.request(DOOR, 2, 0, 1_002);
  assert.equal(again.index, 1);
  assert.equal(q.status(DOOR).waiting.length, 2);
});

test("portal_queue_ttl_frees_a_lost_holder", () => {
  const q = new PortalQueue();
  q.request(DOOR, 1, 0, 1_000);
  q.request(DOOR, 2, 0, 1_001);
  q.expire(30_999, 30_000); // 1 is still within the TTL
  assert.equal(q.granted(DOOR, 1), true);
  q.expire(31_001, 30_000); // now stale → 2 is granted
  assert.equal(q.granted(DOOR, 1), false);
  assert.equal(q.granted(DOOR, 2), true);
});

test("portal_queue_touch_keeps_a_live_holder", () => {
  const q = new PortalQueue();
  q.request(DOOR, 1, 0, 1_000);
  q.touch(DOOR, 1, 20_000);
  q.expire(31_000, 30_000);
  assert.equal(q.granted(DOOR, 1), true);
});

test("portal_queue_non_holder_release_is_noop", () => {
  const q = new PortalQueue();
  q.request(DOOR, 1, 0, 1_000);
  q.request(DOOR, 2, 0, 1_001);
  q.release(DOOR, 2, 1_002);
  assert.equal(q.granted(DOOR, 1), true);
});

test("portal_queue_doors_are_independent", () => {
  const q = new PortalQueue();
  q.request("door-a", 1, 0, 1_000);
  const b = q.request("door-b", 2, 0, 1_001);
  assert.equal(b.granted, true);
  assert.equal(q.granted("door-a", 2), false);
});
