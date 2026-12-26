// 445: shared route-nav walk for the test drivers — the production brain's
// `stand:<x>,0,<z>` mission (the 415/416 route planner + the follower + the
// 419 gate), instead of a straight wishTo at the destination. The drivers'
// route-following waypoint wishes and yaw-only `wishTo(..., 0)` stay as they are.
//
// 1) Pre-check: the shared 415 `planPath` must have a route before the `stand:`
//    mission runs. Without it, the brain's `standAt` for an unreachable place
//    snaps to the *current* place's nearest cell and the bot walks into an
//    interior wall/room before the no-plan (the 17:51:58 dag-cover).
// 2) Door step: when the target is in another place and an *unlocked* shut door
//    bridges it, the test goes to the door's far side through the production
//    `stand:door:<id>:<side>` mission (the 419 gate/claim/cross), then re-plans
//    — the test opens the door itself instead of assuming it is open. A locked
//    door is never pressed; an observer cannot open doors.
import { runMission } from "../src/brain.ts";
import { parseMission } from "../src/missions.ts";
import { resolveBrain } from "../src/brain-json.ts";
import { createNavCache, type NavCache } from "../../../src/shared/nav/legs.ts";
import { planPath } from "../../../src/shared/nav/path.ts";
import type { Gate } from "../../../src/shared/nav/route.ts";
import type { BotSession } from "../src/connection.ts";

export type RouteWalkResult = { ok: boolean; how: "route" | "no-plan"; code: number; d: number; reason?: string };

// The 444 default brain (the P1 policy); resolved once per process.
const brain = resolveBrain();
const caches = new WeakMap<BotSession, NavCache>();

/** The live door gate and view the shared planPath reads (the dag-cover's pattern). */
function navInputs(session: BotSession): {
  doors: unknown[];
  gate: (portal: { kind?: string; door?: string; id?: string; locked?: boolean }) => Gate;
  cache: NavCache;
} {
  const world = session.world;
  const doorsNow = world.doors();
  const live = new Map(doorsNow.map((d) => [d.id, d] as const));
  const doors = doorsNow
    .map((d) => {
      const body = world.doorBody(d.id);
      return body ? { ...body, open: d.open, locked: d.locked } : undefined;
    })
    .filter((d) => d !== undefined);
  const gate = (portal: { kind?: string; door?: string; id?: string; locked?: boolean }): Gate => {
    if (portal.kind !== "door") return "open";
    const id = portal.door ?? portal.id ?? "";
    const door = live.get(id);
    if (!door) return portal.locked === true ? "locked" : "closed-unlocked";
    if (door.open) return "open";
    if (door.locked) return "locked";
    return "closed-unlocked";
  };
  let cache = caches.get(session);
  if (!cache) {
    cache = createNavCache();
    caches.set(session, cache);
  }
  return { doors, gate, cache };
}

/** The 415 route plan for one point (the pre-check / the post-door re-plan). */
function planTo(session: BotSession, target: { x: number; z: number }): ReturnType<typeof planPath> {
  const world = session.world;
  const me = world.self();
  const graph = world.sceneGraph();
  if (!me || !graph) return { ok: false, reason: "no-graph" };
  const { doors, gate, cache } = navInputs(session);
  return planPath(
    graph as never,
    { x: me.x, y: me.y, z: me.z },
    { x: target.x, y: 0, z: target.z },
    gate,
    {
      view: { aabbs: world.aabbs, doors: doors as never, pawnRadius: world.pawnRadius, pawnHeight: world.pawnHeight },
      cache,
      regions: world.regions(),
    },
  );
}

/**
 * Go through an unlocked shut door that bridges the current place and the
 * target's place, using the production `stand:door:<id>:<side>` mission (the
 * 419 gate/claim/cross). `:in` is the door's local −Z (the stamped-gap side,
 * `placeA`); `:out` is its local +Z (`placeB`). A locked door is never touched.
 * @post true only when the leaf reads open; the caller re-plans after it.
 */
async function openDoor(session: BotSession, target: { x: number; z: number }): Promise<boolean> {
  const world = session.world;
  const me = world.self();
  if (!me) return false;
  const here = world.placeOf(me)?.id;
  const there = world.placeOf({ x: target.x, y: 0, z: target.z })?.id;
  if (!here || !there || here === there) return false;
  // The place ids and stand points are on the scene graph's door portal (the
  // DoorState from world.doors() carries only id/open/locked — the 17:51:58
  // run's door step matched nothing because it read places off the DoorState).
  const graph = world.sceneGraph();
  const portal = graph?.portals.find((p) => {
    if (p.door === undefined || p.door === null) return false;
    const door = world.door(p.door);
    if (!door || door.open || door.locked) return false;
    return (p.a === here && p.b === there) || (p.a === there && p.b === here);
  });
  if (!portal || portal.door === undefined) return false;
  const farSide = portal.a === there ? "in" : "out";
  const mission = parseMission(`stand:door:${portal.door}:${farSide}`);
  if (!mission) return false;
  await runMission(session, mission, { doctrine: brain.doctrine, policy: brain.policy, timeoutMs: 15_000 });
  return world.door(portal.door)?.open === true;
}

/**
 * Walk to a point through the production route nav (the `stand:` mission),
 * only when the shared 415 plan has a route (or an unlocked door can be opened
 * first).
 * @post On `ok` the bot is within the 392/409 arrival tolerance; a failure
 *       names the runMission code (2 no plan, 3 timeout) or the plan reason and
 *       never falls back to a straight wish or a local-place snap.
 */
export async function routeWalk(
  session: BotSession,
  target: { x: number; z: number },
  opts: { timeoutMs?: number; log?: (line: string) => void } = {},
): Promise<RouteWalkResult> {
  const world = session.world;
  const me = world.self();
  const d = me ? Math.hypot(me.x - target.x, me.z - target.z) : Infinity;
  if (!me) return { ok: false, how: "no-plan", code: 1, d, reason: "no-self" };
  let plan = planTo(session, target);
  if (!plan.ok) {
    // The test opens an unlocked door itself (the 419 gate/claim), then re-plans.
    if (await openDoor(session, target)) plan = planTo(session, target);
    if (!plan.ok) return { ok: false, how: "no-plan", code: 2, d, reason: plan.reason };
  }
  const mission = parseMission(`stand:${target.x.toFixed(2)},0,${target.z.toFixed(2)}`);
  if (!mission) return { ok: false, how: "no-plan", code: 1, d, reason: "bad-target" };
  const code = await runMission(session, mission, {
    doctrine: brain.doctrine,
    policy: brain.policy,
    timeoutMs: opts.timeoutMs ?? 20_000,
    log: opts.log,
    error: opts.log,
  });
  const after = session.world.self();
  const dAfter = after ? Math.hypot(after.x - target.x, after.z - target.z) : Infinity;
  return { ok: code === 0, how: code === 0 ? "route" : "no-plan", code, d: dAfter };
}
