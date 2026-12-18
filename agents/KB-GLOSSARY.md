# Glossary

> The ubiquitous language of the arena. A term here means the same thing in every
> layer; the source section is the authority.

*Last verified: 2026-12-18 @ 3870b9f.*

| Term | Definition | Source | Aliases |
|---|---|---|---|
| snapshot | The host→client state tree for one tick, rebuilt by `revive`/`asSnapshot` | `shared §13.1` | state frame, replication envelope |
| frame | A client→host protocol message parsed by `parseArenaFrame`; the browser's RAF callback is a *presentation frame* | `shared §2` | wire frame |
| tick | One 50 ms host update; the per-tick order is the contract | `host §2` | host step |
| claim | A host-mediated key ownership row with an owner and a TTL; the host is the arbiter | `host §13.2` | claim row, goal key |
| pawn | An entity the host moves; a player or bot controls one through a seat | `shared §13.6` | entity |
| seat | A connected player/bot slot on the host; the bot token opens one `qa` seat | `host §13.3` | client seat |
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
Term drift is a finding: if a section renames a term, this table is updated in the
same pass and the `kb-index`/`kb-section-refs` lints keep the links honest.
