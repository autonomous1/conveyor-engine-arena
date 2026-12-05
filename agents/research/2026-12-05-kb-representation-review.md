# Knowledge-base representation review — what kind of KB this is, and how to improve it

| | |
|---|---|
| **Question** | Review the `agents/*-kb.md` representation (and the split `*-flow`/`*-model` files): storage method (prose vs tables), the KB type, and improvements against similar KB representations. |
| **Decision it informs** | Whether to keep the prose/tables model or move the semantic core to a machine-readable schema, and which structural gaps to close first. |
| **Timebox** | 55 min (spent ~50). |
| **Window** | 2026-12-05 12:29 → 13:30 America/New_York. |
| **Read** | `agents/{host,shared}-kb.md`, `agents/{host,shared}-{flow,model}.md`, `agents/{client,bot}-kb.md`, `packages/modev/{lints,lib,cli.mjs}`, `agents/model-developer-role.md`, `AGENTS.md` (injected). |

## Classification

The KB is a **layered, section-addressable architecture reference model** — not a generic wiki:

- **Viewpoints per layer** (host / shared / client / bot), each a numbered section sequence; **two of the four are
  split** into a flow half and a model half (the 78 % read-window rule), with 18-line **index stubs** that map pre-split
  section numbers to files (`host-kb.md`, `shared-kb.md`). Section numbers are a **public retrieval API**
  (`modev query section <layer> <§N>` resolves through the index).
- **A state-model specification**: §13 in each layer is a table of containers/keys/writers/lifetimes with an
  **S / B / X** classification (structural, behavioural, cross-boundary), an **invariant index** with test pins, and
  **lifetime rules**.
- **An informal ontology**: entities (Pawn, Door, Cab, Pickup, Claim) are rows in `shared-model §13.6`, queried by
  `modev query entity`; relations are prose ("`X` rows link to host/client §13").
- **A symbol index underneath**: every claim names a file and symbol; the codemap owns `:line` (the client header states
  this explicitly). The KB is the semantic map, the codemap the mechanical index.
- **Delivered as Markdown prose + tables**, consumed by agents through `modev` section/symbol/entity queries.

In familiar terms: it is a **reference + explanation** knowledge base (Diátaxis), a **partial arc42 description**
(building-block/runtime/cross-cutting/decisions present; context, deployment, quality, glossary absent), a **C4-ish
hierarchy** without diagrams, and a **lightweight ontology** that is not machine-readable. It is not a decision log
(`decisions.md` is separate) and not a tutorial.

## Measured representation (2026-12-05)

| File | Lines | §§ | Table rows | Code idents | Prose lines | S/B/X rows | `@invariant` | `Owns:` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `host-kb.md` (index) | 18 | — | 4 | 0 | 13 | — | 0 | 0 |
| `shared-kb.md` (index) | 18 | — | 4 | 0 | 13 | — | 0 | 0 |
| `host-flow.md` | 201 | 10 | 0 | 128 | **190 (95 %)** | 0 | 0 | 10 |
| `host-model.md` | 251 | 5 | 55 | 253 | 180 (72 %) | 36 | 2 | 1 |
| `shared-flow.md` | 174 | 10 | 30 | 111 | 133 (76 %) | 0 | 0 | 7 |
| `shared-model.md` | 191 | 3 | 68 | 230 | 108 (57 %) | 41 | 1 | 1 |
| `client-kb.md` | 287 | 14 | 61 | 326 | 203 (71 %) | 40 | 2 | 11 |
| `bot-kb.md` | 208 | 12 | 35 | 177 | 155 (75 %) | 20 | 0 | 6 |
| **total** | **1,348** | **54** | **257** | **1,225** | — | **137** | **5** | **36** |

Other facts: **no diagrams** (no Mermaid/ASCII), **no glossary**, **no `file:line` references** (by design: file +
symbol, line owned by the codemap), **one decision reference** across all eight files (`D…`), **bot §9–10 are absent**
(1–8, 11–14), **client is the next split candidate** (287 lines), `modev drift` reports **no drift**, and the
`modev:check` lints enforce **length (78 % of 400 = 312 lines)**, **section references**, and **count claims**
("N `always` gates" must equal `test/scopes.json`). Usage: 165 `section` queries vs 140 `symbol`; top sections are
**bot §3 (23×)**, **bot §13 (12×)**, **shared §6 (12×)**, **bot §5 (10×)**, **host §5 (9×)**.

## What already works (keep)

1. **Single-source discipline**: the layer map is declared once (`shared-flow §1`) and the other files *point* to it
   ("a second copy is the drift hazard the single-source table exists to prevent"). This is rare and valuable.
2. **Index stubs with pre-split section numbers** keep citations stable while splitting for the read window.
3. **S/B/X classification + invariant index + test pins** is a real state-model spec, not a wiki dump.
4. **`**Owns:**` one-liners** at the top of most flow sections (36 total) are exactly the "summary-first" pattern agents
   need; the model halves mostly lack them.
