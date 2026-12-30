# Glossary

> The ubiquitous language of the arena. A term here means the same thing in every
> layer; the source section is the authority.

*Last verified: 2026-12-30 @ 4be44fa.*

| Term | Definition | Source | Aliases |
|---|---|---|---|
| snapshot | The host→client state tree for one tick, rebuilt by `revive`/`asSnapshot` | `shared §13.1` | state frame, replication envelope |
| frame | A client→host protocol message parsed by `parseArenaFrame`; the browser's RAF callback is a *presentation frame* | `shared §2` | wire frame |
| tick | One 50 ms host update; the per-tick order is the contract | `host §2` | host step |
| claim | A host-mediated key ownership row with an owner and a TTL; the host is the arbiter | `host §13.2` | claim row, goal key |
| pawn | An entity the host moves; a player or bot controls one through a seat | `shared §13.6` | entity |
| seat | A connected player/bot slot on the host; the QA token opens the browser QA seat, the NPC/bot token opens a bot/NPC seat; the host auth-claim role wins | `host §13.3` | client seat |
| place | A named scene-graph location the planner routes to | `shared §13.2` | place id |
| portal | A scene-graph connection between places; a door is the common portal | `shared §13.2` | door portal |
| region | A baked nav region inside a place; routes and the follower use it | `shared §13.4` | nav region |
| interest radius | The per-session range the host replicates and snapshots | `host §13.3` | interest |
| envelope | The outer committed/replicated state the host and client exchange | `host §10` | replication envelope |
| cab | An elevator car with riders, stops and a room leaf | `shared §13.6` | elevator car |
| blocker | The live kernel obstacle a door parks while open | `host §5` | door blocker |
| bake | The offline scene compile (blueprint-scene) that produces placements, bounds and spawn points | `shared §13.2` | scene bake |
| live | A run against the operator's running host, as opposed to an offline test | `bot §6` | live run, trial |
| pinned | A single-source test pair recorded in the §11 table | `shared §11` | test pin |
| leak | A resource (seat, timer, body, listener) that outlives the session that made it | `host §13.5` | session leak |

| navigation seam | The one movement API the brain calls (`Navigate`/`NavTarget`/`NavState`); `nav/service.ts` | `bot §3` | Navigate, Navigator |
| portal queue | The per-door reservation queue (`PortalQueue`): one granted bot, FIFO within a priority, release grants the next, TTL | `bot §3` | reservation queue, door queue |
| team file | The closed per-seat JSON (`teams/team-*.json`) naming the model/brain and friend/foe | `bot §5` | team JSON |
| GA genome | The bounded `GENE_SPECS` whitelist the search mutates (`brains/brain-search.json`) | `bot §3` | genome, gene |
| navigation doctrine | The `doctrine.nav.*` JSON tuning (neighborDistM/timeHorizonS/portalZoneM/portalSpeedScale/stuckTicks) the R2 follower reads | `bot §3` | doctrine.nav, nav tuning |
| plan doctrine | The `doctrine.plan.*` JSON tuning (replanMs, the plan budgets, `exhaustedWaitMs` 1.5 s and `altStandPenaltyM` 1.0) the brain reads | `bot §3` | doctrine.plan, plan tuning |
| step runtime | The R3 per-run `Step` lifecycle owner (`brain/runtime.ts`): one instance per action/target, the committed-crossing suppression, the shared failed/stuck one retry and the persistent exhausted entry | `bot §3`; `bot §13.7` | StepRuntime, Step, R3 runtime |
| alternative stand | The R3d second stand action `standAlt:<key>` (shared `alternativeStandAction`) and its clear-ring point (`alternativeStandPoint`), chosen after the primary `standAt` one retry exhausts | `bot §3`; `shared §7` | standAlt, alternativeStandAction |
| velocity book | The per-run fixed-tick `VelocityBook` (`nav/velocity.ts`): sorted peer poses, the 1.0 m teleport rejection | `bot §13.6` | VelocityBook, velocity history |
| exact DAG | The raw static bake (`web/game/spatial-dag.json`, 7,080 triangles, 182 nodes, hash `e9499bc4`) served as the static geometry; the 1,654 AABBs remain the separate host collision set | `shared §6`; `shared §13.2`; `host §13.1` | raw DAG, static DAG |
| shared nav port | The 490 `planPath`/`planLegs`/grid/follower shared surface, removed by 496; the shared route/region/path/legs/follow files keep only the retained helpers | `shared §6`; `shared §13.4` | shared nav, grid port |
| dynamic blocker overlay | Queried on top of the static DAG: the shut-door `doorLeafBox`, the lift `elevatorDynamicBoxes`, mesh props and pawn capsules | `shared §6`; `shared §11` | dynamic overlay, lift boxes |
| DAG range-finder | The 412 `createDagRangeSensor`: full/sliding/attention fan, world-space surface cache and fresh dynamic overlay; the production bot follower local (486/489), no occupancy grid | `bot §3`; `bot §13.6` | 412 sensor, DAG nav sensor |
| gap planner | The 412 `createGapPlanner`: goal-in-gap, commit/hysteresis, final approach, 392 braking and 416 `escapeNow`; reports the 405 token-wait and never opens a door; production bot follower (486/489) | `bot §3`; `bot §13.6` | follow-the-gap |
| host NPC seat | A host agent (role != player) claimed by a bot-client hello; its id/place/team/loadout are preserved and it never takes a player pad (494) | `host §8`; `host §13.4`; `bot §3` | NPC seat, host NPC |
| NPC launcher | The 495 `ce-bot` host launcher (`npcLaunchSpecs`/`npcPatrolPlaces`): one child per host NPC, the 504 team patrol places rotated by seat; `--no-npcs`/token; the 505/506/507/508 stack is in src | `host §8`; `host §13.2` | launcher, host NPC instances |
| wander mission | The 505 standalone `npc-default` goal set (`wander`/`escape`/`evade`/`fightback`) and `runWanderMission`; the 506 `npc` role owns it even with a team `patrol` argv; team/soldier seats keep patrol | `bot §3`; `bot §11` | npc wander, runWanderMission, wander |
| blockedBy | The named host collision blocker (`BlockedBy`) mapped from the kernel's `lastBlocker`; the live snapshot field is distinct from the welcome's connect-time field | `host §12`; `shared §13.2` | collision blocker, lastBlocker |
| team gate | The 419 rank-ordered `crossPortal` chain: the lead rank 0 requests first; each follower waits on the previous rank's done claim before its 405 token | `bot §3`; `bot §11` | rank gate, 419 gate |
Term drift is a finding: if a section renames a term, this table is updated in the
same pass and the `kb-index`/`kb-section-refs` lints keep the links honest.
