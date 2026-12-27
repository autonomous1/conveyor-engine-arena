# Quality requirements

> The numbers the arena is judged by, each with the section that owns it. This
> view never copies a measurement's value; it links the row.

*Last verified: 2026-12-27 @ 38d5b62.*

| Quality | Requirement | Source | Checked by |
|---|---|---|---|
| Frame budget | 16.7 ms per frame at 60 Hz; each per-frame operation is measured or statically bounded | `client §11` | the frame-budget table; the client frame loop |
| Host tick | 20 Hz (50 ms) tick; the per-tick order is a contract | `host §2` | `TICK_MS`; the tick order tests |
| Snapshot cadence | At most one snapshot per client per tick (20/s), with backpressure | `host §10` | the snapshot path and its tests |
| Plan budgets | Safety plan 600 ms, threat plan 1 500 ms, cold plan 4 000 ms; periodic replan 5 s | `bot §3` | `DEFAULT_DOCTRINE`; `bot-brain-json.test.ts` |
| Navigation readiness | 0 bot-bot/bot-wall collisions per 100 m; 0 stuck > 5 s; route retry < 1%; no replans inside a committed crossing (the R3 runtime suppresses the four protected reasons while the crossing is committed); 8 bots through one 1.07 m door ≥ 0.5 bot/s; the gym is the gate; the R3 exit is functional (355/359) with the R4 split in (361) and the R4 product-`src` parity met (362); the corridor 15/16 and the 0/0.5/stuck readiness remain the final gate before R5. **The 412 DAG range-finder/gap is partial and gym/probe only**: the production brain still uses the shared route/grid and R2 follower; the 467 466-hunk migration is in `src`, the 468 test rescope is 39/35/4, and the 415 arm/416 safety/outside tests and the 466 4/4 code=0/2-bot gate remain open. The 469 proto beginStand guard is not migrated; its witness reach is blocked by the 409 terminal brake's 0.70 m dead zone, and 470 is the follower spike (2026-12-27) | `bot §3`; `bot §14`; the 2026-12-14 brain-refactor research §6; the 2026-12-27 nav reports | `test/nav-gym-baseline.test.ts`; `packages/bot-client/tests/nav-gym.ts`; the 412/466/469 gates |
| Read window | A KB file is ≤ 312 lines (78% of a 400-line window) | model-developer brief | `kb-length` |
| Test cadence | The scoped test loop has a 15-minute budget and a two-fix stop (D31); the full `npm test` is the merge gate on push/PR and every two hours | `agents/AGENTS.md`; D30/D31 | CI; the coder's report records the loop |
| Trust boundary | Inbound frames untrusted; host snapshots trusted but unvalidated | `shared §2` | the parser and `asSnapshot` tests |
| Determinism | The brain, sensor and planner take a clock/RNG; the injected `now` (291/299); no hidden clock in the lane | `bot §7` | the live-loop replays; no unit gate |

The quality view is deliberately **source-linked, not source-copied**: a change
to a budget moves the owning section, and this table keeps pointing at it. The
only count that is not restated is the full test-suite size — it has no
machine-readable source to gate, so the cadence is the requirement, not a number.

Read next: `KB-INDEX.md`; the surface-specific numbers are in `client §11`,
`host §2`, `bot §3` and the `agents/AGENTS.md` Rules.
