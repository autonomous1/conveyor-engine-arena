# Model review — the KB refresh after the door work, and the staleness anchor (2026-12-05)

## 1. Scope

Read: `plan/dsh-tasks/reports/review-2026-12-05-kb-staleness.md` (the worklist),
`agents/bot-kb.md` §3/§13/§14, `agents/shared-model.md` §13, `agents/host-model.md`
§13, `agents/README-dsh.md`, and the source behind the door claims:
`packages/bot-client/src/brain.ts` (`queueGate`, `crossingArm`, `crossingGuard`,
`walkCell`, `pickupHeld`, `landingStand`, `shutNearStand`, the thread,
`nearestFreeCell`), `src/shared/nav/follow.ts` (`doorPassage`), and
`web/game/arena.game.json` `player.radius`.

Changed: `agents/bot-kb.md`, `agents/shared-model.md` (generated from
`packages/modev/data/shared-model.yaml`), `agents/host-model.md`,
`agents/README-dsh.md`, `agents/task-template.md`, `agents/decisions.md` (D24),
the seven `Last verified` markers, `packages/modev/lints/kb-verified.mjs`,
`packages/modev/self-check.mjs`, `packages/modev/README.md`. No `src/`, arena
`test/` or kernel edit.

## 2. Findings

1. **The bot KB did not mention the door work that dominated 244–272.** `bot-kb`
   §3 described the planner, budgets and combat but not `queueGate`, the crossing
   guard, the walk cell, `landingStand`, `shutNearStand`, the thread or the
   de-wedge; §13 had no door-claim/queue state; §14 had no gap for the thread.
   Every gate was green because none reads a claim. Layer: KB content. Action:
   a **The door step (244–272)** subsection in §3, four state rows in §13.3, two
   gaps in §14.

2. **The shared model lacked the two facts the door fix depends on.** The passage
   (`doorPassage`, `nav/follow.ts`: exact wall gap − 5 mm inset, never wider than
   the gap) and the 0.40 m player capsule (`arena.game.json` `player.radius`,
   compiled at `game-manifest.ts` `player.radius`) were not rows. Layer: KB
   content (generated). Action: YAML rows `KB-shared-13.2-7` and
   `KB-shared-13.4-16`; regenerate (65 → 67 records).

3. **The host's claim row named only goal keys.** The `door:<team>:<door id>` key
   now shares the same `claimHost` table, and the row said "goal key" only.
   Layer: KB content. Action: the row is now "claims (goal and door)" with both key
   forms.

4. **Nothing recorded when a KB file was last looked at.** `modev drift` and the
   lints check symbols, files, size, refs and counts — not semantics, not age. The
   review's root cause. Layer: process. Action: `*Last verified: date @ commit.*`
   on each content file, a `kb-verified` lint (missing or > 120 days), and a
   self-check fixture.

5. **No task asked for a KB delta.** The template had a **Knowledge base** slot
   (what to read) but no slot for what the change makes wrong. Layer: template.
   Action: **KB delta** slot + D24 ("the coder reports it, the model dev lands it,
   `none` on a behaviour change is a review finding").

6. **`README-dsh` stopped at the model pipeline's pre-K1 state.** Layer: pipeline
   doc. Action: a 2026-12-05 section with the data/generated split, the anchor, the
   client split, the refresh scope and the open loops.

Honest scope note: this pass **re-audited** `bot-kb`, `shared-model`, `host-model`,
`client-flow`/`client-model` (read at K1) and edited `README-dsh`; `host-flow` and
`shared-flow` were **not** re-audited, so their markers stay at their last real
pass (`2026-11-27 @ c867dd3`, `2026-11-21 @ c2d823c`) rather than being stamped
with today's date. A lint green is not a verification.

## 3. Edits

| File | Change |
|---|---|
| `agents/bot-kb.md` | §3 "The door step (244–272)" (queue/crossing/walk cell/landing/shut-near-side/thread/de-wedge + tests); §13.3 four state rows; §14 two gaps |
| `packages/modev/data/shared-model.yaml` | +2 rows (player capsule, door passage) |
| `agents/shared-model.md` | regenerated (67 records; the two rows) |
| `agents/host-model.md` | the claims row now names goal and door keys |
| `agents/README-dsh.md` | 2026-12-05 section: the model pipeline, the anchor, the refresh scope, open loops |
| `agents/task-template.md` | **KB delta** slot |
| `agents/decisions.md` | **D24** |
| 7 KB files | `*Last verified: …*` lines (two kept at their last real pass) |
| `packages/modev/lints/kb-verified.mjs` | new lint |
| `packages/modev/self-check.mjs` | a fifth fixture (unverified file → one finding) |
| `packages/modev/README.md` | the lint row and the five-fixture self-check |

## 4. Task proposals

- **Coder (carry-over):** `test/kb-symbols.test.ts`'s `KBS` list still names only
  `client-kb.md`; add `client-flow.md`/`client-model.md`.
- **K2 (designer):** migrate the host/client/bot rows into the YAML; the pilot's
  shape is the template and the data home is D23's open question.
- **Later (model):** the research §8 coverage lints — every exported symbol
  referenced by ≥1 row, every invariant row pinned or deferred, every `D#`
  resolvable — remain **proposals**; they need a coverage definition before a
  gate, and D24's anchor is the cheap half.

## 5. Open loops

- `host-flow`/`shared-flow` are anchored but not re-audited; their §5/§6 door and
  elevator prose predate 244 and the next audit should read them (the review's §4
  rows for host/client beyond the door claims).
- The client's `player.radius` use (0.40) is a manifest fact, not a client
  container; `client-model` §13 was not changed beyond the K1 split.
- The agent-alley mirror still waits for the profile pass (now including the
  `kb-verified` lint and the **KB delta** slot).
- `test/kb-symbols` (above); the coverage-lint proposals (above).

## 6. `modev` status

- `npm --prefix packages/modev run verify` — green: **seven lints**
  (`kb-count-claims`, `kb-generated`, `kb-length`, `kb-registry`, `kb-schema`,
  `kb-section-refs`, `kb-verified`), self-check **5 fixtures**, **16 tests**.
- `npm run modev:check` (root) — green.
- `node packages/modev/validate.mjs` — `OK — 8 sections, 67 records, budget 312`.
- `node packages/modev/generate.mjs` — `agents/shared-model.md is current`;
  `npm run modev:check` green after the marker and row edits.
