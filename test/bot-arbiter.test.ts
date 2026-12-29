import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(
  "data:text/javascript," +
    encodeURIComponent(`
      import { existsSync } from "node:fs";
      import { fileURLToPath } from "node:url";
      export async function resolve(specifier, context, nextResolve) {
        const parent = context.parentURL ?? "";
        if ((specifier.startsWith("./") || specifier.startsWith("../")) && specifier.endsWith(".js") && parent.includes("/src/")) {
          const ts = specifier.slice(0, -3) + ".ts";
          if (existsSync(fileURLToPath(new URL(ts, parent)))) return nextResolve(ts, context);
        }
        return nextResolve(specifier, context);
      }
    `),
);

const { createMind, judge, ESCAPE_PRIORITY, WANDER_PRIORITY, EVADE_HURT_PRIORITY, EVADE_UNDER_FIRE_PRIORITY } = await import("../src/shared/bots/arbiter.ts");

const S = 1000;
const calm = { alive: true, place: "hall", msNoProgress: 0, routeOut: { open: true, unlocked: true } };
const walled = { alive: true, place: "hall", msNoProgress: 0, routeOut: { open: false, unlocked: false } };

test("arbiter: trapped after 60 s with no route out, not before", () => {
  const mind = createMind();
  assert.equal(judge(mind, walled, 0).goal, "wander");
  const early = judge(mind, walled, 59_999);
  assert.equal(early.goal, "wander");
  assert.equal(early.priority, WANDER_PRIORITY);
  const late = judge(mind, walled, 60_000);
  assert.equal(late.goal, "escape");
  assert.equal(late.priority, ESCAPE_PRIORITY);
  assert.equal(late.respawn, false);
});

test("arbiter: 60 s of no net movement inside a building is trapped", () => {
  const mind = createMind();
  assert.equal(judge(mind, { ...calm, msNoProgress: 59_999 }, 0).goal, "wander");
  assert.equal(judge(mind, { ...calm, msNoProgress: 60_000 }, 50).goal, "escape");
});

test("arbiter: a bot outside is never trapped. Wander retries; a jammed one respawns after 180 s", () => {
  const out = { ...calm, place: "outside" };
  const mind = createMind();
  for (const stuck of [0, 60 * S, 120 * S, 179_999]) {
    const verdict = judge(mind, { ...out, msNoProgress: stuck }, stuck);
    assert.equal(verdict.goal, "wander", `${stuck} ms`);
    assert.equal(verdict.trapped, false);
    assert.equal(verdict.respawn, false);
  }
  const jammed = judge(mind, { ...out, msNoProgress: 180 * S }, 180 * S);
  assert.equal(jammed.goal, "wander", "no Escape: there is nowhere to escape to");
  assert.equal(jammed.respawn, true);
  // A no-route reading never counts outside either.
  const walledOut = createMind();
  judge(walledOut, { ...out, routeOut: { open: false, unlocked: false } }, 0);
  assert.equal(judge(walledOut, { ...out, routeOut: { open: false, unlocked: false } }, 500 * S).goal, "wander");
});

test("arbiter: the no-route timer restarts when a route opens or the place changes", () => {
  const mind = createMind();
  judge(mind, walled, 0);
  judge(mind, calm, 50 * S);
  assert.equal(judge(mind, walled, 60 * S).goal, "wander");
  assert.equal(judge(mind, walled, 119 * S).goal, "wander");
  assert.equal(judge(mind, walled, 120 * S).goal, "escape");
  const moved = createMind();
  judge(moved, walled, 0);
  judge(moved, { ...walled, place: "stairs" }, 50 * S);
  assert.equal(judge(moved, { ...walled, place: "stairs" }, 100 * S).goal, "wander");
});

test("arbiter: Escape holds through a place change or an opened door, and ends outside", () => {
  const mind = createMind();
  judge(mind, walled, 0);
  assert.equal(judge(mind, walled, 60 * S).goal, "escape");
  // No flip-flop on the way out: place changes, then the route reads open.
  assert.equal(judge(mind, { ...walled, place: "stairs" }, 61 * S).goal, "escape");
  assert.equal(judge(mind, calm, 62 * S).goal, "escape");
  assert.equal(judge(mind, { ...calm, place: "outside" }, 63 * S).goal, "wander");
  assert.equal(judge(mind, walled, 64 * S).goal, "wander");
  // Escape never latches outside: a bot that was wedged inside and arrives outside lets go at once.
  const wedged = createMind();
  judge(wedged, { ...calm, msNoProgress: 60 * S }, 0);
  assert.equal(judge(wedged, { ...calm, msNoProgress: 61 * S }, 1 * S).goal, "escape");
  assert.equal(judge(wedged, { ...calm, place: "outside", msNoProgress: 62 * S }, 2 * S).goal, "wander");
  assert.equal(judge(wedged, { ...calm, msNoProgress: 63 * S }, 3 * S).goal, "escape", "inside again and still wedged: a new Escape");
});

