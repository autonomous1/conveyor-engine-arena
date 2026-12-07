# Training JSON brains with a genetic algorithm — literature, current architecture, and the measurement gap

| | |
|---|---|
| **Question** | What does the literature say about GA/evolution for game AI, how does the current `packages/bot-client` harness + `brains/*.json` compare, and what is needed for instrumentation, live brain upload, scoring and ranking? |
| **Decision it informs** | Whether to build a GA now or first fix measurement; which search family fits the brain JSON; and the shape of the live-upload and ranking path. |
| **Timebox** | 90 min (spent ~80). |
| **Window** | 2026-12-07 14:11 → 15:40 America/New_York. |
| **Read** | `scripts/brain-ga.mjs`, `packages/bot-client/src/{brain-json,brain-genome,commands,cli,world}.ts`, `brains/README.md`, `brains/*.json`, `src/server/{health,fire,bot-brain}.ts`. |

## Answer

**The current harness is not a GA — it is a one-match-per-genome coordinate sweep — and the binding constraint is
measurement, not search.** A single match per genome with the observed noise (three 60 s runs of the same brain scored
**1, 0, 13 kills**) cannot rank five genes, let alone evolve thirty. The literature says the same thing in three parts:
for a handful of continuous numeric parameters, an **evolution strategy (ES/CMA-ES)** is the better search family than a
crossover GA; for noisy, expensive evaluations the budget belongs to **successive halving/Hyperband-style racing** and
**paired trials (common random numbers)**, not uniform one-shot sampling; and for "many useful variants" rather than one
winner, **MAP-Elites quality-diversity** fits the risk/aggression axes. A real GA is justified once each genome gets
enough paired matches to separate signal from scheduling noise.

The brain format is ready for genes: `doctrine` + `policy` are numeric leaves addressed by JSON path, `setGene` already
deep-clones and refuses non-whitelisted paths, and the loader validates. What is missing is (1) **instrumentation**
(metrics beyond kills/deaths/shots, per-match telemetry, a clock-injected deterministic match), (2) **live upload** (the
brain loads once at CLI start; no command swaps it on a running seat), and (3) **scoring/ranking** (a fitness vector,
paired-seed comparisons, confidence intervals, successive halving, a final confirmation run).

## 1. Literature review (GA and game-based use)

### 1.1 The search families

