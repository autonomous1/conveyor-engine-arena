# Polymorphism for bot brains — JSON inheritance without copy/paste drift

| | |
|---|---|
| **Question** | Can a brain JSON inherit from one or more JSON files and replace/extend parts (OO-style), so a fix in a shared section lands once instead of in every copy? |
| **Decision it informs** | The `brains/` format next step: `extends` + overlays vs the current copy-a-file workflow, and the merge/validation semantics that must be specified before anyone writes a third brain. |
| **Timebox** | 60 min (spent ~55). |
| **Window** | 2026-12-07 13:39 → 14:40 America/New_York. |
| **Read** | `brains/` (README, `roles.json`, the two brains), `packages/bot-client/src/brain-json.ts` (loader/validation), `brain-genome.ts`, `scripts/brain-ga.mjs`, `scripts/build-client.mjs`, `scripts/check-web-bundle.mjs`. |

## Answer

**Yes — and the current data already proves the need.** The two brains share **79 of 85 common leaves byte-for-byte**; the
commander has **6 differing leaves** and is **missing 16 leaves the soldier has** (they silently fall back to
`DEFAULT_DOCTRINE`). The README's "Adding a brain" step is literally *"Copy `soldier-default.json`…"* — a fix to a shared
section must be applied to every copy by hand, and the 16-leaf gap shows copies already drift.

The clean fit is **single-inheritance base + ordered overlays/mixins**, not arbitrary multiple inheritance:

- **`extends`** — one or more file paths, resolved left-to-right (later wins). A base plus leaf overlays; diamonds are
  forbidden by rule ("an overlay may not extend an overlay that another overlay extends") or linearised explicitly.
- **Merge policy by tier** — objects deep-merge; scalars replace; **arrays of `policy.actions`/`policy.goals` merge by
  `id`** (replace same id, append new, keep base order); plain arrays replace; `null` deletes a map key; expression
  objects are replaced whole (never patched inside an `if`/`var` tree).
- **Resolve, then validate** — the existing `only`/type/expression checks run on the merged object, with errors naming the
  source chain; a resolved hash is logged and can be snapshotted.
