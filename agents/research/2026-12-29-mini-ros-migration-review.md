# Mini-ROS for the arena — migration inventory and gap review

| | |
|---|---|
| **Question** | Migrate the robotic functions out of the host server and client sections into `packages/bot-client` and implement a mini-ROS in TypeScript (bus/topics, services, actions, parameters, lifecycle, QoS subset, sim clock, launch, message set, TF, URDF, controllers, plant bridge). What exists, what is missing, and what is the right boundary? |
| **Decision it informs** | Whether to build the mini-ROS, where the code lives (package boundary), the first vertical slice, and how far to go into TF/URDF/controllers/physics. |
| **Timebox** | 80 min (spent ~70). |
| **Window** | 2026-12-29 11:25 → 12:50 America/New_York. |
| **Read** | `src/server/{bot-brain,bot-sense,game,arena-host}.ts`, `src/shared/bots/*`, `packages/bot-client/src/{brain,brain-json,commands,nav,brain,tactics,team-json,portal-queue,world,connection,mailbox,missions,predict,cli}.ts`, `packages/bot-client/proto/{nav,brain}`, `src/client/bot-label.ts`, `package.json`, `tsconfig.server.json`, `scripts/build-bot.mjs`, prior reports. |

## Answer

**The mini-ROS is feasible and the codebase is further along than it looks — but "move everything into
`packages/bot-client`" is the wrong boundary, and the first slice should be the middleware core + plant interface, not
TF/URDF/physics.** The robotic logic is already split into node-shaped modules:

- **Host robot stack** (NPCs): `src/server/bot-brain.ts` (978) + `bot-sense.ts` (196) + `src/shared/bots/*` (3,014:
  sense 696, actions 965, arbiter 378, flee 270, cover 166, state 136, goap 131, aim 127, goals 83, bot-tuning 62). This
  is a full sense→arbiter→GOAP→claims robot brain, distinct from the bot-client one.
- **Bot-client robot stack** (remote bots): `packages/bot-client/src` **15,600 lines** — `brain.ts` 1,108,
  `brain/steps.ts` 1,410, `brain-json.ts` 1,537, `brain/{policy,planner,runtime,sense}`, **new DAG navigation** in
  `nav/` (`dag-sensor.ts` 712, `gap.ts` 527, `navigate.ts` 554, `service.ts` 915, `follow.ts` 954, `move.ts` 1,542,
  `velocity.ts` 90, `types.ts` 84, `failures.ts` 32), `portal-queue.ts` 126, `tactics.ts` 463, `team-json.ts` 199,
  `commands.ts` 2,357, `world.ts` 619, `connection.ts` 517, `mailbox.ts` 154, `missions.ts` 82, `predict.ts` 98,
  `cli.ts` 369, `brain-genome.ts` 145.
- **Browser client** (`src/client`): **no robot control** — `bot-label.ts` renders labels; the human client is a
  renderer/input view. "Client sections" = the bot-client lane, not the browser client.
- **Plant** (stays host): `game.ts` (1,382; 20 Hz tick, wander loop, movement/collision), `arena-host.ts` (941; seats,
  teams, claims, doors, fire, health, pickups), `fire.ts`, `health.ts`, `doors.ts`, `grenade.ts`, `pickups.ts`,
  `spatial-dag.ts`, `hitscan.ts` (DAG ray/sweep + dynamic door boxes), `nav/*` shared geometry.

**The build boundary is the first decision.** `package.json` has **no `workspaces`**; `tsconfig.server.json` compiles
`src/`; `src/server`/`src/shared` do not import `packages/`; `packages/bot-client` is a separate esbuild bundle
(`scripts/build-bot.mjs`, `build:bot`). Moving the host robot into `packages/bot-client` would require a new build
integration and would still not help the browser client. The lowest-friction home for the shared robot core is
**`src/shared/robot`** (importable by `src/server`, `src/client` and `packages/bot-client`, platform-neutral), or a new
workspace package if you want it outside `src/`; `packages/bot-client` should become the **remote deployment** (same
robot nodes + WS transport), not the only home. Keep the plant in host — robot software must not mutate the world
directly.

## 1. Inventory: plant, robot, transport

