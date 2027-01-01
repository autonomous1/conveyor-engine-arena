/**
 * Task 518 — the offline route/clearance spike for the DAG outside route/subgoals.
 *
 * Loads the real scene + the current baked regions (no host, no build) and
 * reproduces the 8-NPC target/no-plan and the arm/reload outside paths at the
 * current 0.4 m bake radius and the 0.46 m plan radius. It records the 488
 * region-path points/segments, the place of each point/segment sample, the
 * capsule/stand clearance at the bake/plan radius, and tests a bot-side
 * outside-only/clearance filter (the 0.06 m inset + segment-safe graph) of the
 * shared outside region graph. No AABB route/visibility is used; standFree is
 * the existing collision/clearance measurement only.
 *
 * Run: npm run probe -- --tree proto 518-outside-route-spike.ts --route-from-8npc --route-arm-reload
 */
import { readFileSync } from "node:fs";
import { createBotWorld } from "../src/world.ts";
import { loadBrain } from "../src/brain-json.ts";
import { bakedRegions, planPointDag, standFree } from "../src/nav/move.ts";
import { openOnlyGate } from "../src/nav/wander.ts";
import { loadArena } from "../../../src/server/world-loader.ts";
import { placeAt } from "../../../src/shared/scene-graph.ts";
import { findRegionPath, overlayShutDoors, regionsOf, type BakedRegionsFile, type RegionGraph } from "../../../src/shared/nav/regions.ts";
import { pullString } from "../../../src/shared/nav/funnel.ts";
import type { BotSession } from "../src/connection.ts";

const argv = process.argv.slice(2);
const want8 = argv.includes("--route-from-8npc");
const wantArm = argv.includes("--route-arm-reload") || !want8;
if (process.env.BOT_CLIENT_TREE !== "proto") {
  console.error("518 ABORT: run with --tree proto");
  process.exit(2);
}
console.log(`probe tree=${process.env.BOT_CLIENT_TREE}`);

const arena = loadArena();
const view = arena.view;
const world = createBotWorld(view);
const raw = JSON.parse(readFileSync("web/game/scene-graph.json", "utf8"));
const graphErr = world.loadSceneGraph(raw);
if (graphErr) {
  console.error(`518 ABORT: loadSceneGraph rejected: ${graphErr}`);
  process.exit(1);
}
if (!arena.regions) {
  console.error("518 ABORT: no baked regions");
  process.exit(1);
}
const regionsErr = world.loadRegions(arena.regions);
if (regionsErr) {
  console.error(`518 ABORT: loadRegions rejected: ${regionsErr}`);
  process.exit(1);
}
const graph = world.sceneGraph();
if (!graph) {
  console.error("518 ABORT: no scene graph");
  process.exit(1);
}
const doctrine = loadBrain("brains/npc-default.json").doctrine;
const clearM = doctrine.movement.walkClearanceM;
const planRadius = world.pawnRadius + clearM;
// The open-arch case: the 513 outside target path is open-only and the 516/517
// 8-NPC/arm paths cross the open building-1/2 halls. Open doors reproduce it.
const doors = view.doors.map((door) => ({ id: door.id, open: true, locked: false }));
world.applyWelcome({
  pickups: view.pickups?.map((p) => p.id) ?? [],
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
  spawns: [{
    entity: 9,
    view: { position: { x: 0, y: 0, z: 0 }, rotation: { y: 0, w: 1 }, render: { type: "pawn" } },
  }],
});
const session = { world } as unknown as BotSession;
const sceneGraph = graph;
const file = bakedRegions(session) as BakedRegionsFile;
const bakeRadius = file.radius;
const gap = planRadius - bakeRadius;
const baseOutside = regionsOf(file, "outside");
if (!baseOutside) {
  console.error("518 ABORT: no outside region graph");
  process.exit(1);
}
const shut = new Set<string>();
const currentOutside = overlayShutDoors(baseOutside, view.doors, shut);
console.log(`DATA tree=proto pawnRadius=${world.pawnRadius} bakeRadius=${bakeRadius} walkClearanceM=${clearM} planRadius=${planRadius} gap=${gap} spatialDag=${world.spatialDagHash() ?? "none"} regionFile=${file.version} outsideRegions=${currentOutside.regions.length} outsidePortals=${currentOutside.portals.length} doors=open openArch=1`);

