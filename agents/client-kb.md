# Client knowledge base — index

`client-kb.md` is split in two (2026-12-05) so each read stays inside the window
(the 78% rule in `agents/model-developer-role.md`). The section numbers are the
pre-split ones: a task that names `client-kb` §13 still resolves, and the table
below is the only mapping.

| Sections | File | Read it for |
|---|---|---|
| §1–§10 | `agents/client-flow.md` | boot, the frame loop, snapshot intake, presentation, scene, input, HUD, audio, effect pools, diagnostics |
| §11–§14 | `agents/client-model.md` | the frame budget §11, the invariant index §12, the state model §13, the layer map §14 |

The client predicts only the camera and its own visual step; every other value
comes from a host frame. `agents/host-kb.md` and `agents/shared-kb.md` are the
other indexes.

A **Knowledge base** slot names one half, not both: `client-flow` §2 for the frame
order, `client-model` §13 for the containers.
