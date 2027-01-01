#!/usr/bin/env bash
./node_modules/.bin/blueprint-scene bake \
--svg ./dev/scenes/arena-1/designs/arena-2.svg \
--models ./web/assets/models \
--floors ./dev/scenes/arena-1/designs/floorplans \
--rooms ./web/assets/models \
--game ./web/game/arena.game.json \
--collision-dir ./dev/scenes/arena-1/generated \
--out ./web/game/buildings.placements.json

# 521: the exact static DAG from the placed static models (the cut buildings,
# rooms, floors/landings/stairs; the door/prop leaves are excluded). The 519
# regions and the 1,654 AABBs stay unchanged.
node ../blueprint-scene/src/cli.ts spatial-dag \
  --buildings ./web/game/buildings.placements.json \
  --rooms ./web/game/rooms.placements.json \
  --game ./web/game/arena.game.json \
  --asset-root ./web \
  --scene-graph ./web/game/scene-graph.json \
  --bounds ./web/game/bounds.json \
  --out ./web/game/spatial-dag.json