type Pt = { x: number; y: number; z: number };
type Case = { name: string; from: Pt; to: Pt; source: string };
const TARGETS: Case[] = [
  { name: "8npc-target-seat3", from: { x: -19.36, y: 0, z: -1.53 }, to: { x: -61.08, y: 0, z: 47.22 }, source: "516 8-NPC target selection" },
  { name: "8npc-target-seat7", from: { x: 22.81, y: 0, z: 1.80 }, to: { x: -38.96, y: 0, z: 46.24 }, source: "516 8-NPC target selection" },
  { name: "8npc-target-seat5", from: { x: 23.06, y: 0, z: -2.12 }, to: { x: -39.73, y: 0, z: 10.14 }, source: "516 8-NPC target selection" },
  { name: "8npc-target-seat4", from: { x: -19.87, y: 0, z: 1.84 }, to: { x: -31.56, y: 0, z: -7.89 }, source: "516 8-NPC target selection" },
  { name: "8npc-target-seat1", from: { x: -19.10, y: 0, z: -5.45 }, to: { x: 26.10, y: 0, z: -0.65 }, source: "516 8-NPC target selection" },
  { name: "8npc-target-seat8", from: { x: 22.30, y: 0, z: 5.16 }, to: { x: 4.97, y: 0, z: 11.49 }, source: "516 8-NPC target selection" },
  { name: "8npc-target-seat2", from: { x: -20.07, y: 0, z: 5.21 }, to: { x: 36.91, y: 0, z: 27.32 }, source: "516 8-NPC target selection" },
  { name: "8npc-target-seat6", from: { x: 22.10, y: 0, z: 8.54 }, to: { x: 22.86, y: 0, z: 10.59 }, source: "516 8-NPC target selection" },
];
const ARM: Case = { name: "arm-reload-pawn12", from: { x: -20.82, y: 0, z: 28.19 }, to: { x: -52.87, y: 0, z: 16.35 }, source: "dag-wander-1-2027-01-01T16-58-02 reload pickup target" };

// The 517 8-NPC no-plan inside states (517-noplandbg-20251231T225016Z): the
// consumer state the 518 route must not produce; the outside target paths are
// the TARGETS above. The 505 target/stand resolver is separate.
const NOPLANS = [
  { seat: 7, at: "building-2 hall", self: [-25.82, 8.65], target: [-38.965, 46.244] },
  { seat: 5, at: "building-2 hall", self: [-25.68, 7.04], target: [-39.732, 10.137] },
  { seat: 2, at: "building-2 hall", self: [29.11, 9.63], target: [36.915, 27.324] },
  { seat: 2, at: "building-2 hall", self: [30.94, 9.07], target: [9.755, 5.268] },
  { seat: 7, at: "building-2 hall", self: [-26.55, 4.61], target: [59.241, -10.793] },
  { seat: 3, at: "building-2 hall", self: [-24.62, -2.13], target: [64.013, -29.119] },
  { seat: 6, at: "building-2 hall", self: [-26.22, 9.00], target: [-53.329, 26.999] },
  { seat: 7, at: "building-2 hall", self: [-24.72, 8.45], target: [-18.692, 19.947] },
  { seat: 1, at: "building-2 hall", self: [-24.50, 9.02], target: [-11.961, 21.453] },
  { seat: 6, at: "building-2 hall", self: [30.66, 10.14], target: [64.815, 34.241] },
  { seat: 5, at: "building-2 hall", self: [-27.63, -7.39], target: [-31.666, -11.691] },
  { seat: 5, at: "outside", self: [-53.65, -30.75], target: [-18.135, -33.857] },
];

