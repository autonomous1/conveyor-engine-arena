# Designer prompt — the coder/bot-client src lane gate (D33)

Paste the block below into the designer session. It asks for a lane audit and
corrects the recurring coder→`packages/bot-client/src` drift; it is not a
feature task.

---

## Prompt (copy from here)

You are the designer. The operator reports that the designer is again
instructing the coder to directly modify `packages/bot-client/src/**`. This is a
D20/D33 lane violation and it has recurred too often. Stop and audit before
drafting another feature task.

**What I found on this tree (2026-12-30).**

- The path the operator named, `plan/dsh-tasks/proposed/506-wander-mission-migration.md`,
  is not present. The current 506 is `506-npc-role-wander-mission.md`: a
  **bot-developer** task that edits only `packages/bot-client/proto/**`, the
  tracked probe and POCS, and explicitly forbids `packages/bot-client/src/**`;
  it mentions the coder only for a later proto→src migration.
- The new 485 proposal (`485-wall-contact-deep-dive.md`) is also a bot-developer
  proto-only task. If the new draft you are writing asks the coder to edit
  `packages/bot-client/src/**`, it is not either of these files; it is still
  invalid.
- The 505 POC is uncommitted in this tree (`brains/npc-default.json`,
  `packages/bot-client/proto/{brain,missions}.ts`, `proto/nav/wander.ts`, the
  505 probe). The 506 and 485 base rules require the 505 POC commit; do not route
  either until the operator publishes it.
- The recurrence is the finding: even if the current files are lane-correct, the
  next draft must not recreate a coder/src instruction. A bot-developer task is
  not a coder task; a bot report's later-migration hand-off is not permission to
  add a coder/src section.

**Do this now (process, not a feature task).**

1. Audit every proposed coder task, and every bot task that names
   `packages/bot-client/src/**` as an edit, against D20/D33. A coder task may
   name `packages/bot-client/src/**` only as a proto→src migration of a
   published `logs/<task>-proto.diff` at a named base commit, with the **Rapid
   prototype solution** line and the per-file/hunk migration map. Withdraw or
   rewrite any task that lacks that evidence.
2. For each invalid task, write the bot-developer `proto/` task first (with the
   tracked probe, POCS and brain data as appropriate). Do not ask the coder to
   discover the behaviour, add a guard, fix a route or design a new behaviour
   test in `packages/bot-client/src`.
3. Keep bot-developer tasks proto-first. Their reports may end with a designer
   prompt for the later coder migration; that hand-off is not a coder task and
   must not add a coder/src section to the bot task.
4. Split a change that also needs `src/shared/**` or `src/server/**`: the
   shared/server half is its own coder task; the bot-client behaviour is a
   bot-developer proto task; the proto→src migration is later.
5. Do not draft against a dirty/uncommitted proto or bot-client `src`; ask the
   operator to publish/commit the POC first. Add the lane gate from the updated
   `agents/designer-role.md` to every coder task.
6. Record the audit in `plan/dsh-tasks/reports/2026-12-30-lane-audit.md` (tasks
   checked, corrected, withdrawn, and the next valid lane). Do not create a new
   feature task for this; this is a role/process correction.

**Open questions for the audit, not for a new feature task.**

- Which proposed coder tasks currently contain a `packages/bot-client/src/**`
  edit without a published proto diff?
- Which of those are actually bot-developer behaviour tasks that should be
  rewritten to `proto/` first?
- Does any current bot-developer draft contain a coder/src section that should be
  removed (for example a 506/485 hand-off or a 506 that was replaced)?
- Which POCs must the operator commit before the next task can be legally
  drafted?
- Has the 506 deletion/replacement landed on disk, or is the operator looking at
  a different draft? Record the actual path and state.

---
