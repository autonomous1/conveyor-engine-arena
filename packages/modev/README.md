# packages/modev — model lints and the query CLI

`agents/` is a deliverable, so it gets the same treatment as `src/`: checks that
are mechanical, one failure mode per lint, a command that fails red — and a
query surface so a session reads **one entry**, not the whole codemap.

```sh
npm --prefix packages/modev run verify       # lints + tests (what CI runs)
npm run modev:check                          # same, from the repo root
node packages/modev/cli.mjs query symbol chooseGoal
node packages/modev/cli.mjs query file src/server/arena-host.ts
node packages/modev/cli.mjs query section shared-model 13.6
node packages/modev/cli.mjs query entity Pawn
node packages/modev/cli.mjs trace KB-host-12-1
node packages/modev/cli.mjs drift
```

No dependencies, no build step, no daemon, no network. Node 24.

## The query CLI

| Command | Prints | Exit |
|---|---|---|
| `query symbol <name> [--file <substr>] [--kind <k>]` | `name kind file:line`, signature, doc line, tags, calls, and the module's importers (`module used by` — the codemap has no per-symbol reverse index) | 0 hit, 1 miss |
| `query file <path>` | the module: line count, doc, imports, packages, used-by, and every symbol | 0, 1 |
| `query section <layer\|file> <§N>` | that section's text, bounded; `shared` or `shared-model` both work | 0, 1 |
| `query entity <name>` | the `shared-model` §13.6 row: shared factory, host container, client copy, tests | 0, 1 |
| `query relation <ID\|layer:§> [--type <t>] [--depth <n>]` | the node/section, then its outgoing and incoming typed edges (`type`, target, layer, cross flag, note) | 0 hit, 1 miss |
| `query summary <layer> <§N>` | the generated summary: `Owns:`, S/B/X counts, invariant IDs, edge count (a chapter aggregates its subsections) | 0, 1 |
| `coverage [--write]` | the KB health line (or `--json`): coverage, tag gaps, stale rows, worst budget, near-cap count; `--write` re-baselines | 0, 2 |
| `trace <KB-ID>` | the row (layer, §, kind, symbol, file, test, tag, D#, verified) and its codemap join | 0 hit, 1 miss |
| `find <text> [--limit <n>]` | substring hits in symbol names and section titles (discovery) | 0, 1 |
| `drift` | advisory findings: a `§` ref that does not resolve, a KB `src/…` path that is gone or absent from the codemap, a §13.6 test pin with no test file | 0 clean, 1 findings |
| `stats` | what has been queried (from `.cache/queries.jsonl`) | 0 |

Options: `--root <dir>` (default: this repo), `--json` (machine output),
`--session <id>` (or `MODEV_SESSION`; falls back to the harness's
`DSH_SESSION_ID`), `--help`.

**Exact, not fuzzy.** `query symbol` takes one name; a miss exits 1 with no
guess. `find` is the only substring entry point. That preserves the codemap rule
— one exact lookup, then open the source file; the CLI is the lookup, not a
second map.

**JSON is internal.** The CLI parses the markdown into a JSON-shaped index in
memory, but the agent-facing output is compact text: the token saving comes from
returning one entry (~6 lines) rather than the file (5,278 lines). `--json` is
for piping, not for reading.

**Freshness.** Each symbol/file result stats the source file against
`agents/codemap.md` and prints `stale: <file> changed after … run npm run codemap`
when the file changed after the map; a miss on a stale tree carries the same hint.
It **never regenerates** — the map is regenerated once per task so its diff stays
reviewable (D5). A full regeneration is ~4.5 s for 121 files at the time of
writing; per-result stat is negligible.

**Read-only.** It reads `agents/codemap.md`, the KB halves and `test/`; it writes
only `.cache/` (the query log). It never writes `agents/`.

**Attribution.** Every query is logged with the session id (`--session`,
`MODEV_SESSION`, or the harness's `DSH_SESSION_ID`), so `modev stats` shows which
session queried what — the evidence that a session used the CLI rather than
grepping the map.

## The lints

**One lint per failure mode.** A lint that tests two things reports two findings
in one message and cannot be triaged. Each lint exports `{ id, run(root) }`,
returns `{ file, line, message }[]`, and is wired into `check.mjs` by filename
order.

| id | Fails when | Authority |
|---|---|---|
| `kb-length` | a KB file (layer half, view, index or matrix) is longer than 78% of the read window | `agents/model-developer-role.md` "The 78% rule" |
| `kb-section-refs` | a `host`/`client`/`shared` § reference names no section in that layer, or two files declare it | the KB files themselves |
| `kb-count-claims` | a prose "N \`always\` gates" disagrees with `test/scopes.json` | `test/scopes.json` |
| `kb-schema` | a record in the four `data/*-model.yaml` files does not match `schema/schema.json`, or its ID names the wrong section | the schema |
| `kb-trace` | a row's test file/name, `D#`, `@invariant` tag or deferral does not resolve | the code, `test/`, `decisions.md` |
| `kb-registry` | `agents/sections.json` misses a heading, declares an absent one, or duplicates a number | the registry |
| `kb-generated` | the generated tables in the four model files differ from their YAML | the generator |
| `kb-matrix` | `agents/KB-TRACE.md` differs from the regenerated matrix | the generator |
| `kb-index` | the entry map misses a layer file or view, a budget differs from the file's line count, a description is empty, or a recipe names no section | `agents/sections.json`, the KB files |
| `kb-graph` | `agents/KB-GRAPH.json` differs from the regenerated graph | the generator |
| `kb-cross-layer` | an X row has no relation whose target is in another layer | the AGENTS.md cross-layer rule |
| `kb-coverage` | a current uncovered export is outside the ratchet baseline (a new gap or a regression) | `data/coverage-baseline.json` |
| `kb-stale` | a row's `verified` date is older than the 120-day window | the row data |
| `kb-symbols` | an invariant row's symbol does not resolve in the codemap, or its file is gone | the codemap / files |
| `kb-verified` | a KB content file has no `Last verified` anchor, or it is older than 120 days | the marker line |

`kb-length` reads the window from `READ_WINDOW_LINES` in `lints/kb-length.mjs`
(currently 400). The 78% rule is the policy; only the window constant moves.

**Advisory only.** A lint reports; it never writes `agents/`. `drift` is the same
contract: it proposes, the operator applies.

## The model pipeline (K2)

The KB's reference rows are data: `data/{host,shared,client,bot}-model.yaml` hold
the state rows, invariants, test pins and entity rows; `schema/schema.json`
defines their shape; every row carries a stable ID and the four trace links
(test, tag, decision, verified). `generate.mjs` renders the marked
`<!-- generated: … -->` blocks in the four model files and writes the
`agents/KB-TRACE.md` matrix; `validate.mjs` runs every check at once for the model
developer's journal.

```sh
npm --prefix packages/modev run generate            # check: exit 1 when stale
npm --prefix packages/modev run generate -- --write # rewrite the blocks + matrix
npm --prefix packages/modev run validate            # schema + trace + registry + generated + matrix + budget
```

The Markdown prose (why, ordering, the ownership graph) is never generated. The
data path is the package's for the arena: the four YAMLs are `data/`, and whether
each host repo keeps its own `agents/model/*.yaml` remains the K2 data-home
question.

## The entry map and the views (K3)

`agents/KB-INDEX.md` is the one-page entry map: the two halves of each layer and
the five cross-layer views, each linked with a one-line description and its
**current line count**. The views are hand-written files registered in
`sections.json.views` — `KB-CONTEXT` (boundaries/trust), `KB-DEPLOYMENT`
(processes/ports), `KB-QUALITY` (the numbers, source-linked), `KB-GLOSSARY` (the
ubiquitous language) and `KB-RISKS` (the folded §14 gaps and debt). The Mermaid
diagrams — a C4-ish context, a deployment, four state diagrams and five
sequences — live in the owning sections as text; nothing renders them here.

`kb-index` fails when the map is incomplete, a budget is not the file's current
line count, or a task recipe names no section. `kb-length` and `kb-verified`
cover `KB-*.md`; the generated `KB-TRACE.md` is length-checked, not anchored.

## The graph and the relation queries (K4)

`agents/KB-GRAPH.json` is generated from the four models: `nodes` (one per row),
`sections` (the `Owns:` line, the S/B/X counts, the invariant IDs and the outgoing
edge count) and `edges` (`from`, `to`, `type`, `note`, `crossLayer`). Every X row
names at least one cross-layer edge; the shared §13.6 entities' ownership edges
are the sample. `query relation` reads the graph by row ID or `layer:§`;
`query summary` prints a section summary (a chapter aggregates its subsections).
The graph is JSON, not a renderer — the queries are the surface.

## Coverage, staleness and the health line (K5)

`lib/coverage.mjs` joins the codemap's exported symbols (per file prefix:
`src/server/` host, `src/shared/` shared, `src/client/` client,
`packages/bot-client/src/` bot) to the graph's row symbols: **20/1,135 exports
(1.8%)** today, with the tag coverage at 22 tagged rows / 20 gaps. The ratchet
baseline `data/coverage-baseline.json` allows the known gaps; a new uncovered
export (or a covered symbol that lost its row) fails `kb-coverage`, and
`npm --prefix packages/modev run coverage` deliberately re-baselines. `kb-stale`
fails a row verified more than 120 days ago; `kb-symbols` fails a row whose
symbol (a top-level or dotted root) or file does not resolve. `check.mjs` prints
the one-line `modev: KB health — …` after the lints; `cli.mjs coverage` prints
the same line and `coverage --write` writes the baseline. The health line is
informational; the lints own the exit code.

## Tests

`test/cli.test.mjs` runs against `test/fixtures/` — a miniature codemap and KB
set. It pins the exactness of `query symbol`, the section-boundary rule (a
numbered subsection stops at the next unnumbered heading; a chapter keeps its
unnumbered subsections), the entity row, the drift report (one finding per
defect), and the CLI exit codes.

`test/kb-schema.test.mjs` pins the model contract: the four YAMLs validate, every
row has a unique ID and the four trace fields, the trace links resolve, the
registry covers every heading, the generated tables and the matrix equal their
source, every KB file is inside the window, and the client split resolves the
pre-split section numbers.

`test/trace.test.mjs` pins the trace contract: a bad ID, a missing test, a bad
`D#`, a tag mismatch and a stale matrix are each one finding; `trace <ID>` exits 1
on a miss and prints the row on a hit.

`test/views.test.mjs` pins the entry map: the clean repo, a wrong budget, a
missing view link and a recipe without a section are each one finding; the
views/index are covered by the length and anchor lints.

`test/graph.test.mjs` pins the graph: the repo is current and every X row is
cross-linked; a stale graph and an uncovered X row are each one finding; the
`relation`/`summary` queries print and the unknown target exits 1.

`test/coverage.test.mjs` pins the coverage contract: the 20/1,135 join, the
41 tags / 20 gaps, the 0 stale rows and the 2 near-cap files; a new gap, a stale
row and an unresolved symbol are each one finding; `coverage` prints the health
line and the JSON.

`self-check.mjs` proves the lints one failure mode at a time on throwaway
fixtures (nineteen fixtures). `npm run verify` runs the lints, the self-check and
the 44 tests; CI runs `npm run modev:check` before `npm test`.

## Not built

- A `promote/` tool that proposes an edit as a diff. It lands when a lint has a
  mechanical fix worth proposing.
- A codemap `--json` emission from `scripts/codemap.ts`. The CLI parses the
  markdown today; when the generator gains the flag, the CLI prefers it and
  keeps parsing as the fallback.
