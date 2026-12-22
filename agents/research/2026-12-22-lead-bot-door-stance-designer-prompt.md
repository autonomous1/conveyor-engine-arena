# Designer prompt — the lead-bot door stance / open exit

Paste the block below into the designer session. It asks the designer to investigate the current lead-bot door/exit
failure and **draft the right task** — it does not pre-decide the task, the layer, or the fix.

---

## Prompt (copy from here)

You are the designer. The 401 heal-availability gate is paused behind a behavior the 403 start wedge does not cover:
the **lead bots do not take the exit-door stance and the team does not get outside before the hunt**. Please
investigate and draft the next task. Do not re-run 401 or 403.

**The situation.**

- 401 is merged back into the proto (`64fccf4`, source only; the 401 POC row is excluded); 403's shared start wedge is
  merged (`026a0e7`); 402 is `66ac6a0`; the current base is clean at `64fccf4` (verify `git status`).
- 403 is proven for the wall start: the two 8-bot `--teams` runs (403-wedge-2 and 403-wedge-4) have 8/8 arms/ammo,
  the 8/8 line-up, 377/383 s draws, 13/27 `WEDGE`, 0 `goto retry`. The 401 heal-gate code is in the proto; the 4 s
  heal baseline is the consumer, not this task.
- The 401 `--shell` starts in the hall. The goap-tasks-29 reference is also a hall start, then
  `team a goto-at -8.49,0.00,15.43` (86.0 s) / `team b goto` (94.2 s), the hunts (243.3/255.5 s), and the 4 s heals at
  766.9 s. The 403 `--teams` match starts outside (`SHELL seat 1 place=outside`) — do not conflate that spawn state
  with the 401/goap-tasks-29 hall start.
- The 401 resumed baseline cannot reproduce the goap-tasks-29 lead/door state: pre-hunt `goto -8.49` is `no-plan`
  for the bots, the `31.64,0.00,32.89` goto returns `door-locked`/unsatisfiable, the leads are not at the door, and
  the hunts from inside the hall do not work.

**The operator's direct observations (do not design around a guessed cause):**

- "the doors were never opened nor are there two lead bots standing in front of a door. perhaps 2 meters away
  though."
- "hunts from inside halls don't work. need a goto outside before the hunt begins."
- "fail, lead bot does not stand directly in front of door and oscilates back and forth before quitting."

**The evidence to read (all under `plan/dsh-tasks/`, plus the agents KB/research):**

- `logs/goap-tasks-29-2026-12-22T18-26-43.log` — the reference lead/door/outside sequence and the 4 s heals.
- `logs/401-heal-base2-2026-12-22T21-41-43.log`, `logs/401-heal-base3-*`, `logs/401-heal-base5-*` — the resumed 401
  baseline failures (hole/hall, pre-hunt goto, the lead oscillation; the base5 seat-1 close is a host seat loss, a
  separate stop, not the lead behavior). `reports/401-heal-plan-block.md` predates these runs; use the logs for the
  current 401 state.
- `logs/403-wedge-2-*`, `logs/403-wedge-4-*` — the 8/8 line-up evidence; `logs/403-wedge-1-*`/`403-wedge-3-*` — the
  short-wedge and host arm-pin failures. `reports/403-nav-start-wedge.md`.
- `logs/400-pickup-1-2026-12-22T18-20-03.log` (753 start-blocked, 30 COLLIDE; the 400 report is pending);
  `reports/396-planner-start-bot.md`, `reports/397-route-start.md`, `reports/2026-12-22-bot-vs-wander-planner.md`.
- The door/queue research: the 261/264/267/269 approaches, the 325/325b team-door pin/queue, the `TEAMDOOR`/
  `TEAMSTEP`/`QUEUE` work; `agents/research/2026-12-14-brain-refactor.md` for the architecture; the host/shared/bot
  KB door/portal/use/queue sections (name the exact § in the task).

**What I need you to resolve in the task (the designer's call, not mine):**

- **Which lead(s) and which door**: the two team leads, the seats/roles, the exit door/place pair, the target
  `-8.49,0.00,15.43`, and the `31.64,0.00,32.89` goto context; the exact "directly in front" stand point/tolerance.
- **What "open" means**: the doors were never opened; is the exit shut-unlocked (press/use), locked (key/unlock), or
  already open; how the lead opens it; how the team crosses/gets outside; where the `goto outside` before the hunt
  fits. The task must measure a real stance, a real open, and a real exit — not a hold or a teleport.
- **The oscillation/quit**: the evidence line(s) (`CONTACT`/`COLLIDE`/`FOLLOWER`/`WEDGE`/`STEP`/`DOOR`/`PRESS`/
  `TEAMDOOR`/`TEAMSTEP`) and the bounded retry/timeout that ends it; why the current lead is ~2 m away and quits.
- **The layer**: bot lane (`proto/nav/navigate.ts`/`service.ts`/`move.ts`/`follow.ts`; the `beginDoor`/`beginGoTo`/
  `beginStand`/`crossPortal`/team-door queue; the 403 `planWedge`/extend) vs shared/coder (`src/shared/nav/follow.ts`,
  `path.ts`, `route.ts`, the portal queue) vs the host door/use (`src/server/game.ts`). Split under D20 if shared;
  if the cause is the host/kernel, stop and describe it rather than proposing a host change casually.
- **The scenario/gate**: reproduce the goap-tasks-29 hall start, arm/reload, the two leads to the exit door, the door
  opened, the team outside, then the hunts; the 401's 4 s heal is out of scope. Use the bot-task template (or a
  spike if the root cause is still unknown); the designer writes the Files/KB/Setup/Evidence/Report and the
  next-401 hand-off.

**Keep the keepers.** 401's heal gate (`64fccf4`) and 403's start wedge (`026a0e7`), the 397 route-start, 400 safe
stand, 396/402 stay. The 401 heal gate is paused: do not edit it or the `soldier-heal-gate` variant. The 393/394,
381/382/383, 398/399 host lanes are out of scope; the 0 gate is not claimed; no new planner, direct-wish fallback,
hold-still, or teleport; no build or replacement host. The host is operator-owned; the scenario must use 8 stable
seats and stop on a seat loss.

**Deliverable.** One task file under `plan/dsh-tasks/proposed/` (number from the whole pipeline; the last proposed is
403), using the appropriate template; the task's task design is yours. Put the next-401 step in the task's
hand-off/evidence. If the evidence is insufficient to choose the layer, say so and draft the spike instead; the task
can measure the lead/door/exit live with the operator as spectator.

---

## Notes for the operator

- This is a designer hand-off, not a task file: the designer owns the layer, the Files, the KB, the template, the
  gates, and the scenario. The prompt only supplies the evidence, the operator observations, the keepers, and the
  open questions the designer must answer.
- The 401 heal gate is merged and paused; the missing behavior is the exit-door lead stance/open, not the 4 s plan
  or the 403 wall start. The 403's `--teams` outside spawn and the 401/goap-tasks-29 hall start are deliberately
  called out so the designer does not design against the wrong host state.