type HitSense = {
  alive: boolean;
  place: string;
  msNoProgress: number;
  routeOut: { open: boolean; unlocked: boolean };
  hpFrac: number;
  threatDist: number;
  threatPlace: string;
  damage?: { attacker: number | undefined; ageMs: number; seq?: number };
  damageAt?: number;
  damageSeq?: number;
  threatSeen?: boolean;
  armed?: boolean;
};

function hitSense(now: number, hitAt: number | undefined, extra: Partial<HitSense> = {}): HitSense {
  const row: HitSense = {
    ...calm,
    hpFrac: 1,
    threatDist: 25,
    threatPlace: "hall",
    threatSeen: false,
    ...extra,
  };
  if (hitAt !== undefined) {
    const seq = extra.damage?.seq;
    row.damage = { attacker: extra.damage?.attacker, ageMs: now - hitAt, ...(seq !== undefined ? { seq } : {}) };
    row.damageAt = hitAt;
    if (seq !== undefined) row.damageSeq = seq;
  }
  return row;
}

test("arbiter: a hit, another hit, then 10 s quiet is wander, evade, evade, wander", () => {
  assert.equal(EVADE_UNDER_FIRE_PRIORITY, 9.5);
  assert.equal(EVADE_HURT_PRIORITY, 8.5);
  const mind = createMind();
  const goals: string[] = [];
  const see = (now: number, hitAt: number | undefined) => {
    const verdict = judge(mind, hitSense(now, hitAt), now);
    goals.push(verdict.goal);
    return verdict;
  };
  assert.equal(see(0, undefined).goal, "wander");
  const first = see(1_000, 1_000);
  assert.equal(first.goal, "evade");
  assert.equal(first.priority, 9.5);
  assert.equal(see(1_500, 1_500).goal, "evade");
  const quiet = see(4_000, 1_500);
  assert.equal(quiet.goal, "evade");
  assert.equal(quiet.priority, 8.5);
  // Safe begins once the last hit is 5 s old. It has to hold 3 s.
  assert.equal(see(6_500, 1_500).goal, "evade");
  assert.equal(see(9_499, 1_500).goal, "evade");
  assert.equal(see(9_500, 1_500).goal, "wander");
  assert.equal(see(11_000, 1_500).goal, "wander");
  assert.equal(see(12_000, 1_500).goal, "wander");
  const changes: string[] = [];
  for (const goal of goals) {
    if (changes[changes.length - 1] !== goal) changes.push(goal);
  }
  assert.deepEqual(changes, ["wander", "evade", "wander"]);
});

test("arbiter: cool-down blocks the same damage note, and a new hit starts Evade again", () => {
  const mind = createMind();
  judge(mind, hitSense(0, 0), 0);
  judge(mind, hitSense(5_000, 0), 5_000);
  assert.equal(judge(mind, hitSense(8_000, 0), 8_000).goal, "wander");
  assert.equal(judge(mind, hitSense(9_000, 0), 9_000).goal, "wander");
  const again = judge(mind, hitSense(9_500, 9_500), 9_500);
  assert.equal(again.goal, "evade");
  assert.equal(again.priority, 9.5);
});

test("arbiter: a new seq during cool-down is a new hit even when the timestamp matches", () => {
  const mind = createMind();
  const hit = (now: number, seq: number) => judge(mind, hitSense(now, 0, { damage: { attacker: 4, ageMs: now, seq } }), now);
  hit(0, 1);
  hit(5_000, 1);
  assert.equal(hit(8_000, 1).goal, "wander");
  assert.equal(hit(8_300, 1).goal, "wander");
  assert.equal(hit(8_300, 2).goal, "evade");
});