| Category | Current | Notes |
|---|---|---|
| **Plant** | `src/server/game.ts`, `arena-host.ts`, `fire.ts`, `health.ts`, `doors.ts`, `grenade.ts`, `pickups.ts`, `spatial-dag.ts`, `hitscan.ts` | authoritative; 20 Hz; capsule pawns; doors dynamic by AABB; DAG static mesh + dynamic boxes |
| **Host robot** | `bot-brain.ts` + `bot-sense.ts` + `src/shared/bots/*` | NPC sense→arbiter→GOAP→claims; uses the shared DAG/LOS/cover; no JSON policy brain |
| **Bot-client robot** | `packages/bot-client/src/{brain,nav,tactics,team-json,portal-queue,brain-json}` | JSON policy + GOAP, DAG range finder, navigation service, portal queue, tactics; the more advanced stack |
| **Transport** | custom WS JSON (`bot-protocol.ts`, `arena-view.ts`), `memoryPair` for in-process, mailbox/`msg` | typed ad hoc; no schema registry/QoS |
| **Client** | `src/client` renderer/input/HUD; `bot-label.ts` | no robot control; visualization only |
| **Build** | `build:server` (tsc), `build:bot` (esbuild), no workspaces; no `packages/` imports from `src/` | robot core must be shared under `src/shared/robot` or a new workspace |
| **Prototype** | `packages/bot-client/proto/{nav,brain}` mirrors `src/{nav,brain}` (7,679 lines) | don't create a third copy when the mini-ROS lands |

## 2. Gap analysis against the proposed ROS features

| ROS 2 concept | Current | Gap |
|---|---|---|
| **Node / context** | bot client process; host NPC brain in-process | no node registry/context/composition; host and bot stacks separate |
| **Topics / pub-sub** | snapshot/welcome/players/claims/doors/pickups/health/grenade frames; mailbox | typed ad hoc, no generic bus, no schema registry, no QoS (reliability/history/transient-local) |
| **Services** | commands via text (`arm`, `reload`, `getkey`, `retrieve`, `stand`, `walk`, `goto`) + `CommandResult` | no generic request/response, no typed client; results are text/log |
| **Actions** | `hunt`/`defend`/`patrol`/`assault`/`navigate` long-running, busy/abort | no goal/feedback/result/cancel API; no action IDs; no cancel-preempt semantics |
| **Parameters** | `brains/*.json` + `roles.json` + genome | no per-node parameter store, no change events, no parameter services |
| **Lifecycle** | none (process start/stop) | no unconfigured/inactive/active/finalized, configure/activate/deactivate/cleanup |
| **Executor** | plan loop on the tick; `setTimeout`/`Date.now` in robot code | no callback groups/executor selection; heavy planning synchronous; no worker-thread message discipline |
| **Clock** | host 20 Hz; `Date.now` in robot code (28 sites across nav/brain/steps/commands/tactics/shared) | no `/clock`/sim time; not deterministic across machines; TF/action deadlines need time |
| **TF** | DAG hierarchy/places/portals; `nodeAt`; poses | no coordinate-frame tree (map→odom→base_link→lidar/camera), no time-stamped transforms, no lookup/time travel |
| **Robot description** | capsule pawns; no joints/links/limits | no URDF/JSON description; no inertial/collision/visual; no joint limits |
| **Controllers / ros2_control** | `moveIntent`/`agent.override`; host input; direct pawn control | no hardware interface (state/command interfaces), no controller manager/resource manager, no joint controllers, no update loop |
| **Sensors** | DAG ray/LOS, `dag-sensor` range finder, `sense`/`bot-sense` (pawns, damage, pickups, exits), health/doors/pickups/grenade | no IMU, joint encoders, foot contact, depth/camera; no sensor rate/noise/latency; dynamic doors need the corrected leaf boxes |
| **Actuators** | host `moveX/moveZ/yaw`, fire/use; `agent.override` | no joint commands/torques; no actuator interface; no plant-side safety/limits |
| **Physics plant** | capsule character controller, 20 Hz; no articulated bodies; kernel immutable | no joints/articulated physics, no IMU/contact, no 240/1000 Hz loop, no Rapier/Ammo/Cannon |
| **Launch** | `roles.json`, `brains/`, CLI args | no declarative node launch/remaps/params |
| **Bridge** | custom WS JSON | no rosbridge/ROS message types; no RViz/Foxglove/real-ROS path |
| **Package/build** | no workspaces; server doesn't import packages | moving host robot into `packages/bot-client` breaks host build; shared core needed |
| **Dual stacks** | host NPC brain (`bot-brain`+`shared/bots`) vs bot-client brain (`brain/nav/tactics`) | two robot stacks; new DAG nav only in bot-client; host NPCs lack it |
| **Proto/src** | nav/brain mirrored | a third copy risk when the core lands |

## 3. Design review of the proposed core

**Good as specified:** a Context/Bus holding typed topics, pub/sub with `createPublisher<T>`/`createSubscription<T>`, a
schema registry, services, actions (goal/feedback/result/cancel), parameters with change events, lifecycle states, a QoS
subset (reliability, history depth, transient-local), a `/clock` driven by the fixed engine timestep, and a declarative
launch. These are the right ROS 2 semantics and map to this tree.

**What to change/decide:**

