# Quality requirements

> The numbers the arena is judged by, each with the section that owns it. This
> view never copies a measurement's value; it links the row.

*Last verified: 2026-12-30 @ 4be44fa.*

| Quality | Requirement | Source | Checked by |
|---|---|---|---|
| Frame budget | 16.7 ms per frame at 60 Hz; each per-frame operation is measured or statically bounded | `client §11` | the frame-budget table; the client frame loop |
| Host tick | 20 Hz (50 ms) tick; the per-tick order is a contract | `host §2` | `TICK_MS`; the tick order tests |
| Snapshot cadence | At most one snapshot per client per tick (20/s), with backpressure | `host §10` | the snapshot path and its tests |
| Plan budgets | Safety plan 600 ms, threat plan 1 500 ms, cold plan 4 000 ms; periodic replan 5 s | `bot §3` | `DEFAULT_DOCTRINE`; `bot-brain-json.test.ts` |
| Navigation readiness | 0 bot-bot/bot-wall collisions per 100 m; 0 stuck > 5 s; route retry < 1%; no replans inside a committed crossing (the R3 runtime suppresses the four protected reasons while the crossing is committed); 8 bots through one 1.07 m door ≥ 0.5 bot/s; 0/0.5/stuck readiness before R5. The bot point nav is the 486-489 DAG (`planPointDag`/`planDagLegs`, the 412 sensor/gap production); the 496 removed the shared `planPath`/`planLegs`/grid/follower port and the 490 shared DAG route; the 505/506/507/508 host NPC wander stack is in `src`. **The 415/416 0-collision gate, the 484/486/488 wall tables, the 505 no-target (minTargets 2), the 507 target threshold, the 486 hunt timing and the 508 thin-entry red remain open (2026-12-30).** | `bot §3`; `bot §14`; the 2026-12-30 reports | `test/nav-gym-baseline.test.ts`; `packages/bot-client/tests/nav-gym.ts`; the 415/416, 485 wall and 508 bot split |
| Read window | A KB file is ≤ 312 lines (78% of a 400-line window) | model-developer brief | `kb-length` |
| Test cadence | The scoped test loop has a 15-minute budget and a two-fix stop (D31); the full `npm test` is the merge gate on push/PR and every two hours | `agents/AGENTS.md`; D30/D31 | CI; the coder's report records the loop |
| Trust boundary | Inbound frames untrusted; host snapshots trusted but unvalidated | `shared §2` | the parser and `asSnapshot` tests |
| Genome cap | `GENE_SPECS` <= 50 (420); current 52 (the 470 A `creepFloor` is the latest) | `bot §3`; the 471/508 reports | `test/bot-brain-genome.test.ts` |
| Thin entry | the 355 `brain.ts` entry budget (~1,200 lines); the 508 migration is 1,544 lines (red) | `bot §3`; the 508 report | `test/bot-brain-split.test.ts` |
| Determinism | The brain, sensor and planner take a clock/RNG; the injected `now` (291/299); no hidden clock in the lane | `bot §7` | the live-loop replays; no unit gate |

The quality view is deliberately **source-linked, not source-copied**: a change
to a budget moves the owning section, and this table keeps pointing at it. The
only count that is not restated is the full test-suite size — it has no
machine-readable source to gate, so the cadence is the requirement, not a number.

Read next: `KB-INDEX.md`; the surface-specific numbers are in `client §11`,
`host §2`, `bot §3` and the `agents/AGENTS.md` Rules.