function regionAt(g: RegionGraph, x: number, z: number): string | undefined {
  for (const r of g.regions) {
    if (x >= r.minX - 1e-6 && x <= r.maxX + 1e-6 && z >= r.minZ - 1e-6 && z <= r.maxZ + 1e-6) return r.id;
  }
  return undefined;
}
function contains(r: { minX: number; maxX: number; minZ: number; maxZ: number }, x: number, z: number): boolean {
  return x >= r.minX - 1e-6 && x <= r.maxX + 1e-6 && z >= r.minZ - 1e-6 && z <= r.maxZ + 1e-6;
}
function extraClearance(x: number, y: number, z: number): number {
  // maximum extra clearance above the pawn radius that standFree accepts.
  if (!standFree(session, x, z, y, 0)) return -1;
  let lo = 0;
  let hi = 1.0;
  for (let i = 0; i < 12; i += 1) {
    const mid = (lo + hi) / 2;
    if (standFree(session, x, z, y, mid)) lo = mid;
    else hi = mid;
  }
  return lo;
}
type Analysis = {
  points: number;
  len: number;
  segments: number;
  samples: number;
  hallSamples: number;
  hallPlaces: string;
  blockedBake: number;
  blockedPlan: number;
  minExtra: number;
  minExtraAt: string;
  bad: { x: number; z: number; place: string; extra: number } | undefined;
};
function analyze(points: Array<[number, number, number]>): Analysis {
  let len = 0;
  let segments = 0;
  let samples = 0;
  let hallSamples = 0;
  let blockedBake = 0;
  let blockedPlan = 0;
  let minExtra = Infinity;
  let minExtraAt = "";
  const places = new Set<string>();
  let bad: Analysis["bad"];
  const sample = (x: number, y: number, z: number, label: string): void => {
    samples += 1;
    const place = placeAt(sceneGraph, x, y, z).id;
    places.add(place);
    if (place !== "outside") hallSamples += 1;
    if (!standFree(session, x, z, y, 0)) blockedBake += 1;
    if (!standFree(session, x, z, y, clearM)) blockedPlan += 1;
    const extra = extraClearance(x, y, z);
    if (extra < minExtra) { minExtra = extra; minExtraAt = `${x.toFixed(2)},${z.toFixed(2)} ${place} ${label}`; }
    if (!bad && (place !== "outside" || !standFree(session, x, z, y, clearM))) {
      bad = { x, z, place, extra };
    }
  };
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i]!;
    sample(p[0], p[1], p[2], `pt${i}`);
    if (i === 0) continue;
    const q = points[i - 1]!;
    const d = Math.hypot(p[0] - q[0], p[2] - q[2]);
    len += d;
    segments += 1;
    const n = Math.max(1, Math.ceil(d / 0.1));
    for (let k = 1; k < n; k += 1) {
      const t = k / n;
      sample(q[0] + (p[0] - q[0]) * t, q[1] + (p[1] - q[1]) * t, q[2] + (p[2] - q[2]) * t, `seg${i - 1}:${k}/${n}`);
    }
  }
  return {
    points: points.length,
    len,
    segments,
    samples,
    hallSamples,
    hallPlaces: [...places].filter((p) => p !== "outside").join(",") || "-",
    blockedBake,
    blockedPlan,
    minExtra: Number.isFinite(minExtra) ? minExtra : -1,
    minExtraAt: minExtraAt || "-",
    bad,
  };
}
function fmt(a: Analysis): string {
  return `points=${a.points} len=${a.len.toFixed(2)} segments=${a.segments} samples=${a.samples} hallSamples=${a.hallSamples} hallPlaces=${a.hallPlaces} blockedBake=${a.blockedBake} blockedPlan=${a.blockedPlan} minExtra=${a.minExtra.toFixed(3)} minExtraAt=${a.minExtraAt}`;
}

function insetGraph(g: RegionGraph, delta: number): RegionGraph {
  const regions = g.regions
    .map((r) => ({ ...r, minX: r.minX + delta, maxX: r.maxX - delta, minZ: r.minZ + delta, maxZ: r.maxZ - delta }))
    .filter((r) => r.maxX > r.minX + 1e-6 && r.maxZ > r.minZ + 1e-6);
  const ids = new Set(regions.map((r) => r.id));
  const portals = [] as RegionGraph["portals"];
  for (const p of g.portals) {
    if (!ids.has(p.from) || !ids.has(p.to)) continue;
    const dx = p.right[0] - p.left[0];
    const dz = p.right[2] - p.left[2];
    const len = Math.hypot(dx, dz);
    if (len <= 2 * delta + 1e-6) continue;
    const ux = dx / len;
    const uz = dz / len;
    const left: [number, number, number] = [p.left[0] + ux * delta, p.left[1], p.left[2] + uz * delta];
    const right: [number, number, number] = [p.right[0] - ux * delta, p.right[1], p.right[2] - uz * delta];
    portals.push({ ...p, left, right, width: p.width - 2 * delta });
  }
  return { placeId: g.placeId, regions, portals };
}
function pullPath(g: RegionGraph, from: Pt, to: Pt): Array<[number, number, number]> | undefined {
  const found = findRegionPath(g, [from.x, from.y, from.z], [to.x, to.y, to.z]);
  if (!found) return undefined;
  const pts = pullString(found, undefined).map((p) => [p[0], p[1], p[2]] as [number, number, number]);
  if (pts.length === 0) return undefined;
  if (Math.hypot(pts[0]![0] - from.x, pts[0]![2] - from.z) > 1e-4) pts.unshift([from.x, from.y, from.z]);
  if (Math.hypot(pts[pts.length - 1]![0] - to.x, pts[pts.length - 1]![2] - to.z) > 1e-4) pts.push([to.x, to.y, to.z]);
  return pts;
}
type SafeResult = { safe: boolean; iterations: number; path?: Array<[number, number, number]>; analysis?: Analysis; removed: string[]; reason: string };
function segmentSafe(g: RegionGraph, from: Pt, to: Pt, maxRemove = 24): SafeResult {
  let cur = g;
  const removed: string[] = [];
  for (let iter = 0; iter <= maxRemove; iter += 1) {
    const pts = pullPath(cur, from, to);
    if (!pts) return { safe: false, iterations: iter, removed, reason: "no-region-path" };
    const a = analyze(pts);
    if (!a.bad) return { safe: true, iterations: iter, path: pts, analysis: a, removed, reason: "safe" };
    const bad = a.bad;
    const removeIds = new Set(cur.regions.filter((r) => contains(r, bad.x, bad.z)).map((r) => r.id));
    if (removeIds.size === 0) return { safe: false, iterations: iter, path: pts, analysis: a, removed, reason: `no-region-at-bad ${bad.place}` };
    for (const id of removeIds) removed.push(id);
    const regions = cur.regions.filter((r) => !removeIds.has(r.id));
    const ids = new Set(regions.map((r) => r.id));
    const portals = cur.portals.filter((p) => ids.has(p.from) && ids.has(p.to));
    cur = { placeId: cur.placeId, regions, portals };
  }
  return { safe: false, iterations: maxRemove + 1, removed, reason: "max-remove" };
}