1. **In-process middleware, not DDS.** A mini-ROS in TS should be an **RMW-like transport abstraction**: one
   in-process implementation, plus adapters for `memoryPair`, the arena WS, and optionally rosbridge. Do not implement
   DDS discovery/security; do not start another network stack. ROS 2's own docs describe DDS/Zenoh as replaceable
   middleware; a game needs determinism more than discovery.
2. **Deterministic executor on the engine tick.** Drain queues in a fixed order each tick; message ordering is part of the
   contract; no `Date.now`/`setTimeout` in robot nodes; `/clock` is the only time source; action timeouts use simulated
   time. Heavy nodes (planning, vision) run in workers with explicit message passing and results applied on the next
   tick — not ad-hoc timers.
3. **QoS subset:** for in-process, "reliable" is ordering + no drop; best-effort allows latest-only; history depth
   buffers last N; transient-local latches the last message for late subscribers. Deadline/liveliness can wait (goes with
   clock).
4. **Services vs actions:** route the existing commands correctly — `arm`, `reload`, `getkey`, `retrieve` are short
   services; `hunt`, `defend`, `patrol`, `assault`, `navigate`, `crossPortal` are **actions** (goal, feedback progress,
   result, cancel); `portalQueue`/`claims` are resource **services**; parameters are parameter services.
5. **TF:** a tree (one parent per frame), static + dynamic, time-stamped; `map→odom→base_link→lidar→camera` for a capsule
   bot; a full link/feet tree only for an articulated robot. The DAG/places map is not TF; TF is the robot's coordinate
   frames. `lookupTransform(target, source, time)` is the API; dynamic transforms from the plant/odometry; static from
   the robot description.
6. **Robot description:** JSON first (links/joints/limits/inertial/collision/visual), URDF-compatible subset later; for
   capsule bots: base_link + lidar + footprint; for humanoid/quadruped: full links/joints and limits; validate strictly,
   no unknown keys.
7. **Controllers:** a ros2_control-style `ControllerManager` + `ResourceManager` + hardware component interfaces
   (state/command, read/update/write). For capsule bots the "hardware" is the pawn: state = pose/velocity, command =
   `cmd_vel` (+ fire/use as separate actuators). Joint controllers/IMU/contact only when the plant has articulated
   bodies.
8. **Bridge:** rosbridge-compatible WebSocket (rosbridge_suite) for RViz/Foxglove/real ROS; exact ROS message type names
   (`geometry_msgs/msg/Twist`, `sensor_msgs/msg/Imu`, `sensor_msgs/msg/JointState`, `nav_msgs/msg/Odometry`,
   `tf2_msgs/msg/TFMessage`); the arena's own WS stays as the fast path; the bridge is optional and later.
9. **Launch:** `roles.json` + `brains/` are already a proto-launch (role, risk, params). A declarative `launch` should
   instantiate nodes, remap topics, set parameters, and choose in-process vs WS deployment.
10. **Package boundary:** `src/shared/robot` (or new workspace package) for the core/messages/TF/robot description;
    `src/server/robot-host.ts` for the plant bridge and in-process NPC nodes; `packages/bot-client` as the remote
    deployment; `src/client` as visualization only. No Node-only APIs in the core (fs/launch can be Node-side).

**Scope cuts for the first slice:** implement the core (bus, messages+schema, pub/sub+QoS, clock, params, lifecycle,
services, actions, launch); a **capsule bot** robot layer (base_link/lidar TF, cmd_vel controller, DAG range finder;
nav/portal actions); **skip** URDF, joints, IMU, foot contact, ros2_control, rosbridge and articulated physics until a
robot type requires them. The current plant has no articulation and runs at 20 Hz; a humanoid/quadruped needs a new
plant (Rapier/Ammo/Cannon or a kinematic stand-in) and a rate decision (20 Hz host vs 240/1000 Hz physics/controllers) —
that is a separate project, not the mini-ROS core.

## 4. Migration plan

