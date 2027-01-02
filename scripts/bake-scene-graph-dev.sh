#!/usr/bin/env bash
# Same manifest-derived capsule as bake-scene-graph.sh, so the dev bake cannot drift.
RADIUS=$(node -e 'process.stdout.write(String(require("./web/game/arena.game.json").player.radius))')
HEIGHT=$(node -e 'process.stdout.write(String(require("./web/game/arena.game.json").player.height))')
# 519: the regions carry the plan clearance (player radius + the planner's
# walkClearanceM); the scene-graph geometry itself does not use the capsule radius.
CLEARANCE=$(NODE_NO_WARNINGS=1 node --import ./scripts/ts-ext-register.mjs --input-type=module -e 'import { DEFAULT_DOCTRINE } from "./packages/bot-client/src/brain-json.ts"; process.stdout.write(String(DEFAULT_DOCTRINE.movement.walkClearanceM))')
../blueprint-scene/bin/blueprint-scene scene-graph \
--buildings ./web/game/buildings.placements.json \
--floors ./dev/scenes/arena-1/designs/floorplans \
--rooms ./web/assets/models \
--doors ./web/game/doors.placements.json \
--room-doors ./web/game/rooms.placements.json \
--props ./web/game/props.placements.json \
--bounds ./web/game/bounds.json \
--radius "$RADIUS" \
--clearance "$CLEARANCE" \
--height "$HEIGHT" \
--exact 1 \
--dag ./web/game/spatial-dag.json \
--exact-out ./web/game/regions.v2.json \
--out ./web/game/scene-graph.json
