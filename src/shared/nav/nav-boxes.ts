// ARCHITECTURE: The nav AABB view: place/crossing grid areas, shaft blocks, the
//   per-place specs and the door-leaf/nav boxes, without the occupancy grid.
// Wiring: the shared route/legs (the 490) and the shared follower/server (the
//   491) read these; grid.ts re-exports them for the existing callers.
// Order: no runtime state; the cabs shift the elevator room boxes.
// Invariants: a shut door contributes its leaf; elevator room walls ride with
//   the cab until `cabs` supplies a height.
import { doorLeafBox } from "../doors.js";
import type { FloorBox } from "../movements.js";
import {
  isElevatorShaft,
  stopOf,
  type AnyPlace,
  type CabState,
  type ElevatorPlace,
  type OutsidePlace,
  type SceneGraph,
  type StairsPlace,
} from "../scene-graph.js";
import type { ArenaView } from "../arena-view.js";

/**
 * Grid Area type.
 */
export type GridArea = { minX: number; maxX: number; minZ: number; maxZ: number };

type PlaceLike = AnyPlace | OutsidePlace;

const MARGIN = 1;

/**
 * place Grid Area.
 */
export function placeGridArea(graph: SceneGraph, placeId: string): GridArea | undefined {
  const place = graph.placeById.get(placeId);
  if (!place) return undefined;
  const stop = stopOf(placeId);
  if (stop) {
    const shaft = graph.placeById.get(stop.shaft);
    if (shaft && isElevatorShaft(shaft)) return shaftStopArea(shaft, stop.index);
  }
  if (isStairsPlace(place)) {
    return boundsArea(place.bounds, [
      [place.landings.bottom[0], place.landings.bottom[2]],
      [place.landings.top[0], place.landings.top[2]],
    ]);
  }
  return boundsArea(place.bounds, []);
}

/**
 * crossing Grid Area.
 */
export function crossingGridArea(graph: SceneGraph, fromId: string, toId: string): GridArea | undefined {
  const left = placeGridArea(graph, fromId);
  const right = placeGridArea(graph, toId);
  if (!left || !right) return undefined;
  return {
    minX: Math.min(left.minX, right.minX),
    maxX: Math.max(left.maxX, right.maxX),
    minZ: Math.min(left.minZ, right.minZ),
    maxZ: Math.max(left.maxZ, right.maxZ),
  };
}

/**
 * Shafts whose footprint meets `area`, except a shaft named by one of
 * `placeIds` (`<shaft>@<i>`).
 * @why Slabs cover the shaft, so the hall grid has to block it; the stop grid
 *      is the cab and its landing.
 */
export function shaftBlocks(
  graph: SceneGraph,
  area: GridArea,
  placeIds: readonly string[],
): Array<Array<[number, number]>> {
  const allow = new Set<string>();
  for (const id of placeIds) {
    const stop = stopOf(id);
    if (stop) allow.add(stop.shaft);
  }
  const out: Array<Array<[number, number]>> = [];
  for (const shaft of graph.shafts) {
    if (allow.has(shaft.id)) continue;
    if (!boundsOverlap(shaft.bounds, area)) continue;
    out.push(shaft.polygon.map((point) => [point[0], point[1]]));
  }
  return out;
}

/**
 * Place Grid Spec type.
 */
export type PlaceGridSpec = {
  area: GridArea;
  baseY: number;
  block: Array<Array<[number, number]>>;
};

/**
 * spec For Place.
 */
export function specForPlace(graph: SceneGraph, placeId: string): PlaceGridSpec | undefined {
  const place = graph.placeById.get(placeId);
  const area = placeGridArea(graph, placeId);
  if (!place || !area) return undefined;
  return { area, baseY: place.y, block: shaftBlocks(graph, area, [placeId]) };
}

/**
 * spec For Crossing.
 */
export function specForCrossing(graph: SceneGraph, fromId: string, toId: string): PlaceGridSpec | undefined {
  const from = graph.placeById.get(fromId);
  const to = graph.placeById.get(toId);
  const area = crossingGridArea(graph, fromId, toId);
  if (!from || !to || !area) return undefined;
  // A stair place's y is the bottom of the run. Crossing onto a landing stands on the landing.
  const baseY = from.kind === "landing" && to.kind === "stairs"
    ? from.y
    : to.kind === "landing" && from.kind === "stairs"
      ? to.y
      : from.kind === "stairs" ? from.y : to.kind === "stairs" ? to.y : from.y;
  return { area, baseY, block: shaftBlocks(graph, area, [fromId, toId]) };
}

/**
 * Static obstacles for a grid.
 * @why Elevator room walls ride with the cab, so they are dropped until `cabs`
 *      supplies a height.
 * @post A shut door contributes its leaf.
 */
export function navBoxes(
  view: Pick<ArenaView, "aabbs" | "doors">,
  graph: SceneGraph,
  doorsShut: ReadonlySet<string>,
  cabs?: readonly CabState[],
): FloorBox[] {
  const out: FloorBox[] = [];
  for (const box of view.aabbs) {
    const shift = box.source ? roomShift(graph, box.source, cabs) : undefined;
    if (shift === "drop") continue;
    const dy = shift ?? 0;
    out.push({
      minX: box.minX,
      maxX: box.maxX,
      minZ: box.minZ,
      maxZ: box.maxZ,
      ...(box.minY !== undefined ? { minY: box.minY + dy } : {}),
      ...(box.maxY !== undefined ? { maxY: box.maxY + dy } : {}),
    });
  }
  for (const door of view.doors) {
    if (!doorsShut.has(door.id)) continue;
    out.push(doorLeafBox(door));
  }
  return out;
}

function roomShift(graph: SceneGraph, source: string, cabs: readonly CabState[] | undefined): number | "drop" | undefined {
  for (const shaft of graph.shafts) {
    if (!shaft.room) continue;
    if (!source.startsWith(`${shaft.room}.`)) continue;
    if (!cabs) return "drop";
    const cab = cabs.find((item) => item.id === shaft.id);
    if (!cab) return "drop";
    return cab.y - (shaft.stops[0] ?? 0);
  }
  return undefined;
}

function shaftStopArea(shaft: ElevatorPlace, index: number): GridArea {
  const landing = shaft.landings[index];
  return boundsArea(shaft.bounds, landing ? [[landing[0], landing[2]]] : []);
}

function boundsArea(
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number },
  extra: ReadonlyArray<readonly [number, number]>,
): GridArea {
  let minX = bounds.minX;
  let maxX = bounds.maxX;
  let minZ = bounds.minZ;
  let maxZ = bounds.maxZ;
  for (const [x, z] of extra) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  return { minX: minX - MARGIN, maxX: maxX + MARGIN, minZ: minZ - MARGIN, maxZ: maxZ + MARGIN };
}

function boundsOverlap(bounds: { minX: number; maxX: number; minZ: number; maxZ: number }, area: GridArea): boolean {
  return bounds.maxX >= area.minX && bounds.minX <= area.maxX && bounds.maxZ >= area.minZ && bounds.minZ <= area.maxZ;
}

function isStairsPlace(place: PlaceLike): place is StairsPlace {
  return place.kind === "stairs" && "landings" in place;
}
