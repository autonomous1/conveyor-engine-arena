# Risks and technical debt

> The open gaps that have a home, folded from the §14 quirks lists and the K2
> matrix. Each row names the evidence, the owner and the next action; the risks
> are linked, not copied.

*Last verified: 2026-12-05 @ a5d6c6b.*

| Risk | Evidence | Owner | Next action |
|---|---|---|---|
| **Host live quirks** — spawn collision, kit/pose reuse, a stale seat, the door-replan livelock, the consumed weapon, ammo accounting, the kit surviving death, door use toggling, the elevator-room prop, seat counts | `host §14` (dated 2026-11-19; the live reports) | operator + coder | Known workarounds; task 81 is the elevator product fix; a run that hits one records evidence, not a new discovery |
| **Bot live gaps** — the message sender has no unit test, a rejected message is silent, the door thread (`1.5 / 0.25 / 0.4 / 0.27`) has no offline suite, the shut-near-side stand can still wedge | `bot §14` | bot-developer + coder | Live runs for the thread; a msgReject frame and a sender test are follow-ups |
| **58 door-lock disagreements** — the scene-graph portals and the compiled doors disagree on 58 locks at load; "the doors file wins" is the current rule | `agents/research/2026-12-04-portal-crossing-diagnosis.md` §D | coder / scene bake | Reconcile at load or re-bake the scene graph; the graph is advisory (`shared §13.2`) |
| **KB split debt** — the bot KB's two never-written sections are declared `absent`; the measurement tables (`host §11`, `client §11`) are prose, not rows; `test/kb-symbols.test.ts` still lists only the pre-split `client-kb.md` | `agents/sections.json`; the K2 journal | model developer + coder | Keep §9–§10 absent by design; a `kind: measurement` row type is the later measurement task; the symbol list is the coder's |
| **20 untagged KB gaps** — 20 code `@invariant` tags have no KB row (the brain door-step symbols and the newer brain/bot tags) | `agents/KB-TRACE.md` gaps table (K2) | model developer | The coverage gate is research item 8; the matrix keeps reporting the gaps until then |
| **K4 not started** — the relation graph, `query relation` and section summaries | `agents/research/2026-12-05-kb-representation-review.md` K4 row | model developer | K4; the K2 YAML `relations` are the seed |
| **Mermaid is text only** — the diagrams are not rendered in the client or checked by a browser | the K3 diagrams in `client §1`, `host §2`/`§5`, `shared §2`, `host §13.4` | model developer | Read the text; a renderer check is out of scope |

**Not a risk view:** the quality numbers are in `KB-QUALITY.md`; the external
boundaries in `KB-CONTEXT.md`; the trace gaps in `KB-TRACE.md`. This view folds
the open items so a reader does not have to find them in the §14 prose.
