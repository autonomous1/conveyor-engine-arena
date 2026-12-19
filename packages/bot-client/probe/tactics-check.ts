// Task 314 T0 — the fire-and-maneuver primitives fixture. Runs offline: the pure
// tactics primitives, the `incoming` laser fact through the proto world, the
// doctrine.tactics values (the defaults + the team variants) and the attack
// clock/tunables source checks. Prints TACTICS/INCOMING lines.
import { readFileSync } from "node:fs";
import { LASER_MS } from "../../../src/shared/hitscan.ts";
import { DEFAULT_DOCTRINE, loadBrain } from "../proto/brain-json.ts";
import { createBotWorld, type LaserPose } from "../proto/world.ts";
import {
  assignRoles, buddyPairs, flankScore, formationSlots, inSector, overwatchFor, sectorFor, spacingOk,
  type TacticsBox, type TacticsPawn,
} from "../proto/tactics.ts";

const mover: TacticsPawn = { id: 1, x: 0, y: 0, z: 0 };
const threat: TacticsPawn = { id: 9, x: 10, y: 0, z: 0, yaw: 0 };
const mate: TacticsPawn = { id: 2, x: 0, y: 0, z: -3, ammo: 30 };
const wall: TacticsBox = [{ minX: 4, maxX: 6, minZ: -5, maxZ: 5, minY: 0, maxY: 3 }];
const clear: TacticsBox = [];
const on = overwatchFor(mover, threat, [mate], clear, 20);
const off = overwatchFor(mover, threat, [{ ...mate, ammo: 0 }], clear, 20);
const blocked = overwatchFor(mover, threat, [mate], wall, 20);
const far = overwatchFor(mover, threat, [{ ...mate, x: 0, z: -25 }], clear, 20);
console.log(`TACTICS overwatch on=${on?.id ?? "-"} off=${off?.id ?? "-"} blocked=${blocked?.id ?? "-"} far=${far?.id ?? "-"}`);

const roles = assignRoles([mover, { ...mate }, { ...mate, id: 3 }, { ...mate, id: 4 }]);
const pairs = buddyPairs([mover, { ...mate }, { ...mate, id: 3 }, { ...mate, id: 4 }]);
console.log(`TACTICS roles ${[...roles.entries()].map(([id, role]) => `${id}:${role}`).join(",")} pairs=${pairs.map((p) => p.map((a) => a.id).join("+")).join(",")}`);

const sectors = Array.from({ length: 4 }, (_, i) => sectorFor(i, 4, 0.5));
const centers = sectors.map((c) => c.toFixed(2)).join(",");
const boundaryIn = inSector(0.55, 0.5, Math.PI / 4);
const boundaryOut = inSector(1.31, 0.5, Math.PI / 4);
console.log(`TACTICS sectors centers=${centers} in=${boundaryIn ? 1 : 0} out=${boundaryOut ? 1 : 0}`);

const wedge = formationSlots("wedge", mover, 4, 2);
const file = formationSlots("file", mover, 4, 2);
const line = formationSlots("line", mover, 4, 2);
console.log(`TACTICS formation wedge=${wedge.map((s) => `${s.x.toFixed(1)},${s.z.toFixed(1)}`).join(";")} file=${file.map((s) => `${s.x.toFixed(1)},${s.z.toFixed(1)}`).join(";")} line=${line.map((s) => `${s.x.toFixed(1)},${s.z.toFixed(1)}`).join(";")}`);

