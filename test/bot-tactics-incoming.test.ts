// Task 372 — the T0 incoming fact and the doctrine/attack parity (the 314 POC
// fixture): the world's laser ring/incoming, the observeCombat incoming/underFire
// vars, doctrine.tactics (the defaults + the team variants) and the attack clock/
// tunables source checks.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { LASER_MS } from "../src/shared/hitscan.ts";
import { DEFAULT_DOCTRINE, loadBrain, observeCombat } from "../packages/bot-client/src/brain-json.ts";
import { createBotWorld, type Incoming, type LaserPose } from "../packages/bot-client/src/world.ts";
import type { BotSession } from "../packages/bot-client/src/connection.ts";

function incomingWorld(team: "a" | "b"): { world: ReturnType<typeof createBotWorld>; now: number } {
  const world = createBotWorld({ pawnRadius: 0.4, pawnHeight: 1.6 });
  world.applyPlayers([1, 2], [{ id: 1, team: "a" }, { id: 2, team }]);
  world.noteOwned(1);
  world.applySnapshot({
    spawns: [
      { entity: 1, view: { position: { x: 0, y: 0, z: 0 }, rotation: { y: 0, w: 1 } } },
      { entity: 2, view: { position: { x: 5, y: 0, z: 0 }, rotation: { y: 0, w: 1 } } },
    ],
  });
  return { world, now: 10_000 };
}

const laser = (until: number, toX = 0): LaserPose => ({
  shooter: 2,
  from: { x: 5, y: 1.6, z: 0 },
  to: { x: toX, y: 1.6, z: 0 },
  until,
});

test("tactics_incoming_laser_fact", () => {
  const hitWorld = incomingWorld("b");
  hitWorld.world.applyLaser(laser(hitWorld.now + LASER_MS));
  const hit = hitWorld.world.incoming(hitWorld.now);
  assert.equal(hit?.shooter, 2);
  assert.equal(hit?.ageMs, 0);

  const oldWorld = incomingWorld("b");
  oldWorld.world.applyLaser(laser(oldWorld.now + LASER_MS - 1_000));
  assert.equal(oldWorld.world.incoming(oldWorld.now)?.ageMs, 1_000);

  const tooOldWorld = incomingWorld("b");
  tooOldWorld.world.applyLaser(laser(tooOldWorld.now + LASER_MS - 2_000));
  assert.equal(tooOldWorld.world.incoming(tooOldWorld.now), undefined);

  const farWorld = incomingWorld("b");
  farWorld.world.applyLaser(laser(farWorld.now + LASER_MS, 3));
  assert.equal(farWorld.world.incoming(farWorld.now), undefined);

  const teamWorld = incomingWorld("a");
  teamWorld.world.applyLaser(laser(teamWorld.now + LASER_MS));
  assert.equal(teamWorld.world.incoming(teamWorld.now), undefined);
});

test("tactics_observeCombat_incoming_and_underFire", () => {
  const sessionWith = (incoming: Incoming | undefined): BotSession => ({
    world: {
      self: () => ({ id: 1, x: 0, y: 0, z: 0, yaw: 0 }),
      others: () => [],
      playerIds: () => new Set(),
      health: () => ({ hp: 100, dead: false }),
      healthOf: () => ({ hp: 100, dead: false }),
      aabbs: [],
      pickups: () => [],
      spatialDag: () => undefined,
      sceneGraph: () => undefined,
      pickupPlacements: () => [],
      placeOf: () => ({ id: "a", kind: "room" }),
      weapon: () => "",
      ammo: () => 0,
      doors: () => [],
      door: () => undefined,
      incoming: () => incoming,
    },
  } as unknown as BotSession);
  const bullet: Incoming = {
    shooter: 2,
    ageMs: 0,
    from: { x: 5, y: 1.6, z: 0 },
    to: { x: 0, y: 1.6, z: 0 },
  };
  const withIncoming = observeCombat(sessionWith(bullet), { hp: 100, at: 0 }, 2_000, {});
  assert.equal(withIncoming.vars.incoming, true);
  assert.equal(withIncoming.vars.underFire, true);
  const noIncoming = observeCombat(sessionWith(undefined), { hp: 100, at: 0 }, 2_000, {});
  assert.equal(noIncoming.vars.incoming, false);
  assert.equal(noIncoming.vars.underFire, false);
  const recentHit = observeCombat(sessionWith(undefined), { hp: 100, at: 0 }, 1_000, {});
  assert.equal(recentHit.vars.underFire, true);
});

test("tactics_doctrine_defaults_and_teams", () => {
  assert.equal(DEFAULT_DOCTRINE.tactics.overwatchLosM, 20);
  assert.equal(DEFAULT_DOCTRINE.tactics.suppressSeconds, 4);
  assert.equal(DEFAULT_DOCTRINE.tactics.sectorCount, 4);
  const teamA = loadBrain("brains/team-a.json").doctrine.tactics;
  const teamB = loadBrain("brains/team-b.json").doctrine.tactics;
  assert.equal(teamA.flankWeight, 1.4);
  assert.equal(teamB.flankWeight, 0.8);
  assert.notEqual(teamA.flankWeight, teamB.flankWeight);
});

test("tactics_attack_clock_and_tunables", () => {
  const steps = readFileSync(new URL("../packages/bot-client/src/brain/steps.ts", import.meta.url), "utf8");
  const brain = readFileSync(new URL("../packages/bot-client/src/brain.ts", import.meta.url), "utf8");
  assert.match(steps, /now: clock/, "the attack clock is not the run clock");
  assert.match(steps, /await delay\(1000 \/ INPUT_HZ\)/, "the attack tick is not the fixed INPUT_HZ");
  assert.match(steps, /D\.tactics\.nextFireMs/);
  assert.match(steps, /D\.tactics\.hurtWindowMs/);
  assert.match(brain, /INCOMING at=/);
});
