# Model review — the KB update for the R1/nav/team/GA changes (2026-12-16)

## Finding

The bot-client changed enough since the 2026-12-05 KB to make the bot layer
stale: the R1 nav seam (327 queue, 329 seam, 335/337 migration, 340/341 low-level
service, 343 target union, 344 fallback deletion, 345 post-unlock caller), the
team JSON (301), the friend/foe and foes-only hunt (302/306), the detectors
(307/308/310), the cover fire (312), the arm hall-lock/crate bounds (313/314),
the team-door pin/step and queue holds (325), the brain JSON/GA (291/293/298/300)
and the match telemetry (290). The shared portal rule/aperture/yield (319/324)
and the 8-seed campaign/champion (300) were also queued. The bot KB still
described the deleted `queueGate`/rank-chain/dewedge/shut-near-side door step,
said "twelve" handlers (now 22), and had no §13.6 navigation state; the
shared-flow had no portal rule/aperture; the host-flow had no match sink; the
brains README still said the harness was not a measurement instrument.

## Updated

| File | Change |
|---|---|
| `agents/bot-kb.md` | §1 scale/tests; §2 team classification; §3 rewritten to the R1 nav seam/portal queue/336 arrival/344 fallback deletion/325 team door/306 hunt/307-310 detectors/312 cover/313-314 arm; §5 the 22 handlers, `brain`, team JSON/`--team`, hunt/arm; §7 the injected `now`; §8 the nav single sources; §14 the current R1/R2-R4/cover/thread open gaps; §11 rows for `PortalQueue`, `navigateCrossPortal`, `createNavigator`, `createCommandHost`, `loadTeam`; §13.3 removes the deleted `doorClaim`/rank-chain/dewedge rows and adds live brain/hunt/arm; §13.6 the navigation service state. |
| `agents/shared-flow.md` | §6 portal rule (`portalAllowed`/`choosePortal`), `PortalPreference`, the aperture wedge and `shouldYield`. |
| `agents/shared-model.md` | §11 rows `portalAllowed`/`choosePortal`/`shouldYield`; §13.4 portal preference/yield; the door-passage writer now `nav/move.ts`. |
| `agents/host-flow.md` | §9 the 290 match telemetry sink; the host-model §12 row `createMatchTelemetry`. |
| `agents/KB-QUALITY.md` | The D31 test-loop budget, the navigation readiness gate, the injected clock. |
| `agents/KB-RISKS.md` | The current bot live gaps; the 33 untagged gaps/the 28/1206 baseline; the bot KB at 311/312; the stale K4-not-started row removed. |
| `agents/KB-GLOSSARY.md` | navigation seam, portal queue, team file, GA genome. |
| `agents/KB-INDEX.md` | The line budgets, the 194-row/194-node/33-gap counts, D1–D32, K1–K5, the navigation-service/portal-rule/telemetry descriptions. |
| `brains/README.md` | The current GA harness: 291/298 injected clock and deterministic prologue/seed, 292 scoring, 293 search, 300 8-seed campaign/champion, the G2 gate unmet. |
| `packages/modev/data/*-model.yaml` | The new rows; the §13.3 cleanup; the §13.6 section; the coverage baseline. |
| `packages/modev/test/coverage.test.mjs`, `kb-schema.test.mjs` | The hardcoded arena counts: 1135→1206, 20→28, host 153/6→159/7, tags 41/20→59/33, tagged 22→27, near-cap 2→3; rows 181→194. |

## Counts and verification

`KB-TRACE` is 194 rows (34 invariants; 27 tagged; 47 tested; 33 code tags without
a row); the KB health is **28/1206 exports (2.3%)**, 27 tagged rows / 33 tag
gaps, 0 stale, bot-kb **311/312**, 3 near the cap. The new rows cover 8 exports
(bot 4 after the already-covered `createCommandHost`, shared 3, host 1); the
remaining 63 new exports (55 bot, 3 shared, 5 host) are a deliberate coverage
re-baseline (`npm --prefix packages/modev run coverage --write`) — the K5
ratchet is a steady state, not a 100% target. `npm --prefix packages/modev run
verify` passes 44/44 tests; `npm run modev:check` passes 15 lints and the health.

## Open loops

1. **The bot KB is at 311/312** — the next model task is the split of the model
   half (§11–§15) into the flow/model pair, per D27; `KB-RISKS` records it.
2. **The 33 tag gaps** — the K5 reports them; the new nav/team tags are a
   candidate for the next row batch; the coverage ratchet now allows the
   uncovered internals.
3. **R1 gate/POCS row 56** — the 344 rows and the 345 fix are in; the 345/334/339
   known-fails and the POCS row remain the bot lane's.
4. **R2–R4 and the cover-fire/G2 gate** — the research's next phases; the
   `brains/README` records the G2 gate as unmet.
5. **The K4-not-started risk** was removed (K4 is in); the Mermaid text-only risk
   remains; the 58 lock disagreement remains.
