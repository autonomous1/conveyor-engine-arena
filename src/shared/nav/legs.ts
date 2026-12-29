// ARCHITECTURE: The shared NavCache compatibility helper for the bot-client's
//   nav surface; the 496 removed the 490 shared planLegs/planDagLegs and the
//   occupancy-grid route.
// Wiring: packages/bot-client/src/brain, brain/steps, nav/move and nav/service
//   import createNavCache; path/planWedge takes the cache type.
// Order: per-run; createRegionCache is a fresh region map.
// Invariants: no planLegs/planDagLegs/grid plan remains in this module.
import { createRegionCache, type RegionCache } from "./regions.js";

/**
 * The shared nav cache kept for the bot-client's nav surface (the region cache only).
 */
export type NavCache = {
  regions: RegionCache;
};

/**
 * Creates Nav Cache.
 */
export function createNavCache(): NavCache {
  return { regions: createRegionCache() };
}
