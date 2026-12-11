/**
 * 327 fixture — the in-process portal queue (the token).
 *
 * The prototype's contract: one granted bot per door, FIFO by arrival within a
 * priority, a release grants the next head immediately, a TTL frees a lost
 * holder, and a duplicate request is idempotent.
 *
 * Run (offline, no host, no build):
 *   BOT_CLIENT_TREE=proto node --import ./scripts/probe-register.mjs \
 *     packages/bot-client/tests/portal-queue.ts
 */
import assert from "node:assert/strict";
import { PortalQueue } from "../proto/portal-queue.ts";

const DOOR = "door-1";

let pass = 0;
let fail = 0;
function check(name: string, run: () => void): void {
  try {
    run();
    pass += 1;
    console.log(`ok   ${name}`);
  } catch (err) {
    fail += 1;
    console.log(`FAIL ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

check("the idle door grants the first request immediately", () => {
  const q = new PortalQueue();
  const a = q.request(DOOR, 1, 0, 1_000);
  assert.deepEqual(a, { index: 0, granted: true });
  assert.equal(q.granted(DOOR, 1), true);
});

check("a second bot waits; only one is ever granted", () => {
  const q = new PortalQueue();
  q.request(DOOR, 1, 0, 1_000);
  const b = q.request(DOOR, 2, 0, 1_001);
  assert.equal(b.index, 1);
  assert.equal(b.granted, false);
  assert.equal(q.granted(DOOR, 2), false);
  assert.deepEqual(q.status(DOOR), { active: 1, waiting: [1, 2] });
});

check("release grants the next head in arrival order", () => {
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

check("priority exceptions jump the arrival order (not the active holder)", () => {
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

check("a duplicate request is idempotent", () => {
  const q = new PortalQueue();
  q.request(DOOR, 1, 0, 1_000);
  q.request(DOOR, 2, 0, 1_001);
  const again = q.request(DOOR, 2, 0, 1_002);
  assert.equal(again.index, 1);
  assert.equal(q.status(DOOR).waiting.length, 2);
});

check("the TTL frees a holder that stopped touching the token", () => {
  const q = new PortalQueue();
  q.request(DOOR, 1, 0, 1_000);
  q.request(DOOR, 2, 0, 1_001);
  q.expire(30_999, 30_000); // 1 is still within the TTL
  assert.equal(q.granted(DOOR, 1), true);
  q.expire(31_001, 30_000); // now stale → 2 is granted
  assert.equal(q.granted(DOOR, 1), false);
  assert.equal(q.granted(DOOR, 2), true);
});

check("touch keeps a live holder past the TTL", () => {
  const q = new PortalQueue();
  q.request(DOOR, 1, 0, 1_000);
  q.touch(DOOR, 1, 20_000);
  q.expire(31_000, 30_000);
  assert.equal(q.granted(DOOR, 1), true);
});

check("a non-holder release is a no-op", () => {
  const q = new PortalQueue();
  q.request(DOOR, 1, 0, 1_000);
  q.request(DOOR, 2, 0, 1_001);
  q.release(DOOR, 2, 1_002);
  assert.equal(q.granted(DOOR, 1), true);
});

check("the doors are independent", () => {
  const q = new PortalQueue();
  q.request("door-a", 1, 0, 1_000);
  const b = q.request("door-b", 2, 0, 1_001);
  assert.equal(b.granted, true);
  assert.equal(q.granted("door-a", 2), false);
});

console.log(`\n327 portal-queue fixture: ${pass}/${pass + fail} PASS${fail === 0 ? "" : ` — ${fail} FAIL`}`);
process.exit(fail === 0 ? 0 : 1);