test("arbiter: Evade does not end while the threat can see the bot, unless it is 35 m away", () => {
  const mind = createMind();
  const seen = { threatSeen: true, threatDist: 10 };
  assert.equal(judge(mind, hitSense(0, 0, seen), 0).goal, "evade");
  assert.equal(judge(mind, hitSense(10_000, 0, seen), 10_000).goal, "evade");
  assert.equal(judge(mind, hitSense(20_000, 0, seen), 20_000).goal, "evade");
  const far = { threatSeen: true, threatDist: 35 };
  assert.equal(judge(mind, hitSense(20_000, 0, far), 20_000).goal, "evade");
  assert.equal(judge(mind, hitSense(22_999, 0, far), 22_999).goal, "evade");
  assert.equal(judge(mind, hitSense(23_000, 0, far), 23_000).goal, "wander");
});

test("arbiter: becoming visible again restarts the safe hold", () => {
  const mind = createMind();
  judge(mind, hitSense(0, 0), 0);
  judge(mind, hitSense(5_000, 0), 5_000);
  judge(mind, hitSense(6_000, 0, { threatDist: 5, threatSeen: true }), 6_000);
  judge(mind, hitSense(7_000, 0), 7_000);
  assert.equal(judge(mind, hitSense(9_999, 0), 9_999).goal, "evade");
  assert.equal(judge(mind, hitSense(10_000, 0), 10_000).goal, "wander");
});

test("arbiter: Escape resumes after Evade with the same timer", () => {
  const mind = createMind();
  judge(mind, walled, 0);
  const started = judge(mind, walled, 60 * S);
  assert.equal(started.goal, "escape");
  assert.equal(started.escapeMs, 0);
  const fled = judge(mind, hitSense(70 * S, 70 * S, { ...walled, threatPlace: "other" }), 70 * S);
  assert.equal(fled.goal, "evade");
  assert.equal(fled.escapeMs, 10 * S);
  assert.equal(judge(mind, hitSense(75 * S, 70 * S, { ...walled, threatPlace: "other" }), 75 * S).goal, "evade");
  const back = judge(mind, hitSense(78 * S, 70 * S, { ...walled, threatPlace: "other" }), 78 * S);
  assert.equal(back.goal, "escape");
  assert.equal(back.escapeMs, 18 * S);
  assert.equal(back.respawn, false);
  const due = judge(mind, { ...walled }, 180 * S);
  assert.equal(due.goal, "escape");
  assert.equal(due.respawn, true);
});

test("arbiter: armed above half hp does not flee, and cornered does not either", () => {
  const armed = createMind();
  const above = judge(armed, hitSense(0, 0, { armed: true, hpFrac: 0.6, threatDist: 3 }), 0);
  assert.equal(above.goal, "wander");
  const atHalf = judge(createMind(), hitSense(0, 0, { armed: true, hpFrac: 0.5, threatDist: 3 }), 0);
  assert.equal(atHalf.goal, "evade");
  const cornered = createMind();
  cornered.cornered = true;
  assert.equal(judge(cornered, hitSense(0, 0, { threatDist: 3 }), 0).goal, "wander");
  assert.equal(cornered.cornered, true);
});

test("arbiter: death clears Evade, including a cool-down and cornered", () => {
  const mind = createMind();
  assert.equal(judge(mind, hitSense(0, 0), 0).goal, "evade");
  judge(mind, hitSense(5_000, 0), 5_000);
  assert.equal(judge(mind, hitSense(8_000, 0), 8_000).goal, "wander");
  mind.cornered = true;
  assert.equal(judge(mind, { ...calm, alive: false }, 8_500).goal, "wander");
  assert.equal(mind.cornered, undefined);
  assert.equal(mind.evadeSince, undefined);
  assert.equal(mind.evadeEndedAt, undefined);
  assert.equal(mind.coolHitAt, undefined);
  // The same note is still inside the old cool-down window. Death dropped it.
  assert.equal(judge(mind, hitSense(9_000, 0), 9_000).goal, "evade");
});

test("arbiter: respawn is due 120 s after it became trapped, and death resets it", () => {
  const mind = createMind();
  judge(mind, walled, 0);
  judge(mind, walled, 60 * S);
  assert.equal(judge(mind, walled, 179_999).respawn, false);
  const due = judge(mind, walled, 180 * S);
  assert.equal(due.goal, "escape");
  assert.equal(due.respawn, true);
  assert.equal(judge(mind, { ...walled, alive: false }, 181 * S).goal, "wander");
  assert.equal(judge(mind, walled, 182 * S).goal, "wander");
});