const weights = { flank: 2, spread: 1, move: 0.1, minSpacingM: 2 };
const blindSide = flankScore({ x: 10, y: 0, z: -6 }, threat, [], clear, weights, 0);
const front = flankScore({ x: 16, y: 0, z: 0 }, threat, [], clear, weights, 0);
const coverWall: TacticsBox = [{ minX: 9, maxX: 11, minZ: -4, maxZ: -2, minY: 0, maxY: 3 }];
const covered = flankScore({ x: 10, y: 0, z: -6 }, threat, [], coverWall, weights, 0);
const crowded = flankScore({ x: 10, y: 0, z: -6 }, threat, [{ id: 3, x: 10, y: 0, z: -6.5 }], clear, weights, 0);
const moved = flankScore({ x: 10, y: 0, z: -6 }, threat, [], clear, weights, 10);
console.log(`TACTICS flank blind=${blindSide.toFixed(2)} front=${front.toFixed(2)} covered=${covered.toFixed(2)} crowded=${crowded.toFixed(2)} moved=${moved.toFixed(2)} preferBlind=${blindSide > front ? 1 : 0} coverHelps=${covered > blindSide ? 1 : 0} spreadHelps=${crowded < blindSide ? 1 : 0} moveHelps=${moved < blindSide ? 1 : 0}`);
console.log(`TACTICS spacing ok=${spacingOk([{ x: 0, y: 0, z: 0 }, { x: 2.5, y: 0, z: 0 }], 2) ? 1 : 0} tight=${spacingOk([{ x: 0, y: 0, z: 0 }, { x: 1.5, y: 0, z: 0 }], 2) ? 1 : 0}`);

// The incoming fact through the proto world: the self at 0,0, the enemy shooter
// at 5,0 firing across the self; the age is derived from the frame's `until`.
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
  shooter: 2, from: { x: 5, y: 1.6, z: 0 }, to: { x: toX, y: 1.6, z: 0 }, until,
});
const hitWorld = incomingWorld("b");
hitWorld.world.applyLaser(laser(hitWorld.now + LASER_MS));
const hit = hitWorld.world.incoming(hitWorld.now);
console.log(`INCOMING hit from=${hit?.shooter ?? "-"} age=${hit ? (hit.ageMs / 1000).toFixed(2) : "-"}s`);
const oldWorld = incomingWorld("b");
oldWorld.world.applyLaser(laser(oldWorld.now + LASER_MS - 1_000));
console.log(`INCOMING oldAge age=${oldWorld.world.incoming(oldWorld.now)?.ageMs ?? "-"}ms`);
const tooOldWorld = incomingWorld("b");
tooOldWorld.world.applyLaser(laser(tooOldWorld.now + LASER_MS - 2_000));
console.log(`INCOMING tooOld=${tooOldWorld.world.incoming(tooOldWorld.now) ? 1 : 0}`);
const farWorld = incomingWorld("b");
farWorld.world.applyLaser(laser(farWorld.now + LASER_MS, 3));
console.log(`INCOMING farRay=${farWorld.world.incoming(farWorld.now) ? 1 : 0}`);
const teamWorld = incomingWorld("a");
teamWorld.world.applyLaser(laser(teamWorld.now + LASER_MS));
console.log(`INCOMING teammate=${teamWorld.world.incoming(teamWorld.now) ? 1 : 0}`);

const teamA = loadBrain("brains/team-a.json").doctrine.tactics;
const teamB = loadBrain("brains/team-b.json").doctrine.tactics;
console.log(`TACTICS doctrine defaults overwatchLosM=${DEFAULT_DOCTRINE.tactics.overwatchLosM} suppressSeconds=${DEFAULT_DOCTRINE.tactics.suppressSeconds} sectorCount=${DEFAULT_DOCTRINE.tactics.sectorCount} teamA.flank=${teamA.flankWeight} teamB.flank=${teamB.flankWeight} differ=${teamA.flankWeight !== teamB.flankWeight ? 1 : 0}`);

const steps = readFileSync(new URL("../proto/brain/steps.ts", import.meta.url), "utf8");
const brain = readFileSync(new URL("../proto/brain.ts", import.meta.url), "utf8");
console.log(`TACTICS clock now=${/now: clock/.test(steps) ? 1 : 0} inputHz=${/await delay\(1000 \/ INPUT_HZ\)/.test(steps) ? 1 : 0} tunables=${/D\.tactics\.nextFireMs/.test(steps) && /D\.tactics\.hurtWindowMs/.test(steps) ? 1 : 0} incomingLog=${/INCOMING at=/.test(brain) ? 1 : 0}`);
