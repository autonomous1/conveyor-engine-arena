# Risks and technical debt

> The open gaps that have a home, folded from the §14 quirks lists and the K2
> matrix. Each row names the evidence, the owner and the next action; the risks
> are linked, not copied.

*Last verified: 2026-12-30 @ 4be44fa.*

| Risk | Evidence | Owner | Next action |
|---|---|---|---|
| **Host live quirks** — spawn collision, kit/pose reuse, a stale seat, the door-replan livelock, the consumed weapon, ammo accounting, the kit surviving death, door use toggling, the elevator-room prop, seat counts | `host §14` (dated 2026-11-19; the live reports) | operator + coder | Known workarounds; task 81 is the elevator product fix; a run that hits one records evidence, not a new discovery |
| **Bot live gaps** — the 415/416 0-collision gate, the 484/486/488 wall tables, the 505 no-target (minTargets 2), the 507 target threshold, the 486 hunt timing, the 508 thin-entry red (`brain.ts` 1,544 lines vs ~1,200) and the 13 pre-existing bot-scope reds; the 420 gene-set cap (52 > 50); the 508 host-NPC stack is the 505 npc-default/506 missionForRole/507 wander command in `src`, with the 495 launcher and 498 CLI; the 496 removed the old host bot brain/sense and shared nav port; the 507 `--npc` combined shell is a probe; the 495 4v4 `team c` and 485 wall remain; the message sender has no unit test and a rejected message is silent | `bot §14`; the 2026-12-30 reports | bot-developer + coder + model developer | the 485 wall; 415/416; 486 hunt timing; 505 no-target; 508 thin-entry; 420 cap; the host-NPC production parity |
| **58 door-lock disagreements** — the scene-graph portals and the compiled doors disagree on 58 locks at load; "the doors file wins" is the current rule | `agents/research/2026-12-04-portal-crossing-diagnosis.md` §D | coder / scene bake | Reconcile at load or re-bake the scene graph; the graph is advisory (`shared §13.2`) |
| **KB split debt** — the bot is split (`bot-flow`/`bot-model`/`bot-kb` index); its two never-written sections are declared `absent`; the measurement tables (`host §11`, `client §11`) are prose, not rows; `test/kb-symbols.test.ts` still lists only the pre-split `client-kb.md` | `agents/sections.json`; the K2 journal | model developer + coder | Keep the two never-written sections absent by design; a `kind: measurement` row type is the later measurement task |
| **39 untagged KB gaps** — 39 code `@invariant` tags have no KB row (the newer nav/brain/bot tags); the coverage is 64/1294 exports (4.9%) | `agents/KB-TRACE.md` gaps table; the K5 health | model developer | The K5 coverage ratchet (D29) is in; the tag coverage is reported, not gated; add rows where the behaviour matters or re-baseline deliberately |
| **Mermaid is text only** — the diagrams are not rendered in the client or checked by a browser | the K3 diagrams in `client §1`, `host §2`/`§5`, `shared §2`, `host §13.4` | model developer | Read the text; a renderer check is out of scope |

**Not a risk view:** the quality numbers are in `KB-QUALITY.md`; the external
boundaries in `KB-CONTEXT.md`; the trace gaps in `KB-TRACE.md`. This view folds
the open items so a reader does not have to find them in the §14 prose.
