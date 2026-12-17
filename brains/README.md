# `brains/` — the brain files

One JSON file per brain. A brain has an identity header and two tiers:

| key | what |
|---|---|
| `v` | format version (1) |
| `extends` | one path or a list of ancestors, relative to the file (later wins); resolved at load |
| `id` | the brain id (`soldier-default`) |
| `role` / `risk` | the identity the role map selects on |
| `doctrine` | P0 tuning: plan/pursuit budgets, attack bands, movement tolerances, executor defaults, predictor snap/blend |
| `policy` | P1 combat vocabulary: `params`, `facts`, `actions`, `goals` and `orders` (see the bot README §4) |

`brains/roles.json` maps role + risk to a file (`soldier` → `soldier-default`,
`commander` → `commander-flank`); `--brain <file>` overrides it. The loader
validates every key/type at load and names the JSON path on an error. The
selected brain travels with the session; there is no process-global brain
(`packages/bot-client/src/brain-json.ts`, `brain-genome.ts`). `npm run build`
ships `brains/` to `dist/web/brains/`; the host serves it as configuration.

## `extends` — the resolution rules

`base.json` is the shared brain; `soldier-default.json` and `commander-flank.json`
extend it and list only their overrides (`risk`/`role`, `retreatHp`, `fireS`, the
mission goal row). A fix in the base lands in every variant.

`loadBrain` resolves the chain (base-first, the file last), merges, validates and
hashes:

1. `extends` is a string or a list (later wins), relative to the file; at most 5
   ancestors; a cycle or a missing ancestor is an error naming the chain.
2. Objects deep-merge; scalars/booleans/strings replace; `null` deletes a map
   key; plain arrays replace; expression objects (`if`/`var`/…) replace whole.
3. `policy.actions`/`policy.goals` merge **by `id`**: replace the same id, append
   a new one after the base, keep the base order. `params`/`facts`/`orders` merge
   as maps.
4. `extends` is stripped from the resolved brain; `id`/`role`/`risk` are inherited
   but overridable.
5. The resolved brain is validated by the closed schema and hashed
   (SHA-256 of the canonical JSON) — the log line
   `BRAIN … sources=base.json,<file> resolved=<hash>`.

Tools: `npm run brains:resolve brains/commander-flank.json` prints the chain, the
hash and the canonical resolved brain; `npm run brains:check` resolves every brain
named by `roles.json` and every `brains/*.json`, and fails on a cycle/unknown
ancestor (`scripts/brains.ts`).

## Adding a brain

1. Add a file that `extends` `base.json` (or another brain) and lists only the
   `id`/`role`/`risk` and the values you want; put a shared value in `base.json`.
2. Add a `brains` row and the role's risk bundle in `roles.json`.
3. Validate: `npm run brains:resolve brains/<file>.json` and `npm run brains:check`.
4. `npm run build` and `node scripts/check-web-bundle.mjs web`.

A genome is a numeric leaf addressed by JSON path. Only the whitelisted
`GENE_PATHS` in `packages/bot-client/src/brain-genome.ts` are addressable
(`policy.params.fireS`, `doctrine.attack.retreatHp`,
`doctrine.executors.defend.radiusM`, `doctrine.plan.replanMs`,
`doctrine.attack.fireMinM`); expression shapes are v2. `setGene` deep-clones the
brain and never mutates the loaded one.

## The GA harness (`npm run brain:ga`)

The harness is the brain's measurement instrument. `scripts/brain-ga.mjs` runs an
in-process host + `memoryPair()` + the bot; `scripts/ga-score.mjs` owns the
fitness vector, the robust score, the paired Δ, the seeded bootstrap CI, the
promotion rule and the successive-halving schedule; `scripts/ga-search.mjs` runs
the (μ+λ) ES over the `brains/brain-search.json` genes (`GENE_SPECS` in
`brain-genome.ts`, 43 bounded numeric leaves), with elitism, σ decay, the
incumbent re-evaluation and a MAP-Elites archive.

```bash
# the 8-seed paired campaign: three arms on one seed list, the champion persisted
npm run brain:ga -- --genome brains/soldier-default.json --seeds 8 \
  --arms incumbent,champion,retreat-threats-99 --champion plan/dsh-tasks/logs/300-champion.json

# the search campaign over the 43 genes (the G2 gate)
npm run brain:ga -- --campaign --seeds 8 --genome brains/soldier-default.json
```

The 298 prologue is deterministic: the host grants the GA's `preloadAmmo` on
welcome and `createArenaHost({seed})`/`startWanderLoop` take the real per-match
seed. The 291/299 `now` injection (default `Date.now`) drives the brain/command
clock; the seven wall-clock sites stay wall-clock. Results go to
`plan/dsh-tasks/logs/brain-ga-*.ndjson`; the match-v2 row carries the counts, the
derived bot counters, the seed, the brain hash and the match id. The harness never
writes to `brains/`; a champion lands in `logs/`.

**What the numbers say (2026-12-16).** The 290 measured the G0 baseline; the 292
G1 protocol (paired seeds, robust score, CI) landed; the 293 G2 search (38 genes
at the time; 43 after the 351 R2 `doctrine.nav` genes) ran a 10-generation
campaign and found the champion on its own seeds and lost the unseen ones; the 300 8-seed campaign ran the incumbent/champion/retreat-threats-99 arms:
the incumbent and champion tie (robust 2.00, Δ 0), the retreat arm's +1.50 CI
touches 0, so the G2 gate is **unmet**. The 298 deterministic prologue/seed made
the 9/9 campaign valid (was 1/6); the 327 portal queue / 336 arrival contract are
the navigation evidence.

**Caveats.** The 1/0/13 spread is the G0 observation that motivated the paired
protocol; the 292/293/300 rows compare the same seeds and report the CI. The host
still ticks at 20 Hz in the same event loop and the bot path has no `Math.random`;
a bit-stable repeat uses the injected `now` and the real seed. The ammo preload is
deterministic (the 298), and a stuck/blacklisted crate is the arm's 313/314
behaviour. A 20×20 GA is still expensive; do not start one before the paired CI is
tight and the G2 gate has a passing arm.
