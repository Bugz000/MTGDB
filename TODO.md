# TODO

## Backend rewrite

- [x] Preserve the current frontend and its routes.
- [x] Benchmark indexed card reads and exact table counts.
- [x] Move exact dashboard count scans into a throttled, read-only worker.
- [x] Remove full-file integrity checks from startup and the initial boot audit.
- [x] Remove whole-database copies before each bulk import; replay archived, idempotent imports after failure.
- [ ] Move import parsing and database writes off the HTTP event loop.
- [ ] Split the monolith into focused configuration, storage, search, API, and importer modules.
- [ ] Keep import progress and job status visible through the existing API and TUI.
- [ ] Validate fresh startup and recovery on the target Linux runtime.

## Compatibility

- [ ] Add fixtures and regression coverage for search, card detail/dump, image cache, stats, health, and admin sync.
- [ ] Exercise MTGJSON, ManaPool ledger, Scryfall bulk/tag/rulings, and enrichment import replay.
- [ ] Confirm the existing frontend has no diff.

## Verification and delivery

- [x] Add Node's built-in test runner and worker scheduler tests.
- [x] Add a repeatable read-only SQLite benchmark.
- [ ] Capture post-change startup, search, and ingest benchmarks on the target runtime.
- [ ] Update README with the final architecture and setup.
- [ ] Commit and push each coherent milestone.