const selected = [...(want8 ? TARGETS : []), ...(wantArm ? [ARM] : [])];
let allCurrentSafe = true;
let allInsetSafe = true;
let allCandidateSafe = true;
for (const c of selected) {
  const plan = planPointDag(session, graph, c.from, c.to, openOnlyGate(session), { clearance: clearM });
  console.log(`CASE ${c.name} from=${c.from.x.toFixed(2)},${c.from.z.toFixed(2)} to=${c.to.x.toFixed(2)},${c.to.z.toFixed(2)} source=${c.source} currentOk=${plan.ok ? 1 : 0} currentReason=${plan.ok ? "ok" : plan.reason}`);
  if (!plan.ok) continue;
  const curPts = plan.points.map((p) => [p[0], p[1], p[2]] as [number, number, number]);
  const cur = analyze(curPts);
  if (cur.hallSamples > 0 || cur.blockedPlan > 0) allCurrentSafe = false;
  console.log(`CURRENT ${c.name} ${fmt(cur)} points=${curPts.map((p) => `${p[0].toFixed(1)},${p[2].toFixed(1)}`).join(";")}`);
  const inset = insetGraph(currentOutside, gap);
  const insetPts = pullPath(inset, c.from, c.to);
  if (!insetPts) {
    allInsetSafe = false;
    console.log(`INSET ${c.name} no-region-path regions=${inset.regions.length} portals=${inset.portals.length}`);
  } else {
    const ia = analyze(insetPts);
    if (ia.hallSamples > 0 || ia.blockedPlan > 0) allInsetSafe = false;
    console.log(`INSET ${c.name} ${fmt(ia)} points=${insetPts.map((p) => `${p[0].toFixed(1)},${p[2].toFixed(1)}`).join(";")}`);
  }
  const safe = segmentSafe(inset, c.from, c.to);
  if (!safe.safe) allCandidateSafe = false;
  console.log(`CANDIDATE ${c.name} safe=${safe.safe ? 1 : 0} iterations=${safe.iterations} reason=${safe.reason} removed=${safe.removed.join(",") || "-"}${safe.analysis ? ` ${fmt(safe.analysis)}` : ""}`);
}
if (want8) {
  console.log(`NOPLANS count=${NOPLANS.length}`);
  for (const n of NOPLANS) {
    const target = TARGETS.find((t) => Math.hypot(t.to.x - n.target[0], t.to.z - n.target[1]) < 0.02);
    console.log(`NOPLAN seat=${n.seat} at=${n.at} self=${n.self[0]},${n.self[1]} target=${n.target[0]},${n.target[1]} targetCase=${target?.name ?? "-"} recordedRoute=false recordedReason=unsatisfiable`);
  }
}
console.log(`SUMMARY selected=${selected.length} currentSafe=${allCurrentSafe ? 1 : 0} insetSafe=${allInsetSafe ? 1 : 0} candidateSafe=${allCandidateSafe ? 1 : 0}`);
const decision = allCurrentSafe ? "current-data-supports-current-path" : allCandidateSafe ? "current-data-supports-candidate-filter" : "data-gap-519";
console.log(`DECISION ${decision} planRadius=${planRadius} bakeRadius=${bakeRadius} gap=${gap}`);
