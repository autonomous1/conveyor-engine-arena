// ARCHITECTURE: R2 — the deterministic velocity book for the bot-local follower.
//   The bot world exposes no peer velocity (`BotWorld.others()`/`PawnPose` carry only a pose); the book
//   keeps a fixed-tick pose history for the self and the visible peers and derives a planar velocity by
//   finite difference. The delta-tick is the virtual clock's fixed step; a pose jump over TELEPORT_M is
//   rejected (the velocity stays zero for that tick) and counted so the report can name it.
// Wiring: `nav/follow.ts` (the bot-local ORCA follower) owns one book per brain run via the service;
//   `createLowLevelNav` creates it and the `NavContext`/both `makeFollow` sites pass the same book; the gym's
//   brain log carries the bounded `ORCA` summary. The 351 migration moved the book and follower into `src`.
// Order: the follower calls `observe(tick, self, peers)` once per step, before the ORCA constraints; the
//   peers are sorted by id so the book (and the whole follower) is deterministic.
// Invariants: fixed virtual tick, no wall-clock/`Math.random`/`Date.now` reads, one history per brain
//   run, sorted ids, jump rejection; no protocol/`world.ts` change; the shared `src/shared/nav/follow.ts`
//   is not edited.
/** A planar velocity on the fixed virtual tick. */
export type PlanarVelocity = { x: number; z: number };

/** A pose sample the book integrates: the entity id and its planar position. */
export type VelocityPose = { id?: number; x: number; z: number };

type BookSample = { tick: number; x: number; z: number; vx: number; vz: number };

/** A pose jump over this in one tick is a teleport, not a velocity. */
export const TELEPORT_M = 1.0;

/** The fixed-tick pose book: observe, velocityOf and selfVelocity. */
export type VelocityBook = {
  observe(tick: number, self: VelocityPose, others: readonly VelocityPose[]): void;
  velocityOf(id: number | undefined): PlanarVelocity;
  selfVelocity(): PlanarVelocity;
  readonly ticks: number;
  readonly jumps: number;
};

/** Build the fixed-tick velocity book for one brain run. */
export function createVelocityBook(): VelocityBook {
  const last = new Map<number, BookSample>();
  let ticks = 0;
  let jumps = 0;
  let selfKey: number | undefined;
  let selfV: PlanarVelocity = { x: 0, z: 0 };

  const update = (key: number, tick: number, x: number, z: number): void => {
    const prev = last.get(key);
    if (prev !== undefined) {
      const dt = tick - prev.tick;
      if (dt > 0) {
        const dx = x - prev.x;
        const dz = z - prev.z;
        if (Math.hypot(dx, dz) > TELEPORT_M) {
          jumps += 1;
        } else {
          last.set(key, { tick, x, z, vx: dx / dt, vz: dz / dt });
          return;
        }
      }
    }
    last.set(key, { tick, x, z, vx: 0, vz: 0 });
  };

  return {
    observe(tick, self, others) {
      ticks += 1;
      selfKey = self.id;
      const poses = new Map<number, VelocityPose>();
      if (self.id !== undefined) poses.set(self.id, self);
      const peers = [...others]
        .filter((peer): peer is VelocityPose & { id: number } => peer.id !== undefined)
        .sort((a, b) => a.id - b.id);
      for (const peer of peers) poses.set(peer.id, peer);
      for (const [id, pose] of [...poses].sort((a, b) => a[0] - b[0])) {
        update(id, tick, pose.x, pose.z);
      }
      const own = selfKey !== undefined ? last.get(selfKey) : undefined;
      selfV = own !== undefined ? { x: own.vx, z: own.vz } : { x: 0, z: 0 };
    },
    velocityOf(id) {
      const own = id !== undefined ? last.get(id) : undefined;
      return own !== undefined ? { x: own.vx, z: own.vz } : { x: 0, z: 0 };
    },
    selfVelocity() {
      return selfV;
    },
    get ticks() {
      return ticks;
    },
    get jumps() {
      return jumps;
    },
  };
}
