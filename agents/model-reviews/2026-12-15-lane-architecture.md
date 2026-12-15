# Model review — the designer's architecture and the R-series lane (2026-12-15)

**Source:** the operator's lane correction; the reissued 328/329; the 329 coder
HALT and `reports/329-review.md`; the research
`agents/research/2026-12-14-brain-refactor.md`.

## Finding

The designer initiated a lane violation: R0 (328) and R1 (329) were drafted in
the coder template, but R0 was executed by the bot-developer and R1 was a
bot-lane behaviour change that the coder correctly halted (the code was not in
`src/`; D20). The 328/329 files were reissued as bot tasks by the operator; the
original coder-templated files are at `logs/328-nav-gym.coder-template-original.md`
and `logs/329-nav-seam.coder-template-original.md`; the R1 migration is reserved
as 335. R2–R4 (330–332) are still coder-templated and remain a finding.

The deeper gap: the designer had lane rules but no architecture requirement.
The research's target is a layered hybrid — JSON policy + GOAP, a typed step
runtime, a navigation service (`Navigate(target)`, typed failures), an ORCA
follower, host-authoritative portal reservation — built as a Strangler Fig,
navigation first; the tunable heuristics belong in `brains/*.json` (and the
`brain-search.json` GA genome), not in step loops. A patch list is not a design.

## Decision

**D32 — the designer's architecture and the R-series lane.** The designer reads
the research, names the target architecture and the design pattern/OOP boundary,
and puts the tunable heuristics in JSON for the GA. R0–R4 prototypes are bot
tasks on proto/probe; the coder migration follows the published diff and is a
separate number (R1 → 335). A coder-templated prototype is a lane violation;
330–332 must be re-scoped before dispatch; the coder refactors, it does not
design the bot.

## Edits

| File | Change |
|---|---|
| `agents/designer-role.md` | Architecture section: the research is the source of the design; patterns/OOP; JSON/GA; Strangler Fig; R-series bot-first; the 328/329 correction and the 330–332 open. |
| `agents/coder-role.md` | The coder refactors the proven prototype; it does not design new bot behaviour (HALT, D20). |
| `agents/task-template.md` | Lane check at the top: a bot/brain/nav prototype uses `bot-task-template.md`; this template is the migration of a published diff. |
| `agents/bot-task-template.md` | New Architecture slot: the research/pattern/OOP boundary, the JSON/GA heuristics, the coder migration this POC feeds. |
| `agents/decisions.md` | D32. |
| `agents/model-reviews/2026-12-15-lane-architecture.md` | This review. |

## Open loops

1. **330–332 (R2–R4)** — still coder-templated; the designer must re-scope them
   to `agents/bot-task-template.md` before dispatch. The model's lane check now
   rejects a coder-templated prototype; it does not rewrite the files.
2. **POCS row 53** — the bot lane has corrected it to name R1–R4 as bot tasks on
   proto (observed in the working tree); the ledger is the bot lane's surface.
3. **328/329** — left in `plan/dsh-tasks/proposed/` for the operator to move.
4. **335** — the R1 migration is reserved; it is drafted only after the R1 bot
   task publishes `329-proto.diff`.
5. **The 2026-12-14 research** is the current architecture source; later
   research must be cited the same way; the designer does not invent a design
   when a research report owns the area.

## `modev` status

No code or KB change; `git diff --check` is clean. The model check is unaffected
by this review. The architecture's test gate stays the research's (gym metrics,
the R-series gates), not a new unit-test suite.