| Family | What it is | Fit here |
|---|---|---|
| **Classic GA** (Holland) | population, selection, **crossover** + mutation, elitism; strong on discrete/bit strings | crossover on 5–40 real-valued genes buys little without SBX/blend operators; the GA label is often used for any population search |
| **Evolution strategies / CMA-ES** (Hansen 2016, <https://arxiv.org/abs/1604.00772>) | continuous black-box search; adapts a full covariance; samples a population from a Gaussian; no crossover needed | **best fit** for the numeric brain leaves: 5–40 dimensions, noisy evaluations, no gradient |
| **NEAT / rtNEAT** (Stanley & Miikkulainen 2002; NERO, <https://aaai.org/papers/01671-AAAI06-277-real-time-evolution-of-neural-networks-in-the-nero-video-game/>) | evolves **network topology + weights**; rtNEAT runs inside a game, replacing agents in real time | the brain is not a neural net; NEAT's value here is the **evaluation-in-the-game** pattern, not the genotype |
| **MAP-Elites** (Mouret & Clune 2015, <https://arxiv.org/abs/1504.04909>) | keeps the best solution per cell of a user-chosen behaviour grid, producing diverse high performers | fits "brains by role/risk": a grid over `risk` and `aggression` returns a *set* of candidates, not one |
| **Hyperband / successive halving** (Li et al., <https://arxiv.org/abs/1603.06560>) | allocates a small budget to many candidates, promotes the survivors to more budget | exactly the budget shape for expensive matches; the current uniform sweep wastes most matches on hopeless genomes |

### 1.2 Noisy game evaluation — the lessons that matter

- **Fitness from gameplay is noisy** (scheduling, opponents, spawn luck). rtNEAT/NERO works because it runs *many*
  evaluations in a live game; a three-sample estimate is not that.
- **Paired trials / common random numbers**: evaluating every candidate on the *same* seeds and opponent script removes
  most between-candidate variance; the paired difference is far tighter than the independent means.
- **Racing**: don't give every genome N matches; give everyone a few, drop the clearly bad, give the survivors more
  (successive halving/Hyperband).
- **Diversity**: a single scalar selects camping or degenerate styles; MAP-Elites/Pareto fronts keep aggressive and
  cautious brains that score similarly but behave differently — the operator's "roles and risk" is exactly a behaviour
  descriptor.
- **Ranking**: pairwise results are best summarised with a Bradley–Terry/Elo-style rating or paired mean differences with
  bootstrap confidence intervals; a top-1 pick without a CI is a coin flip.

### 1.3 What this implies

1. **Instrument before evolving.** The harness must emit enough per-match data (and enough matches per candidate) to put
   a confidence interval on a genome.
2. **Use ES/CMA-ES** for the numeric genes, or a (μ+λ) ES with elitism; a classic GA with crossover is optional, not the
   default.
3. **Race, don't sweep.** Successive halving across a population with paired seeds is the budget multiplier.
4. **Keep a population of behaviours** (MAP-Elites over risk/aggression) rather than a single champion.

## 2. Current architecture vs what a GA needs

### 2.1 Brain JSON (the genotype's substrate)

| Piece | Today | GA impact |
|---|---|---|
| `brains/*.json` | `doctrine` (plan/pursuit/attack/movement/executors/predict) + `policy` (`params`, `facts`, `actions`, `goals`, `orders`) | numeric leaves are genes; expression shapes are **not** genes (v2) |
| `brain-genome.ts` | `GENE_PATHS` = **5** paths (`policy.params.fireS`, `doctrine.attack.retreatHp`, `doctrine.executors.defend.radiusM`, `doctrine.plan.replanMs`, `doctrine.attack.fireMinM`); `setGene` deep-clones, rejects unknown/non-numeric, never mutates | a 5-gene search space is tiny; the genome needs a wider whitelist (~20–40 numeric leaves) with bounds |
| `loadBrain` | validates `v`, keys, types, expressions; one file per brain | a GA candidate should be an in-memory genome, not a written file; live upload needs a validated swap |
| inheritance | none (see `2026-12-07-brain-json-polymorphism.md`) | candidate variants should be overlays/genomes, not copies |

### 2.2 The harness (`scripts/brain-ga.mjs`)

| Aspect | Today |
|---|---|
| match | fresh **in-process host** (`loadArena` + `createArenaHost`) + `memoryPair()` + **one bot** running a fixed-duration `hunt`; no WebSocket, seat, token or build |
| metrics | `kills`, `deaths`, `shots`, `wallMs`, `fitness = kills − 0.5·deaths`; the hunt result also carries `reloads`, `heals`, `hp` — **not recorded** |
| shots | counted from the brain's `attack: fire` log line (not hits) |
| deaths | end-state `healthOf(self).dead` or a `died` hunt result |
| modes | `--repeats` (same genome) and `--sweep` (baseline + one match per gene/value) — **no population, selection, crossover, mutation or generations** |
| seed | required; the engine's wander seed is fixed (`20260917`); a different value only warns |
| noise | README: same brain, same seed scored **1, 0, 13** across three 60 s matches; `Date.now()` appears 54× in `brain.ts`; no clock injection |
| output | NDJSON in `plan/dsh-tasks/logs/brain-ga-*.ndjson`, one row per match |

### 2.3 Instrumentation (the known limitation)

Available today: kills, deaths, shots (fired), reloads, heals, hp, wall time, `why` (no-self/not-armed/no-ammo/died).
**Missing:** damage dealt/taken, hit/miss, time-to-first-kill, kills/min, ammo used, hp min, stuck/no-plan/door-failure
counts, plan-time percentiles, team/objective outcomes, and per-candidate aggregates with confidence intervals.

The good news: the harness owns the **in-process host**, so it can subscribe to host telemetry (fire/hit/wound/death
events, health changes) **without a protocol change**. `hunt` already returns `reloads`, `heals`, `hp`; the bot sees
`healthOf()` for pawns in its scope, so target HP deltas (damage) are derivable for visible targets. For live matches, a
small `result`/`telemetry` frame or a bot-side NDJSON is needed.

### 2.4 Live upload (today vs needed)

- The brain is chosen at **CLI start** (`--brain <file>`, `--brain-role`, `brains/roles.json`); `loadBrain` runs once.
- The **host** serves `brains/` as configuration (`dist/web/brains/`), but the **bot process** evaluates the brain; the
  host's NPC brain (`src/server/bot-brain.ts`) is a separate internal brain, not the JSON policy brain.
- `createCommandHost` closes over `doctrine`/`policy` (const); there is **no `brain` command** in the handler table.
- A `two-brain.ts` probe shows per-seat brains work in-process; the live seat needs the same swap at runtime.

So "upload a brain into a live pawn" means: **a bot-side command** that validates and swaps the brain for that session
(the operator's seat), not a host-side write. Uploading into **host-owned NPCs** is a larger host change (the host would
need the policy evaluator, currently in `packages/`).

### 2.5 Scoring and ranking (today vs needed)

- Today: one scalar (`kills − 0.5·deaths`), no baseline normalisation, no CIs, no paired opponents, no team/win objective.
- Needed: a **fitness vector** (outcome, K/D, efficiency, AI health, robustness), a **scalarisation or lexicographic
  order**, **paired seeds**, **bootstrap CIs**, **successive-halving promotion**, and a final **confirmation run on
  unseen seeds**.

## 3. Design

### 3.1 Telemetry schema (match v2)

```jsonc
{
  "brain": "soldier-default", "resolvedHash": "…", "genome": {"policy.params.fireS": 8}, "seed": 20260917,
  "durationS": 60, "opponents": "npc-hunt", "matchId": "…",
  "kills": 4, "deaths": 0, "shots": 37, "hits": 12, "damageDealt": 340, "damageTaken": 60,
  "hpStart": 100, "hpMin": 40, "hpEnd": 40, "reloads": 2, "heals": 1,
  "firstKillS": 12.4, "killsPerMin": 4.0, "ammoUsed": 120,
  "stuck": 2, "noPlan": 0, "doorFails": 1, "planMsP50": 180, "planMsP95": 600,
  "win": true, "invalid": null, "wallMs": 78234
}
```

- Host-side (in-process): fire/hit/wound/death/health events → `hits`, `damageDealt`, `damageTaken`, exact kills.
- Bot-side: `stuck`, `noPlan`, `doorFails`, plan timings, `reloads`, `heals`, `hp` (already available in `hunt`).
- Live: the same row written by the bot, sent via a `result` command or the mailbox.

### 3.2 Match protocol

1. **Fixed scenario** per campaign (arena, spawn, opponent script, weapon/key preconditions) — the current getkey → arm →
   reload → hunt sequence is already a fixed prologue.
2. **Seed set** (e.g., 8 seeds) and **paired evaluation**: every candidate runs the same seeds in the same order.
3. **k repeats** per seed; report mean and sd of the paired difference vs the incumbent, not raw scores.
4. **Warm-up** one short match per candidate to exclude load-time flukes; discard invalid runs (no-self, no-ammo,
   crash) and log them.
5. **Parallelism**: one match is a full in-process host; run W workers (worker threads/processes) to fill the CPU; the
   harness is single-threaded today.

### 3.3 Scoring

- **Primary**: match outcome (`win` / objective), then **elimination differential** (`kills − deaths`), then
  **efficiency** (`kills per 100 shots`, `time-to-kill`), then **AI health** (`stuck`, `noPlan`, `doorFails` as
  penalties).
- **Scalar fitness** (screening): `w1·win + w2·(kills − deaths) + w3·kills/min + w4·hpEnd/100 − penalties`, weights
  fixed per campaign and logged.
- **Robust score**: `mean − λ·sd` across seeds (λ = 0.5) or worst-seed; this directly fights the 1/0/13 spread.
- **Constraints**: invalid run → reject; `stuck > threshold` → penalty; no-ammo/no-target → invalid, not zero.
- **Multi-objective**: keep a Pareto front (win rate vs aggression/risk) and a MAP-Elites grid over
  `risk` (retreatHp, fireMinM) × `aggression` (fireS, defend radius) for final candidates.

### 3.4 Ranking

1. **Paired differences** vs the incumbent per seed: mean Δ and a bootstrap 95 % CI.
2. **Successive halving**: 32 candidates × 2 seeds → keep 16 → 8 seeds → keep 8 → 16 seeds → keep 3 → 32 seeds →
   champion; only promote when the paired CI excludes 0 (or is within a practical-equivalence band).
3. **Pairwise rating** (optional): Bradley–Terry/Elo over head-to-head matches when candidates can fight each other.
4. **Final confirmation**: top 3 on **unseen seeds**; freeze the winner as a brain overlay + genome record; publish the
   ranking table with CIs.

### 3.5 Search loop

- **Genome**: expand the whitelist from 5 to ~20–40 **bounded numeric leaves** (doctrine attack/movement/plan/executors,
  `policy.params`); expressions fixed (v2); bounds and step per gene in a `brain-search.json`.
- **Algorithm**: (μ+λ) ES / CMA-ES on the numeric vector; population 8–16, elitism 1–2, mutation σ decay; optional SBX
  crossover if a GA is preferred. `setGene` already gives immutable candidates.
- **Noise control**: every genome evaluated on the same paired seeds; re-evaluate the incumbent each generation to detect
  drift; Hyperband for budget.
- **Diversity**: MAP-Elites archive keyed by (risk, aggression) so the final selection has role variety.
- **Budget** (measured): a 60 s match is ~70 s wall with prologue; 20 s screening matches ~28 s. Sample-size table below.

### 3.6 Live upload

- Add a **`brain` command** to the handler table (`packages/bot-client/src/commands.ts`): args `{path}` resolved under
  `brains/`; `loadBrain` validates; swap the session's `doctrine`/`policy` via a mutable holder (or recreate the command
  host when idle); reset the current plan; return `{ok, id, hash}`. Refuse while a task is `busy` unless `--force`.
- Guards: path whitelist (`brains/**`, no `..`), size cap, `v:1`, schema/expression validation, resolved hash in the
  log, keep the previous brain on failure.
- Audit: log `BRAIN upload id hash path by=operator`; the operator can send the command through the existing command
  mailbox/msg path.
- **Host-owned NPCs** (optional, later): the host would need the policy evaluator (move `brain-json`'s evaluator to
  `src/shared/`), a per-agent brain id, and a host command. This is a second task, not a prerequisite for live seats.

## 4. Sample-size and budget math

From the observed 1/0/13 (σ ≈ 7.2 kills), unpaired two-sample 80 % power, α = 0.05:

| Effect to detect | Matches per candidate (unpaired) | Paired (σ_diff ≈ 2.5) |
|---:|---:|---:|
| 2 kills | ~192 | ~24 |
| 3 kills | ~86 | ~11 |
| 5 kills | ~31 | ~4 |
| 8 kills | ~12 | ~2 |

- Uniform sweep of 5 genes × 6 values, 1 match each = 30 matches ≈ **35 min** and proves nothing.
- Screen 32 genomes × 2 seeds × 28 s ≈ **30 min**; promote 8 × 8 seeds ≈ **30 min**; final 3 × 32 seeds ≈ **45 min**
  → one campaign generation ≈ **1.75 h**, or ~25 min on 4 workers.
- A real GA/ES with 16 genomes × 8 seeds × 28 s ≈ **1 h per generation**, 20 generations ≈ **20 h** single-worker,
  ~5 h on 4 workers (before parallelism of the hosts themselves).

This is why measurement and racing come first: without them the compute goes into noise.

## 5. Phased plan

| # | Task | Gate |
|---|---|---|
| **G0** | Match v2 telemetry: record the existing `reloads`/`heals`/`hp`, add host fire/hit/damage/death events, stuck/no-plan/door/plan-ms counters; clock injection (or a logical clock) to remove `Date.now` scheduling noise | same brain, same seeds: sd of kills and of paired Δ measured; harness runs 20 s screening matches |
| **G1** | Paired-seed protocol + robust scoring + bootstrap CIs + successive halving; ranking table | 32 genomes ranked with CIs; the 1/0/13 case reproduced and bounded |
| **G2** | ES/CMA-ES loop (or (μ+λ) ES) over a bounded 20–40 gene whitelist; elitism, re-evaluation, MAP-Elites archive | a 10-generation campaign beats the incumbent on unseen seeds |
| **G3** | Live `brain` command (validated upload, hash, audit) + live match logger/ranking feed | upload a candidate to a live seat, run a match, see it in the ranking |
| **G4** | Optional: host-owned NPC JSON brains; team/objective matches; damage/hit telemetry over the wire | team win-rate scoring |

## 6. Open questions

1. **Telemetry source**: host callbacks only (in-process GA) vs a protocol frame (live). In-process first is cheap; live
   needs a frame or bot-side inference.
2. **Damage/hits visibility**: `healthOf()` for pawns in scope gives target HP deltas; exact hits need host telemetry or
   a new frame. Decide the proxy before scoring.
3. **Objective**: hunt (NPC kills) vs team match (win/elimination). Team scoring is the real goal but needs two squads
   on one host and a match controller.
4. **Search family**: CMA-ES vs (μ+λ) ES vs GA with SBX; recommend ES first, GA only if crossover proves useful.
5. **Budget/parallelism**: worker threads/processes and a per-match wall-time cap; how many matches per campaign.
6. **Expression genes (v2)**: evolving policy goal priorities is the high-value step after numeric leaves; it changes the
   genome from a vector to a tree and the merge/validation story (see the inheritance report).

## 7. Sources

- CMA-ES tutorial — <https://arxiv.org/abs/1604.00772>
- MAP-Elites — <https://arxiv.org/abs/1504.04909>
- Hyperband / successive halving — <https://arxiv.org/abs/1603.06560>
- rtNEAT in NERO — <https://aaai.org/papers/01671-AAAI06-277-real-time-evolution-of-neural-networks-in-the-nero-video-game/>
- NEAT (background) — <https://en.wikipedia.org/wiki/Neuroevolution_of_augmenting_topologies>

`verified locally` — harness structure, metrics, genes, loader, host/health wiring, the 1/0/13 evidence and the 54
`Date.now` sites (README), the sample-size arithmetic. `documented externally` — the four papers above.
`inferred` — the paired σ_diff ≈ 2.5 (needs G0 measurement), the campaign runtimes, and the live-upload ergonomics.
