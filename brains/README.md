# `brains/` — the brain files

One JSON file per brain. A brain has an identity header and two tiers:

| key | what |
|---|---|
| `v` | format version (1) |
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

## Adding a brain

1. Copy `soldier-default.json`, change `id`/`role`/`risk` and the values you want.
2. Add a `brains` row and the role's risk bundle in `roles.json`.
3. Validate: `node --import ./scripts/ts-ext-register.mjs -e 'import("./packages/bot-client/src/brain-json.ts").then(m => m.loadBrain("brains/<file>.json"))'`.
4. `npm run build` and `node scripts/check-web-bundle.mjs web`.

A genome is a numeric leaf addressed by JSON path. Only the whitelisted
`GENE_PATHS` in `packages/bot-client/src/brain-genome.ts` are addressable
(`policy.params.fireS`, `doctrine.attack.retreatHp`,
`doctrine.executors.defend.radiusM`, `doctrine.plan.replanMs`,
`doctrine.attack.fireMinM`); expression shapes are v2. `setGene` deep-clones the
brain and never mutates the loaded one.

## The GA harness (`npm run brain:ga`)

```bash
# dry run: print the genomes, start no host
npm run brain:ga -- --dry-run --genome brains/soldier-default.json --seed 1

# repeatability: N matches of one brain
npm run brain:ga -- --genome brains/soldier-default.json --seed 20260917 --repeats 3 --seconds 60

# a sweep file: baseline + one match per (gene, value)
npm run brain:ga -- --genome brains/soldier-default.json --seed 20260917 --sweep sweep.json --seconds 60
```

`sweep.json` is `{"genes":[{"path":"policy.params.fireS","values":[6,10]}]}`. A
match is an in-process host + `memoryPair()` + one bot hunt (no socket, seat,
token or build); results go to `plan/dsh-tasks/logs/brain-ga-*.ndjson` with
fitness `kills − 0.5·deaths` and `shots`/`wallMs` for noise. `--seed` is required
and printed; the engine's wander seed is fixed at `20260917` in `game.ts`, so a
different value is a warning, not a change. The harness never writes to
`brains/`.

### Caveats before trusting a score (P3, task 241)

- The same brain and seed scored **1, 0, 13** kills across three 60 s matches
  (spread 13) — larger than any plausible five-gene effect. **The harness is not
  yet a measurement instrument**; a sweep here ranks scheduling luck.
- Noise is wall-clock: the brain reads `Date.now()` (54 sites in `brain.ts`, 59
  in `commands.ts`) and the host ticks at 20 Hz in the same event loop; there is
  no `Math.random` in the bot paths. Bit-stable repeats need a `now()` injection
  and a fixed-step host driver (not yet done).
- The ammo preload is route-luck (a locked-room scan); the hunt's inner reload
  can overrun its deadline if ammo is 0 — the harness treats a failed preload as
  a 0-score match, not a 10-minute one.
- A 20×20 GA is ~400 matches × ~110 s ≈ 12 h; do not start one before the
  spread is well under the smallest plausible gene effect.
