# Quality requirements

> The numbers the arena is judged by, each with the section that owns it. This
> view never copies a measurement's value; it links the row.

*Last verified: 2026-12-05 @ a5d6c6b.*

| Quality | Requirement | Source | Checked by |
|---|---|---|---|
| Frame budget | 16.7 ms per frame at 60 Hz; each per-frame operation is measured or statically bounded | `client §11` | the frame-budget table; the client frame loop |
| Host tick | 20 Hz (50 ms) tick; the per-tick order is a contract | `host §2` | `TICK_MS`; the tick order tests |
| Snapshot cadence | At most one snapshot per client per tick (20/s), with backpressure | `host §10` | the snapshot path and its tests |
| Plan budgets | Safety plan 600 ms, threat plan 1 500 ms, cold plan 4 000 ms; periodic replan 5 s | `bot §3` | `DEFAULT_DOCTRINE`; `bot-brain-json.test.ts` |
| Read window | A KB file is ≤ 312 lines (78% of a 400-line window) | model-developer brief | `kb-length` |
| Test cadence | Scoped loop per task; full `npm test` on push/PR and every two hours | `agents/AGENTS.md` | CI; no full-suite count is written here |
| Trust boundary | Inbound frames untrusted; host snapshots trusted but unvalidated | `shared §2` | the parser and `asSnapshot` tests |
| Determinism | The brain, sensor and planner take a clock/RNG; no hidden clock in the lane | `bot §7` | the live-loop replays; no unit gate |

The quality view is deliberately **source-linked, not source-copied**: a change
to a budget moves the owning section, and this table keeps pointing at it. The
only count that is not restated is the full test-suite size — it has no
machine-readable source to gate, so the cadence is the requirement, not a number.

Read next: `KB-INDEX.md`; the surface-specific numbers are in `client §11`,
`host §2`, `bot §3` and the `agents/AGENTS.md` Rules.
