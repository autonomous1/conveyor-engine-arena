import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { DEFAULT_DOCTRINE, loadBrain } from "../packages/bot-client/src/brain-json.ts";
import type { BotSession } from "../packages/bot-client/src/connection.ts";
import { bakedRegions, planPointDag, standFree } from "../packages/bot-client/src/nav/move.ts";
import { openOnlyGate } from "../packages/bot-client/src/nav/wander.ts";
import { createBotWorld } from "../packages/bot-client/src/world.ts";
import { loadInstalledGame } from "../src/server/load-game.ts";
import { nodeGameFiles } from "../src/server/game-files-node.ts";
import { loadArena } from "../src/server/world-loader.ts";
import { placeAt } from "../src/shared/scene-graph.ts";
import { findRegionPath, overlayShutDoors, planRadius, regionsOf, WALK_CLEARANCE_M, type BakedRegionsFile } from "../src/shared/nav/regions.ts";
import { pullString } from "../src/shared/nav/funnel.ts";

/**
 * 519 — the shared 488 outside region graph at the plan clearance.
 *
 * Fail-first: the base `web/game/regions.json` is baked at the pawn radius (0.4),
 * not the plan radius (0.46), and its outside graph cuts the open building halls.
 * The 518 probe's 9 outside cases measure the same data gap. The operator/model
 * re-bakes the regions at the plan clearance/outside-only before this suite goes
 * green (the data/serve split).
 */

const TARGETS = [
  { name: "8npc-target-seat3", from: { x: -19.36, y: 0, z: -1.53 }, to: { x: -61.08, y: 0, z: 47.22 } },
  { name: "8npc-target-seat7", from: { x: 22.81, y: 0, z: 1.80 }, to: { x: -38.96, y: 0, z: 46.24 } },
  { name: "8npc-target-seat5", from: { x: 23.06, y: 0, z: -2.12 }, to: { x: -39.73, y: 0, z: 10.14 } },
  { name: "8npc-target-seat4", from: { x: -19.87, y: 0, z: 1.84 }, to: { x: -31.56, y: 0, z: -7.89 } },
  { name: "8npc-target-seat1", from: { x: -19.10, y: 0, z: -5.45 }, to: { x: 26.10, y: 0, z: -0.65 } },
  { name: "8npc-target-seat8", from: { x: 22.30, y: 0, z: 5.16 }, to: { x: 4.97, y: 0, z: 11.49 } },
  { name: "8npc-target-seat2", from: { x: -20.07, y: 0, z: 5.21 }, to: { x: 36.91, y: 0, z: 27.32 } },
  { name: "8npc-target-seat6", from: { x: 22.10, y: 0, z: 8.54 }, to: { x: 22.86, y: 0, z: 10.59 } },
  { name: "arm-reload-pawn12", from: { x: -20.82, y: 0, z: 28.19 }, to: { x: -52.87, y: 0, z: 16.35 } },
];

test("nav_outside_clearance_walk_clearance_matches_the_doctrine", () => {
  // The shared plan-clearance constant mirrors the bot doctrine's default
  // `movement.walkClearanceM`; the host compares the bake against it.
  assert.equal(WALK_CLEARANCE_M, DEFAULT_DOCTRINE.movement.walkClearanceM);
  assert.equal(planRadius(0.4), 0.46);
});

test("nav_outside_clearance_bake_radius_is_the_plan_clearance", { timeout: 120_000 }, () => {
  const loaded = loadArena();
  assert.ok(loaded.regions);
  // Fail-first on the base 0.4 bake; the operator/model re-bake is 0.46.
  assert.equal(loaded.regions.radius, planRadius(loaded.view.pawnRadius));
});

test("nav_outside_clearance_host_accepts_the_bake", { timeout: 120_000 }, () => {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
  try {
    loadInstalledGame(nodeGameFiles());
  } finally {
    console.warn = original;
  }
  // The 519 host compares the baked radius with the plan radius and reports
  // the walk clearance; the base 0.4 bake is the fail-first warning.
  assert.deepEqual(warnings.filter((line) => line.startsWith("scene.regions:")), []);
});

