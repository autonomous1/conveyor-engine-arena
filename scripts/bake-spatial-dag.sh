#!/usr/bin/env bash
# 521 — run the exact static DAG builder (../blueprint-scene/src/spatial-dag.ts)
# from the arena scripts. The sibling `spatial-dag` command reads the placed
# static models (the cut buildings, rooms, floors/landings/stairs; the door/prop
# leaves are excluded), welds the vertices and writes the exact DAG. The 519
# regions and the 1,654 AABBs stay unchanged.
#
# Usage: scripts/bake-spatial-dag.sh [out]
#   out defaults to web/game/spatial-dag.json; pass a temp path to verify
#   without overwriting the arena data.
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="${1:-./web/game/spatial-dag.json}"
node ../blueprint-scene/src/cli.ts spatial-dag \
  --buildings ./web/game/buildings.placements.json \
  --rooms ./web/game/rooms.placements.json \
  --game ./web/game/arena.game.json \
  --asset-root ./web \
  --scene-graph ./web/game/scene-graph.json \
  --bounds ./web/game/bounds.json \
  --out "$OUT"
