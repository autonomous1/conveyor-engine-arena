// ARCHITECTURE: In-process reservation queue for one capacity-1 door: FIFO tickets, one active
// traversal token, release-on-clear, TTL for a lost holder.
// Wiring: `nav/navigate.ts`'s crossPortal macro requests/releases through the seam; the
// host-authoritative `doorQueue` service will replace this class behind the same four verbs.
// Order: a ticket is requested once per crossing attempt; `release` is the only way the token
// moves to the next ticket; `expire` is the TTL safety net, never a normal path.
// Invariants: at most one `granted` bot per door; a granted bot is the queue head; a released
// ticket is removed and the next head is granted in the same call.
//   (test: portal_queue_grants_one_at_a_time, portal_queue_is_fifo_by_arrival)

/** One waiting bot. Higher priority wins; equal priority is arrival order, then bot id. */
export type PortalTicket = {
  botId: number;
  priority: number;
  arrivedAt: number;
};

/** What a request returns: the queue position (0 = head) and whether the token is held. */
export type PortalGrant = {
  index: number;
  granted: boolean;
};

type DoorQueue = {
  active: number | undefined;
  activeSince: number;
  rows: PortalTicket[];
};

/**
 * The in-process portal queue. One instance per process is the prototype's authority;
 * the host service will be the production one.
 * @invariant At most one granted bot per door (test: portal_queue_grants_one_at_a_time).
 * @invariant FIFO by arrival within a priority (test: portal_queue_is_fifo_by_arrival).
 */
export class PortalQueue {
  private readonly doors = new Map<string, DoorQueue>();

  private door(doorId: string): DoorQueue {
    let row = this.doors.get(doorId);
    if (!row) {
      row = { active: undefined, activeSince: 0, rows: [] };
      this.doors.set(doorId, row);
    }
    return row;
  }

  /**
   * Request a ticket. Idempotent per bot: a bot already queued gets its current index.
   * @post The first ticket of an idle door is granted in the same call.
   */
  request(doorId: string, botId: number, priority = 0, now = Date.now()): PortalGrant {
    const door = this.door(doorId);
    let row = door.rows.find((ticket) => ticket.botId === botId);
    if (!row) {
      row = { botId, priority, arrivedAt: now };
      door.rows.push(row);
      door.rows.sort((l, r) => (r.priority - l.priority) || (l.arrivedAt - r.arrivedAt) || (l.botId - r.botId));
    }
    if (door.active === undefined) {
      door.active = door.rows[0]!.botId;
      door.activeSince = now;
    }
    return { index: door.rows.findIndex((ticket) => ticket.botId === botId), granted: door.active === botId };
  }

  /** The token is held by `botId` (the crossing may proceed). */
  granted(doorId: string, botId: number): boolean {
    return this.door(doorId).active === botId;
  }

  /** Keep the TTL from expiring a live holder. */
  touch(doorId: string, botId: number, now = Date.now()): void {
    const door = this.door(doorId);
    if (door.active === botId) door.activeSince = now;
  }

  /**
   * Leave the queue. The 390 fix: a waiting ticket is removed too, not only
   * the active holder's; an aborted crossing must not leave a stale ticket that
   * blocks the door until the TTL. Releasing the holder grants the next head.
   */
  release(doorId: string, botId: number, now = Date.now()): void {
    const door = this.door(doorId);
    if (!door.rows.some((ticket) => ticket.botId === botId)) return;
    door.rows = door.rows.filter((ticket) => ticket.botId !== botId);
    if (door.active === botId) {
      door.active = door.rows.length > 0 ? door.rows[0]!.botId : undefined;
      door.activeSince = now;
    }
  }

  /**
   * TTL safety net: a holder that stopped touching the token is released, so a crashed
   * or replanned bot cannot park the door forever.
   * @post A released holder's ticket is removed and the next head is granted.
   */
  expire(now = Date.now(), ttlMs = 30_000): void {
    for (const door of this.doors.values()) {
      if (door.active === undefined) continue;
      if (now - door.activeSince <= ttlMs) continue;
      const holder = door.active;
      door.rows = door.rows.filter((ticket) => ticket.botId !== holder);
      door.active = door.rows.length > 0 ? door.rows[0]!.botId : undefined;
      door.activeSince = now;
    }
  }

  /** Read-only view for the logs/metrics. */
  status(doorId: string): { active: number | undefined; waiting: number[] } {
    const door = this.doors.get(doorId);
    return {
      active: door?.active,
      waiting: door ? door.rows.map((ticket) => ticket.botId) : [],
    };
  }

  /** Forget a door entirely (a test/teardown affordance). */
  reset(doorId?: string): void {
    if (doorId === undefined) this.doors.clear();
    else this.doors.delete(doorId);
  }
}

/** The process-wide queue the prototype's executors share. */
export const portalQueue = new PortalQueue();