| # | Step | Gate |
|---|---|---|
| **M0** | **Index + contract**: `Plant` interface (sensors/actuators/clock/world queries), message/topic/service/action map, robot-type decision, package boundary, determinism rules; no code | designer resolves robot type + package; topic/action names frozen |
| **M1** | **Mini-ROS core** in `src/shared/robot`: Context/Bus, typed messages + schema registry, pub/sub + QoS subset, services, actions, params + change events, lifecycle, `/clock`, executor on tick, launch; unit tests for ordering/QoS/cancel/lifecycle/time | deterministic test: two runs of the same tick script produce the same message trace |
| **M2** | **Services/actions migration**: map `arm/reload/getkey/retrieve` to services and `hunt/defend/patrol/assault/navigate/crossPortal` to actions; mailbox text → transport; feedback/cancel/result; portal queue/claims as resource services | commands keep behaviour; cancel works; live run logs action IDs |
| **M3** | **Plant bridge + first robot nodes**: host exposes sensor topics (pose, DAG scan, health, doors, pickups) and actuators (`cmd_vel`, fire/use); DAG range finder (`nav/dag-sensor`), TF (base/lidar), nav action (`nav/service`), follow/velocity controller, door blockers fixed; host NPCs and bot-client run the same nodes in-process vs WS | 8-bot nav gym: doors open/close, no collisions; action feedback; no `Date.now` in nodes |
| **M4** | **Launch/roles/params + host NPC migration**: replace `bot-brain`/`shared/bots` with the robot nodes for NPCs (or adapt); `brains/`/`roles.json` become launch params; remove dual stack | parity with NPC behaviour; one robot codebase |
| **M5** | **Articulated robot (if required)**: URDF/JSON description, full TF tree, joint state/command interfaces, IMU/contact/camera, ros2_control controllers, physics plant (Rapier/Ammo/Cannon), rate policy; **skip if capsule bots suffice** | a robot that walks/balances; joint telemetry; 20 Hz vs sub-step defined |
| **M6** | **rosbridge gateway** (optional): ROS message types, topic/service/action bridge; RViz/Foxglove | a real ROS client sees the robot; no change to the core |

## 5. Risks / open questions

1. **Robot type**: capsule bots vs humanoid/quadruped. This is the biggest scope fork; the current plant cannot do
   joints/IMU/contact and runs at 20 Hz. Decide before TF/URDF/ros2_control work.
2. **Package boundary**: `src/shared/robot` vs new workspace package vs `packages/bot-client`. The host cannot import
   bot-client today; moving host code there would be a build change and would not serve the browser client.
3. **Determinism**: wall-clock use (28 `Date.now`/`performance.now` sites in robot code), async sockets, worker threads;
   the clock and message order must be explicit before the bus is trusted.
4. **Message schema**: exact ROS types for the bridge, arena-specific types separate; versioning/validation; avoid a
   second ad-hoc protocol.
5. **Plant authority**: robot nodes never mutate the world; sensors/actuators are the only link; server authoritative.
6. **Dual brain stacks**: host NPC arbiter/GOAP vs bot-client JSON-policy/GOAP; unify or document the parity target.
7. **DAG navigation**: range finder + dynamic doors (fix `shutDoorBoxes` → `doorLeafBox` first), TF lidar frame, global
   place/portal route vs local gap follower, portal token service; the nav code already splits into node-like modules —
   wrap, don't rewrite.
8. **Prototype duplication**: `proto/` mirrors `src/`; the core must be single-source.
9. **Performance**: bus/message overhead, DAG scans (22 µs/ray), per-tick snapshots, QoS buffers; measure at 8–16 bots.
10. **Testing**: deterministic tick scripts, message-order tests, action cancel, lifecycle, TF time, launch; no
    wall-clock sleeps.

## 6. Sources

- ROS 2 concepts (QoS, actions, TF2, parameters, executors, lifecycle, topics/services):
  <https://docs.ros.org/en/rolling/ROS-Framework/interfaces/About-Actions.html>,
  <https://docs.ros.org/en/rolling/ROS-Framework/interfaces/topics/About-Quality-of-Service-Settings.html>,
  <https://docs.ros.org/en/rolling/ROS-Framework/interfaces/Working-with-interfaces/About-Tf2/About-Tf2.html>,
  <https://docs.ros.org/en/rolling/ROS-Framework/About-Parameters.html>
- ros2_control: <https://control.ros.org/rolling/doc/getting_started/getting_started.html> (controller manager,
  resource manager, hardware components, URDF tags)
- rosbridge: <https://github.com/RobotWebTools/rosbridge_suite>
- ROS 2 middleware/executors: <https://docs.ros.org/en/rolling/ROS-Framework/About-Middleware.html>,
  <https://docs.ros.org/en/rolling/ROS-Framework/client-libraries/About-Executors/About-Executors.html>
- URDF: <https://docs.ros.org/en/rolling/Capabilities/Simulation/URDF/URDF-Main.html>
- Physics options if articulated: Rapier <https://rapier.rs/>; Ammo/Bullet; Cannon (embedded in the arena plant, not the
  kernel).

`verified locally` — host/bot file inventory and line counts, the new `nav/` + `brain/` split, the no-workspace build
boundary, the command/action surface, the wall-clock sites, the DAG/dynamic door layer. `documented externally` — ROS 2
concepts (QoS, actions, TF2, parameters, lifecycle, middleware/executors, URDF), ros2_control, rosbridge.
`inferred` — the effort split (core vs TF/URDF/controllers), the rate/physics decision, and the migration effort.
