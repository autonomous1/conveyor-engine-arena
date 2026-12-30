# Bot-client knowledge base — index

`bot-kb.md` is split in two (2026-12-17) so each read stays inside the window
(the 78% rule in `agents/model-developer-role.md`). The section numbers are the
pre-split ones: a task that names `bot-kb` §13 still resolves, and the table
below is the only mapping.

| Sections | File | Read it for |
|---|---|---|
| §1–§8 | `agents/bot-flow.md` | connect, the world model, the brain (the 486-489 DAG production nav, the 491-508 host NPC stack, the R3 step runtime/R4 split, the hunt/cover/arm), missions (incl. wander), the 23 command names/team JSON, the driver lane, determinism, single sources |
| §11–§14 | `agents/bot-model.md` | the invariant index, the layer map, the state model §13 (host seat, the DAG state, the R3 step runtime (`bot §13.7`), NPC wander), the open gaps |

The bot is the headless seat over the host's WebSocket; the 495 launcher runs
the same stack as the 8 host NPC instances. The lane state is `bot-model.md` §13.
`agents/shared-kb.md` is the cross-layer index; the `packages/bot-client/tests/POCS.md`
ledger holds the proven behaviours.

The two middle sections are absent by design (no heading). A **Knowledge base**
slot names one half, not both: `bot-flow` §3 for the navigation/hunt flow and
the DAG/host-NPC mission flow, `bot-model` §13.6 for the navigation-service
state and §13.7 for the step runtime.
