# Proto→src migration prompt (D34)

Use this prompt for a coder migration from `packages/bot-client/proto` to
`packages/bot-client/src`. The migration task file supplies the task number, base
commit, published `proto/` diff, Files table, test scope and task-specific design;
this prompt supplies the productionization contract. It is not permission to
design new bot behaviour.

Read `agents/AGENTS.md`, `agents/coder-role.md`, the task file, the published
diff, the driver it cites and the POC report. The published diff is the
**checklist, never a patch** (`git apply` is forbidden). If the task does not name
the new/updated unit test files and the production docs, stop and ask for a
corrected migration task (D34).

## This is productionization, not a copy

1. **Migrate every published file and hunk.** Re-express the proto in production
   shape (types, error handling, naming, `.js` imports, headers/tags) while
   preserving its order, constants and guards. Account for every file/hunk in the
   migration map; defer only with a reason. Do not design new behaviour, add a
   guard, choose a new route or change a proven constant. If a unit test exposes a
   defect in the proto, HALT and report it for the bot lane; do not fix the
   behaviour in `src/`.

2. **Complete the production documentation.** Every migrated module gets the
   four-slot header (`ARCHITECTURE` / `Wiring` / `Order` / `Invariants`) even if it
   exports only one symbol. Every new/changed export gets JSDoc; tag the invariants
   and contracts (`@invariant` with its test, `@pre`/`@post`/`@why`/`@when`/`@see`
   as applicable). Comment the non-obvious constants, guards and order. Carry the
   prototype's why and failure evidence into production wording; remove POC-only
   labels, debug scaffolding and `proto`/worker-only hooks unless the task
   explicitly names them as required production instrumentation.

3. **Add/update the unit tests.** For every migrated behaviour, add or update a
   unit test in `test/` that pins the driver's operation, constant/guard and order.
   Mirror the live options and fixtures. The tests must fail first on the base and
   preserve the existing tests; give the test count before → after. The test files
   are part of the task's Files table; if a new test matches no scope, the task
   updates `test/scopes.json`. The bot-developer's live proto parity is a separate
   check; it does not substitute for the unit tests.

4. **Run the actual unit tests.** Run `npm run typecheck` and the task's one
   scoped unit-test command (for example `npm run test:scope bot` or
   `npm run test:related -- <files>`); it must select the new/updated unit tests.
   Capture the fail-first and passing output, the command, `selected N/<total>` and
   the timing. Do not run the full `npm test`; do not run a `--tree proto` live run
   in place of the unit tests. Run `npm run build` only if the task's acceptance
   requires it.

5. **Report and stop.** Report changed files/symbols, the docs completed, the new
   test cases, fail-first and scoped-test output, the migration map and the
   residual diff. End after the report; the operator performs the source→proto
   re-sync and the git commit.

## Do not

- run `scripts/sync-proto.sh`;
- copy `src/` over `proto/`, edit/delete `proto/`, or use `git apply`;
- run `git add`, `git commit` or `git push`;
- edit files outside the task's Files table, design new behaviour, or weaken/skip
  a test to get green.

The operator owns the source→proto re-sync and the git commit after the report.