5. **Lints that pin claims** (`kb-length`, `kb-section-refs`, `kb-count-claims`) plus `modev` identifier checks = living
   documentation with teeth.
6. **Section/entity addressability** through `modev` (deterministic retrieval, no whole-file reads), and a clean drift
   report.
7. **Honest gaps** (§14 open gaps, candidate invariants) instead of pretending completeness.

## Similar representations and what to borrow

| Representation | What it is | Overlap | Gap in this KB |
|---|---|---|---|
| **arc42** (<https://arc42.org/overview>) | 12-section architecture template: goals, constraints, context, strategy, building blocks, runtime, deployment, crosscutting, decisions, quality, risks, glossary | building blocks, runtime, crosscutting, decisions; ~60 % of arc42 | **context & scope**, **deployment**, **quality requirements**, **glossary**, **risks/tech debt** (open gaps exist but not as a view) |
| **C4 model** (<https://c4model.com/>) | hierarchical abstractions + diagrams: system/container/component/code, plus dynamic/deployment | layers ≈ containers, sections ≈ components, codemap ≈ code | **no diagrams**, no explicit context/container/component views |
| **ISO/IEC/IEEE 42010** (<https://en.wikipedia.org/wiki/ISO/IEC_42010>) | architecture description: stakeholders, concerns, viewpoints, views, correspondences | layer viewpoints, S/B/X correspondences | no stated **concerns/stakeholders**, no viewpoint rationale, no correspondence rules between views |
| **Diátaxis** (<https://diataxis.fr/>) | four doc types: tutorials, how-to, reference, explanation | reference (state tables) + explanation (flows) | no **how-to** (task recipes: "add a frame", "add a state field"), no tutorial; reference/explanation mixed in one file |
| **SKOS / OWL** (<https://www.w3.org/TR/skos-reference/>) | machine-readable concept schemes: concepts, prefLabel/altLabel, definitions, broader/narrower/related, notes | concepts, labels, relations, notes | the KB is **prose**, not RDF/JSON: no concept URIs, no typed relations, no queryability beyond text |
| **llms.txt** (<https://llmstxt.org/>) | curated, concise entry index with links + one-line descriptions, token-bounded | `host-kb`/`shared-kb` indexes are llms.txt-shaped | no top-level entry map for the whole KB, no token budgets, no per-section descriptions in one place |
| **GraphRAG** (entity/relation graph + community summaries) | retrieval over a typed graph with summaries | `modev entity` is a seed; S/B/X rows are relations | no generated graph, no section summaries for retrieval, no relation types (owns/produces/consumes/predicts) |
| **ADR** (<https://adr.github.io/>) | dated decision records with context/consequences | `decisions.md` exists separately | KB rows rarely link `D#` (one mention); no rationale trace from invariant to decision |
| **Living documentation** (Martraire) | docs pinned by tests/lints, generated from code | `kb-count-claims`, `kb-section-refs`, invariant test pins | coverage/staleness not measured; no generated tables from the codemap/state rows |

## Improvement areas (ranked by leverage)

### 1. Machine-readable semantic core (highest leverage)

Keep Markdown for the *why*, but move the **reference rows** into YAML/JSON with a schema, then generate the tables:

```yaml
# agents/model/shared-state.yaml (illustrative)
- id: shared.state.snapshot-sequence
  layer: shared
  kind: entity            # entity | container | invariant | relation | flow
  symbols: [applySnapshot, Snapshot]
  file: src/shared/arena-view.ts
  tests: [test/replication.test.ts]
  invariants: [I-snapshot-order]
  lifecycle: per-frame
  class: B                # S | B | X
  relations:
    - { type: produces, target: client.state.snapshot }
```

- JSON Schema + `modev:check` validate it; `modev query entity`/`section` read it; Markdown tables are generated.
- Benefits: no table/prose drift, coverage queries, machine-checkable cross-layer edges, a clean basis for a graph.
- Cost: a migration task per layer; the prose stays.

### 2. Stable IDs + traceability

Give every row and invariant a stable ID (`KB-<layer>-<§>-<n>`), and add to each: **test file**, **code tag**
(`@invariant`), **decision** (`D#`), **last verified commit**. Then a **traceability matrix** (invariant → test → code →
section) can be generated and checked. Today there are **zero** `file:line` refs (intentional) and **one** `D#` ref —
the link from the KB to tests/decisions is thin.

### 3. Section template (summary-first)

Every section gets a fixed 4-line block before prose:

```
**Owns:** …            (already on most flow sections)
**Key entities:** …
**Invariants:** … (links)
**Read next:** … (siblings + codemap symbol)
```

Model halves get the `**Owns:**` line they currently lack, so an agent reading `host-model §13` gets the same entry cue
as a flow section.

### 4. Close the structural gaps against arc42 (cheap, high value)

- **Context & scope**: external boundaries (kernel, browser, host, bot, blueprint-scene) and what crosses each.
- **Deployment**: `dsh web` + host + browser + bot processes; ports, env, assets.
- **Quality requirements**: frame budget (16.7 ms/60 Hz), host tick (20 Hz), test count, plan budgets.
- **Glossary / ubiquitous language**: snapshot, frame, tick, claim, pawn, seat, place, portal, region, interest radius.
- **Risks & tech debt**: fold the existing §14 "open gaps" into a first-class view; add the 58 lock disagreements and
  the KB split debt.

### 5. Diagrams (Mermaid, text-renderable for agents)

State diagrams for §13 lifetimes (Boot → Ready → …, pawn lifecycle, door lifecycle, grenade flight/land/blast), sequence
diagrams for the snapshot path, fire/hit, grenade, claim, and door-open; a C4-ish context/container diagram. Agents can
read Mermaid as text; it is the fastest comprehension upgrade per line.

### 6. A top-level entry map (llms.txt-style)

`agents/KB-INDEX.md`: one H1, a blockquote summary, then per-layer links with one-line descriptions and **token/line
budgets**, plus **task recipes** ("adding a state field", "adding a wire frame", "adding a bot goal") that name the exact
sections to read. The current `host-kb`/`shared-kb` stubs are per-layer; a single entry map removes the guess of
"which KB do I read first".

### 7. Split `client-kb` and give bot §9–10 a registry

Client is 287 lines (the next split candidate at 313 max). Bot's §9–10 gap is permanent because section numbers are the
API; add a **section registry** (`sections.json`: layer → number → title → file → status `active|retired`) so gaps and
retirements are explicit and lint-checked, instead of surprising an agent.

### 8. Coverage + staleness metrics in `modev:check`

Add lints: (a) every exported symbol in a layer is referenced by ≥ 1 KB row (coverage %); (b) every invariant row has a
test pin or explicit `(test lands …)`; (c) every `D#` reference exists in `decisions.md`; (d) every row's
`file`/`symbol` resolves (identifier existence is already checked). Report a **KB health** line (coverage, stale rows,
split budget) on each run — the lint framework already exists.

### 9. Graph rendering of the semantic core

Once (1) exists, emit a JSON/CSV graph (`owns`, `produces`, `consumes`, `predicts`, `guards`) and use it for retrieval
(`modev query relation …`) and cross-layer contract checks (e.g., every `X` row on the host has a matching client row).
This is the GraphRAG-lite step: typed edges + generated section summaries beat long prose for agent retrieval.

### 10. Prose budget by doc type

Flow docs are up to **95 % prose** (`host-flow`: 190/201) while model docs are table-heavy. Adopt a rule: *enumerable
facts → tables; rationale and trade-offs → prose; ordering/lifecycle → numbered list or Mermaid*. Target a
reference/explanation split per Diátaxis: `*-flow` = explanation + flow ordering; `*-model` = reference tables; add
`how-to` files for tasks.

## Proposed phased plan

| # | Task | Owner | Gate |
|---|---|---|---|
| K0 | Add the section registry + `**Owns:**` on model sections + split `client-kb` | coder | `modev:check` green; no section ref breaks |
| K1 | Define the YAML/JSON schema for rows/invariants/relations; migrate **shared-model** first as the pilot | coder | generated `shared-model` identical in content; schema lint |
| K2 | Migrate host/client/bot rows; generate Markdown tables; traceability matrix (invariant → test → code) | coder | coverage report; drift clean |
| K3 | Add the missing arc42 views (context/deployment/quality/glossary), Mermaid diagrams, top-level `KB-INDEX.md` | model | every view ≤ 78 % window; lint green |
| K4 | Graph export + relation queries + section summaries for retrieval | model + coder | `query relation` returns cross-layer edges; no source edits |

## Open questions

1. **Schema home**: `agents/model/*.yaml` (source) with generated `agents/*-kb.md`, or Markdown with YAML front matter
   per section? The former is cleaner; the latter keeps single-file reads.
2. **Section numbers as API**: keep them stable forever (registry + retired status) or introduce opaque IDs
   (`host.state.snapshot`) and treat §N as an alias? Opaque IDs are the durable fix; the query tool can map both.
3. **How much prose to keep**: the "why" is the KB's differentiator; the proposal keeps prose but moves enumerable facts
   to generated tables. Confirm the split.
4. **Diátaxis how-tos**: are task recipes a new `agents/how-to/` set, or §1 preambles? A separate set keeps reference
   lean.
5. **GraphRAG now or later**: the graph is cheap once K1 exists; defer retrieval changes until coverage is measured.

## Confidence

`verified locally` — every count in the table, the lint list, `modev` queries/usage, the drift result, the section gaps.
`documented externally` — arc42, C4, ISO 42010, Diátaxis, SKOS, llms.txt descriptions (URLs above). `inferred` — the
benefit of the schema/traceability/graph steps (no prototype yet) and the prose/table target ratios.
