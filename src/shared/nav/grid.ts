// ARCHITECTURE: The shared AABB/spec re-export the bot-client's nav imports; the
//   496 removed the occupancy grid (Grid/buildGrid/findLocalPath/cellBlocked).
// Wiring: the bot-client's nav/service and nav/move read navBoxes; path/planWedge
//   and the nav-boxes helpers stay the shared geometry.
// Order: a pure re-export; no state.
// Invariants: no occupancy grid or local-cell path remains; the AABB set is the
//   nav-boxes helper, not a grid.
export {
  crossingGridArea,
  navBoxes,
  placeGridArea,
  shaftBlocks,
  specForCrossing,
  specForPlace,
  type GridArea,
  type PlaceGridSpec,
} from "./nav-boxes.js";