- **Resolve at load** (today's `loadBrain`), ship the source files as now; add `brains:resolve` and `brains:check` tools
  and a CI test that every brain resolves and the two current brains resolve to their current bytes.

This is the same shape as **JSON Merge Patch (RFC 7396)** for object semantics, **Kustomize base + overlays** for the
variant workflow, and **`tsconfig` `extends`** for JSON config inheritance. JSON Schema's `$ref`/`allOf` is for *schema*
reuse, not for value inheritance — use it only to validate the source and resolved files.

## 1. Current state (measured)

| Item | Value |
|---|---|
| brain files | `soldier-default.json` (733 lines, 101 leaves), `commander-flank.json` (709 lines, 85 leaves) |
| role map | `brains/roles.json` (27 lines): `soldier` → soldier-default; `commander` → commander-flank |
| shared leaves | **85 common; 79 identical; 6 differ** |
| differing paths | `id`, `role`, `risk`, `policy.params.fireS`, `doctrine.attack.retreatHp`, `policy.goals` |
| only in soldier | **16 leaves** (e.g. `doctrine.attack.faceRad`, `faceSettleMs`, `slideOffsetsRad`, `standoffProbeM`, `straightProbeM`, `doctrine.movement.graphWaitMs`, `pickupWaitMs`, `queueArrivalM`) — the commander silently uses `DEFAULT_DOCTRINE` for all of them |
| loader | `loadBrain(path)` reads **one** file; `mergeDoctrine` already merges the file's `doctrine` **over `DEFAULT_DOCTRINE`**; `only()` rejects unknown keys; policy expressions validated with a whitelist, depth ≤ 8, ≤ 64 nodes |
| inheritance today | **none** (`rg extends|inherit|overlay|mixin` finds nothing in `brains/` or the loader) |
| build/dist | `build-client.mjs` copies `brains/` **byte-identically** to `dist/web/brains/`; `check-web-bundle.mjs` verifies it |
| GA | `brain-genome.ts` has a fixed `GENE_PATHS` whitelist; `setGene` deep-clones and never mutates the loaded brain |

So the loader is already half-way there: **doctrine-over-defaults is an inheritance merge with a built-in base**. What is
missing is file-to-file `extends` and a policy merge.

## 2. The polymorphism menu

| Pattern | Fit | Notes |
|---|---|---|
| **Single `extends` (prototype chain)** | **v1** | One base per brain, deep merge, child wins. Simple to reason about, validate and diff. |
| **Ordered mixins / overlays** | **v1.1** | A base plus named fragments (`combat-aggressive`, `cautious`, `flank`); later wins. Keep leaf-only to avoid diamonds. |
| **Multiple inheritance (diamond)** | **avoid** | Precedence is ambiguous and merge conflicts are invisible; if ever needed, linearise (C3-style) and document. |
| **Composition / fragments** | **recommended alongside** | Orthogonal concerns (`doctrine.movement`, `doctrine.attack`, `policy`) as fragments; a brain lists the ones it uses. Better than one 700-line base. |
| **Parameterisation by role/risk** | **already present** | `roles.json` maps role+risk → file; when variants differ only in numbers, a role/risk bundle is cheaper than a new brain file. |
| **JSON Schema `$ref` / `allOf`** | **validation only** | Reuses *schema*, not values; `$ref` cannot override a value — not a substitute for `extends`. <https://json-schema.org/understanding-json-schema/structuring> |
| **JSON Merge Patch (RFC 7396)** | **semantics reference** | Object merge, `null` deletes, arrays replaced — the exact rules to copy for maps. (RFC 7386 is obsoleted by 7396.) <https://datatracker.ietf.org/doc/html/rfc7396> |
| **Kustomize base + overlays** | **workflow reference** | The base stays untouched; variants are overlays; "rebase from the source material to capture improvements" is precisely the bug-fix-propagation goal. <https://kubectl.docs.kubernetes.io/guides/introduction/kustomize/> |
| **`tsconfig` `extends`** | **precedent** | JSON config inheritance; relative paths; arrays such as `files`/`include` are replaced, not merged. <https://www.typescriptlang.org/tsconfig/extends.html> |
| **Markdown/front-matter inheritance** | **no** | The brain is data, not docs; keep the format strict JSON. |

## 3. Recommended format (v1)

```jsonc
// brains/soldier-default.json  (a leaf: no extends, or extends "base.json")
{
  "v": 1,
  "extends": "base.json",          // string or [string, ...] (later wins)
  "id": "soldier-default",
  "role": "soldier",
  "risk": "medium",
  "doctrine": { "attack": { "retreatHp": 25 } },     // override one leaf
  "policy":   { "params": { "fireS": 8 } }            // policy params merge by key
}
```

```jsonc
// brains/commander-flank.json
{
  "v": 1,
  "extends": ["base.json", "overlays/aggressive.json"],
  "id": "commander-flank", "role": "commander", "risk": "high",
  "doctrine": { "attack": { "retreatHp": 35 } },
  "policy": {
    "params": { "fireS": 6 },
    "goals": [ { "id": "assault", "priority": { "if": [ { "var": "targetPresent" }, 70, 0 ] } } ]
  }
}
```

**Resolution rules (must be written in `brains/README.md`):**

1. Load `extends` in order (recursively); a file may extend at most one base in v1; a later file wins.
2. **Objects** deep-merge; **scalars/booleans/strings** replace; **`null` deletes** the key (map level only).
3. **`policy.params` / `policy.facts` / `policy.orders`** merge as maps (child wins, `null` deletes).
4. **`policy.actions` / `policy.goals`** merge **by `id`**: same id replaces the row, new id appends after the base; order
   otherwise preserved. Deletion via `"$drop": ["id", …]` if needed (v1.1).
5. **Expression objects** (`if`, `var`, `and`, …) are replaced whole — a child never patches inside an expression tree.
6. `id`/`role`/`risk` are inherited but overridable; `extends` is stripped from the resolved brain.
7. Cycle detection, max depth 5, unknown file → error naming the chain; post-merge validation runs the existing
   `only`/type/expression checks on the **resolved** object, with errors like
   `brain brains/commander-flank.json (via base.json) doctrine.attack.retreatHp: expected a finite number`.

**Why not deep-merge arrays?** `policy.goals`/`actions` are ordered and id-identified; by-id merge makes "replace the
assault goal" explicit and reviewable, while a deep index merge would silently reorder or duplicate rows. Plain arrays
(`slideOffsetsRad`) replace — a partial merge there is a bug generator.

## 4. Tooling and CI

| Tool | Behaviour |
|---|---|
| `loadBrain` | resolves `extends`, merges, validates, logs `BRAIN … sources=base.json,overlays/aggressive.json resolved=<hash>` |
| `brains:resolve <file>` | prints the resolved brain and the source chain + hash (debugging/diffing) |
| `brains:check` | resolves every `roles.json` brain and every `brains/*.json`; fails on cycle/unknown/merge error; prints the health line |
| tests | `resolve_extends_*`: base+override → expected; by-id action replace; `null` deletes; cycle error; unknown executor still rejected after merge; **golden snapshots**: resolving the two current brains must deep-equal today's files (so the migration is provably behaviour-preserving) |
| build | ship the source `brains/` as today; resolution happens at load (one code path, no build-order surprise); `check-web-bundle` keeps its byte-identity check |

The resolved hash matters for the GA: a score is only comparable if the resolved brain (not the file set) is identical.

## 5. Migration plan (the current two files)

1. **Snapshot**: resolve the two current files (no `extends`) to canonical JSON; those become the parity targets.
2. **Extract the base**: the 79 shared leaves into `brains/base.json` (doctrine + policy params/facts/actions/goals common
   to both). Keep the *soldier's* values as base values.
3. **Commander overlay**: the 6 differing leaves; for the 16 leaves only the soldier has, either inherit them (behaviour
   changes to the soldier's values) or write them explicitly with today's `DEFAULT_DOCTRINE` values (behaviour preserved).
   Choose **preserve**: the overlay lists all 16 so the resolution is byte-equal. (Then a follow-up may intentionally
   align them.)
4. **Parity**: `resolved(soldier) === snapshot(soldier)` and `resolved(commander) === snapshot(commander)`, deep-equal;
   tests assert both.
5. **Retire copies**: `soldier-default.json`/`commander-flank.json` become small overlays; update the README's "Adding a
   brain" to "extend a base and list your overrides" (delete the copy instruction).
6. **Bug-fix workflow**: edit `base.json` once → `brains:check` resolves all → the diff shows the intended change in every
   variant; no copy edits.

## 6. GA interplay

- Resolve **before** the genome is applied; genes address **resolved paths** (`GENE_PATHS` unchanged).
- Mutating a base leaf affects every descendant; mutating an overlay leaf affects one brain. Record the **owning file** in
  the provenance so a promoted mutation can be written back to the right overlay (not the base).
- Keep the genome whitelist: it already prevents expression-shape mutations; inheritance does not change that.

## 7. Risks

| Risk | Effect | Mitigation |
|---|---|---|
| Diamond / order ambiguity | two variants disagree silently | v1 single base + leaf-only overlays; if multiple, linearise and document |
| Merge surprises on arrays | goals duplicate/reorder | by-id merge for `actions`/`goals`; plain arrays replace; test both |
| Hidden coupling to base | a base tweak changes many brains | base is a reviewed file; `brains:check` diff + resolved hash in the run log |
| Stale overlay keys | overlay names a leaf the base dropped | post-merge `only()` catches unknown keys; a removed base leaf becomes an error (good) |
| Validation cost | resolve at load only; one-time per session | cache resolved per file+mtime if it ever matters (it will not at two files) |
| GA score comparability | different resolved brains under one name | log the resolved hash with every score |

## 8. Open questions

1. **One `extends` or a list?** Recommend a list from day one (later wins) but enforce "one base + leaf overlays" until a
   real need for diamonds appears.
2. **Deletion syntax**: `null` (RFC 7396) for map keys; `$drop` for action/goal ids. Confirm the reviewer will remember
   `null` means delete, not "set to null".
3. **Resolve at load vs build**: load keeps one code path; build would let the host serve resolved files. Recommend load +
   hash; revisit if the host ever needs to validate without the loader.
4. **Base file granularity**: one `base.json` (79 leaves) vs fragments (`movement.json`, `attack.json`, `policy.json`).
   Fragments are cleaner long-term; v1 can start with one base and split later (the merge rules do not change).
5. **Overlay naming**: `brains/overlays/*.json` vs a `mixins` key. Naming is cosmetic; pick one and lint it.
6. **Does the GA mutate overlays only?** If base leaves are also genes, one promoted mutation changes the whole family —
   that may be desirable for "the doctrine", dangerous for "this variant".

## 9. Confidence

`verified locally` — the file/leaf counts, the 79/6/16 split, the loader's `mergeDoctrine`/`only`/expression validation,
the byte-copy build, the genome whitelist, the README's copy instruction. `documented externally` — JSON Merge Patch,
Kustomize overlays, JSON Schema composition, `tsconfig` `extends` (URLs above). `inferred` — the migration's exact
behaviour-preserving overlay for the 16 leaves (needs the resolver's diff) and the long-term fragment split.
