# KB entry map

> One page to enter the arena KB: the two halves of each layer, the five
> cross-layer views, the trace matrix and three task recipes. A task's Knowledge
> base slot still names one section; start here when it names none.

*Last verified: 2026-12-27 @ 38d5b62.*

## Start here

1. **A task names a section.** Query it:
   `node packages/modev/cli.mjs query section <host|shared|client|bot> <§N>`.
   The slot is the entry point, not the limit; query further sections the task needs.
2. **No section named.** Read the layer's flow half, then its model half (the
   flow says *what runs*, the model says *what state it owns* and what is true).
3. **A cross-layer question** (who owns what, what crosses the boundary, what a
   term means, what the numbers are, what is at risk): read the matching view
   below, then follow its section links.

The section numbers are the API; `agents/sections.json` declares every one
(`active`, `retired`, `absent`). Never read `agents/codemap.md` as a document —
query a symbol instead.

## The layer halves

| Layer | File | Lines | What it is |
|---|---|---|---|
| host | [`host-flow.md`](host-flow.md) | 284 | boot, the 20 Hz tick, ownership, collision, doors, elevators, hitscan, bots, health, the exact DAG/blockedBy overlay, the match telemetry, the snapshot path |
| host | [`host-model.md`](host-model.md) | 281 | the hot-path table, the invariant index (including the blockedBy telemetry), the state model, the quirks, the layer map |
| shared | [`shared-flow.md`](shared-flow.md) | 245 | the layer map, the wire, the data model, geometry, movement, nav (the exact DAG + dynamic overlay, portal rule/aperture), bots (the R3d stand alternative), determinism |
| shared | [`shared-model.md`](shared-model.md) | 224 | the invariant index and test pins, the exact DAG/dynamic blocker state, the cross-layer contract |
| client | [`client-flow.md`](client-flow.md) | 159 | boot, the frame loop, snapshot intake, presentation, scene, input, HUD, audio, effects, QA |
| client | [`client-model.md`](client-model.md) | 165 | the frame budget, the invariant index, the client state model, the layer map |
| bot | [`bot-flow.md`](bot-flow.md) | 291 | connect, world, the brain (the R1 nav seam, the R2 ORCA follower/`doctrine.nav`, the R3 step runtime and R4 split, the 412 DAG gym, the hunt/cover/arm), missions, the 22 commands/team JSON, drivers, determinism, single sources |
| bot | [`bot-model.md`](bot-model.md) | 166 | the invariant index, the layer map, the state model §13 (the navigation service §13.6, the 412 DAG state, the step runtime §13.7), open gaps |

## The views

| View | File | Lines | What it is |
|---|---|---|---|
| Context & scope | [`KB-CONTEXT.md`](KB-CONTEXT.md) | 61 | the external boundaries, the trust boundary and the C4-ish context/container |
| Deployment | [`KB-DEPLOYMENT.md`](KB-DEPLOYMENT.md) | 53 | the processes, ports, environment, static trees and the deployment diagram |
| Quality | [`KB-QUALITY.md`](KB-QUALITY.md) | 26 | the frame/tick/plan and navigation-readiness budgets (including the partial DAG nav) and the gate cadence, each linked to its source |
| Glossary | [`KB-GLOSSARY.md`](KB-GLOSSARY.md) | 44 | the ubiquitous language: snapshot, frame, tick, claim, pawn, seat, place, portal, region, exact DAG, blockedBy, step runtime… |
| Risks | [`KB-RISKS.md`](KB-RISKS.md) | 20 | the folded §14 gaps, the 58 lock disagreements, the KB split debt and the 41 trace gaps |

## Supporting files

- [`KB-TRACE.md`](KB-TRACE.md) — the generated 224-row traceability matrix: the
  invariant rows, the summary and the code-tag gaps (K2).
- [`KB-GRAPH.json`](KB-GRAPH.json) — the generated typed graph: 224 nodes, the
  section summaries and the relations; `query relation`/`query summary` read it (K4).
- [`decisions.md`](decisions.md) — the design rationale (D1–D33); a row's `D#`
  link resolves here.
- [`research/`](research/) — the dated external-source reviews, including the
  KB representation review that proposed these views.
- [`model-reviews/`](model-reviews/) — the model developer's journals (K1, K2,
  K3, and the per-session reviews).
- `packages/modev/` — the lints, the query CLI and the generator; `README.md`
  there is the reference.

## Task recipes

### Adding a state field

Read `shared §13` (the cross-layer contract) and the owning layer's `§13` row
(`host §13`, `client §13`, `bot §13`). Add the row to
`packages/modev/data/<layer>-model.yaml` with its ID and trace links, run
`npm --prefix packages/modev run generate -- --write`, then `verify`. Update the
line budget in this index if the file's line count changed.

### Adding a wire frame

Read `shared §2` (the wire and the trust boundary), then `shared §13.1` (the
parse/send row) and the owning layer's `§13.1` (`host §13`, `client §13`). A new
frame is a parser + a state row + a test pin; the trace link goes in the YAML
row, not in this view.

### Adding a bot goal

Read `bot §3` (the mission loop and the planner), then `shared §2` for the order
frame and the `packages/bot-client/tests/POCS.md` ledger for the behaviour the
run must prove. The live proof is the runs table; the coder's port is a separate
task.

## Updating this map

The line budgets above are **the file's current line count**, checked by
`kb-index`; any KB edit that changes a line count updates this table in the same
pass. The 312-line cap is `kb-length`; the anchor is `kb-verified`; the matrix is
`kb-matrix`. Do not add a § section to this index — it is the map, not a view.
