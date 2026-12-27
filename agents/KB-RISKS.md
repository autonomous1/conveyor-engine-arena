# Risks and technical debt

> The open gaps that have a home, folded from the §14 quirks lists and the K2
> matrix. Each row names the evidence, the owner and the next action; the risks
> are linked, not copied.

*Last verified: 2026-12-27 @ 38d5b62.*

| Risk | Evidence | Owner | Next action |
|---|---|---|---|
| **Host live quirks** — spawn collision, kit/pose reuse, a stale seat, the door-replan livelock, the consumed weapon, ammo accounting, the kit surviving death, door use toggling, the elevator-room prop, seat counts | `host §14` (dated 2026-11-19; the live reports) | operator + coder | Known workarounds; task 81 is the elevator product fix; a run that hits one records evidence, not a new discovery |
| **Bot live gaps** — the message sender has no unit test, a rejected message is silent; the R1 gate/POCS row 56 landed; the R2 coder migration/functional exit is in (351), the R2d contacts/wall above the R1, the 0/0.5/stuck before R5; the R3 functional exit (355/359) left corridor 15/16 and the final 0/0.5/stuck before R5; the R4 split is in (361) and the 362 product-`src` parity is met; the 412 DAG range-finder/gap is partial and gym/probe only (the production brain still uses the shared route/grid and R2 follower; the 467 migration and 468 rescope are in; 415 arm/416 safety/outside and the 466 4/4 code=0/2-bot gate are open; the 469 proto beginStand guard is not migrated and its witness reach is blocked by the 409 dead zone; 470 follower spike next); the 334/346/347/339 follow-ups and the cover-fire tempo/G2 gate are open | `bot §14`; the 2026-12-14 brain-refactor research; the 2026-12-27 nav reports | bot-developer + coder + model developer | the R5 333 readiness gate; the 470 follower spike; the 346/347/339 routes; the GA tuning |
| **58 door-lock disagreements** — the scene-graph portals and the compiled doors disagree on 58 locks at load; "the doors file wins" is the current rule | `agents/research/2026-12-04-portal-crossing-diagnosis.md` §D | coder / scene bake | Reconcile at load or re-bake the scene graph; the graph is advisory (`shared §13.2`) |
| **KB split debt** — the bot is split (`bot-flow`/`bot-model`/`bot-kb` index); its two never-written sections are declared `absent`; the measurement tables (`host §11`, `client §11`) are prose, not rows; `test/kb-symbols.test.ts` still lists only the pre-split `client-kb.md` | `agents/sections.json`; the K2 journal | model developer + coder | Keep the two never-written sections absent by design; a `kind: measurement` row type is the later measurement task |
| **41 untagged KB gaps** — 41 code `@invariant` tags have no KB row (the newer nav/brain/bot tags); the coverage is 47/1320 exports (3.6%) | `agents/KB-TRACE.md` gaps table; the K5 health | model developer | The K5 coverage ratchet (D29) is in; the tag coverage is reported, not gated; add rows where the behaviour matters or re-baseline deliberately |
| **Mermaid is text only** — the diagrams are not rendered in the client or checked by a browser | the K3 diagrams in `client §1`, `host §2`/`§5`, `shared §2`, `host §13.4` | model developer | Read the text; a renderer check is out of scope |

**Not a risk view:** the quality numbers are in `KB-QUALITY.md`; the external
boundaries in `KB-CONTEXT.md`; the trace gaps in `KB-TRACE.md`. This view folds
the open items so a reader does not have to find them in the §14 prose.