test("nav_outside_clearance_518_cases_stay_outside_and_clear", { timeout: 120_000 }, () => {
  const arena = loadArena();
  const view = arena.view;
  const world = createBotWorld(view);
  const raw = JSON.parse(readFileSync("web/game/scene-graph.json", "utf8"));
  assert.equal(world.loadSceneGraph(raw), undefined);
  assert.ok(arena.regions);
  assert.equal(world.loadRegions(arena.regions), undefined);
  const graph = world.sceneGraph();
  assert.ok(graph);
  const doctrine = loadBrain("brains/npc-default.json").doctrine;
  const clearM = doctrine.movement.walkClearanceM;
  const plan = world.pawnRadius + clearM;
  const doors = view.doors.map((door) => ({ id: door.id, open: true, locked: false }));
  world.applyWelcome({
    pickups: view.pickups?.map((item) => item.id) ?? [],
    doors,
    elevators: (view.elevators ?? []).map((cab) => ({ id: cab.id, y: 0, doorsOpen: false, stop: 0 })),
    players: [],
    weapon: "",
    ammo: 0,
    keys: [],
    role: "qa",
  } as unknown as Parameters<typeof world.applyWelcome>[0]);
  world.noteOwned(9);
  world.applySnapshot({
    spawns: [{ entity: 9, view: { position: { x: 0, y: 0, z: 0 }, rotation: { y: 0, w: 1 }, render: { type: "pawn" } } }],
  });
  const session = { world } as unknown as BotSession;
  const file = bakedRegions(session) as BakedRegionsFile;
  assert.equal(file.radius, plan, "the baked radius is the plan clearance");
  const outside = regionsOf(file, "outside");
  assert.ok(outside);
  const currentOutside = overlayShutDoors(outside, view.doors, new Set<string>());
  const gate = openOnlyGate(session);

  const sample = (x: number, y: number, z: number): { hall: boolean; blocked: boolean } => ({
    hall: placeAt(graph, x, y, z).id !== "outside",
    blocked: !standFree(session, x, z, y, clearM),
  });
  const failures: string[] = [];
  for (const item of TARGETS) {
    const result = planPointDag(session, graph, item.from, item.to, gate, { clearance: clearM });
    if (!result.ok) {
      failures.push(`${item.name}: ${result.reason}`);
      continue;
    }
    const points = result.points.map((point) => [point[0], point[1], point[2]] as [number, number, number]);
    let hall = 0;
    let blocked = 0;
    for (let i = 0; i < points.length; i += 1) {
      const p = points[i]!;
      const at = sample(p[0], p[1], p[2]);
      if (at.hall) hall += 1;
      if (at.blocked) blocked += 1;
      if (i === 0) continue;
      const q = points[i - 1]!;
      const distance = Math.hypot(p[0] - q[0], p[2] - q[2]);
      const n = Math.max(1, Math.ceil(distance / 0.1));
      for (let k = 1; k < n; k += 1) {
        const t = k / n;
        const s = sample(q[0] + (p[0] - q[0]) * t, q[1] + (p[1] - q[1]) * t, q[2] + (p[2] - q[2]) * t);
        if (s.hall) hall += 1;
        if (s.blocked) blocked += 1;
      }
    }
    if (hall > 0 || blocked > 0) failures.push(`${item.name}: hall=${hall} blocked=${blocked}`);
  }
  // The 518 probe's currentSafe=9: every case is outside and clear at the plan
  // radius, points and 0.1 m segments.
  assert.deepEqual(failures, []);
  // The outside graph itself must be outside-only: no path through a hall.
  assert.ok(currentOutside.regions.length > 0);
  const hall = findRegionPath(currentOutside, [-19.36, 0, -1.53], [-61.08, 0, 47.22]);
  if (hall) {
    const points = pullString(hall, undefined);
    assert.equal(points.some((point) => placeAt(graph, point[0], point[1], point[2]).id !== "outside"), false);
  }
});
