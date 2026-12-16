# TODO

## Lifecycle performance

- [x] Compare direct and late-loaded relevance pages on real cards and verify ordered results.
- [x] Recheck set, tag and year search plans against the existing indexes.
- [x] Compare MTGJSON write order against a full 120,307-card Scryfall seed. Sorting was inconclusive across two real-archive samples, so source order remains.
- [x] Compare MTGJSON parser chunk sizes with full-archive parity. A 2 MiB input chunk reduced parse-plus-map time by 2.5% across six paired runs.
- [x] Benchmark MTGJSON SQL statement sizes against a full Scryfall seed. Five paired runs found 40-row statements 1.4% slower than 32, so retain 32.
- [x] Compare ManaPool sale statement groups from 64 to 90 on the retained archive. Indexed writes were effectively tied, so retain 64 rows and active sales indexes.
- [x] Replace the Scryfall JSONL reader after a full-archive production-mapping comparison showed 11.7% lower processing time per card with identical output; see bench/results.md.
- [x] Profile Scryfall card insertion, tag statements, indexes, FTS, and checkpointing per card. Corrected reverse-order tests found no repeatable gain from wider tag batches, SQLite worker threads, larger card transactions, or insert-only mode, so production defaults remain unchanged; see bench/results.md.
- [x] Use the parsed-JSON fast serializer for Scryfall legalities after profiling found bounded serialization dominated mapper CPU; full-archive map/tag cost fell 12.3% with matching output counts and checksum; see bench/results.md.
- [x] Compare rowid and WITHOUT ROWID metadata-tag storage with the tuned writer and real tag-search queries; WITHOUT ROWID reduced writes but slowed rare and broad searches, so keep rowid; see bench/results.md.
- [x] Remove dated archive paths from benchmark defaults; select the newest Scryfall card/archive set and MTGJSON AllPrintings archive under configured storage, with explicit paths still supported.
- [x] Recheck import and serving under concurrent HTTP load. Smaller MTGJSON batches worsened throughput and search tails, while 10,000-row batches improved median serving metrics. The measured default is now 10,000, with a bounded 1–10,000 environment override for memory-constrained hosts; see bench/results.md.
- [x] Test MTGJSON batch pacing under concurrent load. A 100 ms pause did not materially improve search p95, and 500 ms made it worse while reducing throughput. No production pacing change was justified; see bench/results.md.
- [ ] Continue reducing search p95 during sustained MTGJSON updates while preserving result accuracy and import throughput. The 10,000-row setting lowered the synthetic 100,000-card median to 236.02 ms; see bench/results.md.

## Storage and live ingestion follow-up

- [x] Benchmark 100,000 real card rows with idle and concurrent writes. SQLite led both read paths. The LMDB option covers card-row reads only.
- [x] Run longer mixed-load benchmarks before considering a full alternative storage backend. The one-hour and ten-minute runs are recorded in bench/results.md.
- [x] Confirm ManaPool and MTGJSON ingestion completed after Scryfall became available.

## Backend rewrite

- [x] Preserve the current frontend and its routes.
- [x] Cache frontend fallback availability at startup instead of probing the file on every fallback request.
- [x] Benchmark indexed card reads and exact table counts.
- [x] Move exact dashboard count scans into a throttled, read-only worker.
- [x] Remove full-file integrity checks from startup and the initial boot audit.
- [x] Remove whole-database copies before each bulk import; replay archived, idempotent imports after failure.
- [x] Move import parsing and database writes off the HTTP event loop.
- [x] Extract the Scryfall query compiler, color bit map, transactional batch writer, mana matcher, and FIFO database lock into testable modules.
- [x] Remove four declared packages that the backend does not use.
- [x] Split configuration, storage, API routes, and importer services into focused modules; keep server.js as the process composition root.
- [x] Extract SQLite open/migration/recovery lifecycle and fix the missing MANA_MATCH startup registration.
- [x] Extract the MTGJSON sync coordinator and cover checksum, archive, ingest, retry, and cleanup behavior.
- [x] Extract ManaPool archive download and sync coordination with atomic decompression and retry coverage.
- [x] Extract ManaPool completeness auditing with corrupt-file cleanup, freshness guards, and replay tests.
- [x] Extract Scryfall bulk listing, freshness, download, hash, transactional ingest, and retry coordination.
- [x] Extract Scryfall enrichment polling and make admin/image wake requests interrupt idle backoff.
- [x] Reuse search count/page statements through a bounded per-connection LRU cache.
- [x] Extract backup archive rehydration and ManaPool ledger fallback into a tested service.
- [x] Restore the exact local Scryfall JSONL card archive before replaying the ManaPool ledger.
- [x] Resume interrupted card archive replay from a persisted startup marker.
- [x] Check pending ManaPool ledger recovery independently of card-table state.
- [x] Replace per-card rehydration SELECTs with one known-ID scan and commit-aware Set membership.
- [x] Extract shared atomic downloads and streaming SHA256 hashing with abortable timeout cleanup.
- [x] Extract the periodic worker scheduler with tested leading cadence, retries, shutdown checks, and serial task execution.
- [x] Extract self-audit and deep repair coordination; await asynchronous schema repair and test overlap guards.
- [x] Extract allowlisted stats snapshot save/restore and sync timestamp hydration.
- [x] Reuse the streamed Scryfall archive SHA256 rather than rereading the full file for its sidecar.
- [x] Benchmark single-pass Scryfall hashing against the legacy write-plus-reread path.
- [x] Hash MTGJSON gzip output during its archive write instead of rereading the compressed file.
- [x] Use one asynchronous file stat on image-cache hits instead of blocking exists/stat calls.
- [x] Create the generic card-back SVG asynchronously and share concurrent creation requests.
- [x] Reuse fixed image-route SQL statements per DB connection and refresh after recovery.
- [x] Extract image-cache networking, integrity checks, back-face fallback assets, and preload scheduling.
- [x] Keep importer progress visible and merge worker history/lock status without clobbering HTTP state.
- [x] Test importer worker crash/restart and shutdown behavior.
- [x] Validate fresh startup and corruption recovery on the target Linux runtime.

## Compatibility

- [x] Add direct parser and route tests for search syntax, pagination, and error responses.
- [x] Add card detail/dump tests for validation, related data, enrichment, and response shape.
- [x] Add restore/resync route tests for allowlist behavior, worker availability, and response codes.
- [x] Add health/stats route tests for health metadata, stats identity, and request-ring bounds.
- [x] Add image-cache route tests for cache hits, stale files, misses, image-type validation, and back-face fallback.
- [x] Cover the incremental live-log API and embedded monitor page.
- [x] Test JSON and JSONL archive readers for gzip, malformed records, callback failures, and truncation.
- [x] Test ManaPool ledger append ordering, malformed replay, missing files, and append failures.
- [x] Test MTGJSON/Scryfall row mappings, SQL parameter coverage, and metadata tags.
- [x] Unit-test ManaPool row normalization, duplicate transaction IDs, and snapshot-price fallback.
- [x] Exercise ManaPool sales idempotence, ledger replay, and completeness auditing.
- [x] Exercise Scryfall card, rulings, and tag import replay and truncated-stream handling.
- [x] Exercise MTGJSON archive replay, write-failure recovery, and stream error propagation.
- [x] Exercise enrichment replay, checked-absent behavior, and retryable fetch/database failures.
- [x] Test Scryfall card API retry, timeout, 404, HTTP error, and limiter-release behavior.
- [x] Test rate limiter concurrency, interval spacing, lane priority, and idempotent release.
- [x] Test terminal UI selection for interactive, headless, and worker processes.
- [x] Preserve the existing visual design while improving responsive layout, health feedback, request cancellation, and browser history.
- [x] Add browser-level regression coverage for responsive layout, URL history, stale-request cancellation, and deferred raw-dump loading.
- [x] Use the bounded card-detail API for normal selection and defer the full related-record dump until the Raw Dump tab is selected; test shared API paths and abort-signal forwarding.

## Verification and delivery

- [x] Add Node's built-in tests for worker scheduling, action dispatch, search compilation, transactional batches, and lock ordering.
- [x] Test supervisor restart backoff, heartbeat watchdog, intentional shutdown, and fork failure.
- [x] Test runtime configuration defaults, environment overrides, paths, and disk-budget calculations.
- [x] Test database schema columns, indexes, migration coverage, FTS triggers, and SQLite pragmas.
- [x] Test orphan cleanup, invalid card IDs, streamed image-cache repair, and no-op audit passes.
- [x] Test per-connection statement reuse on card-detail routes and cache refresh after database recovery.
- [x] Test column upgrades, obsolete index removal, image-cache rebuilds, and FTS backfills.
- [x] Test WAL/SHM cleanup, snapshot retention, corrupt-candidate fallback, and lock release.
- [x] Add a repeatable read-only SQLite benchmark for point reads, FTS pages, name filters, card sales, and table counts.
- [x] Compare synchronous SQLite card/search reads with worker round-trip latency and event-loop timer lag.
- [x] Route expensive Scryfall search queries through a bounded four-connection read-only worker pool; keep short point reads in process.
- [x] Detect empty external-content FTS indexes from the FTS5 docsize table and defer full rebuilds to a worker.
- [x] Stop SQLite read workers before snapshot replacement so Windows can restore an open database safely.
- [x] Compare synchronous and worker FTS backfills with a repeatable synthetic benchmark.
- [x] Benchmark one-pass window-count search against the existing separate count and page queries.
- [x] Move snapshot copying and integrity validation off the HTTP thread; await worker validation before accepting a restore.
- [x] Compare synchronous and worker snapshot restoration time and event-loop delay, and cover restore fallback in smoke and unit tests.
- [x] Allow SQLite, image-cache, and archive storage to live on a separate volume; smoke the actual HTTP and frontend startup against isolated storage.
- [x] Test image-cache/archive eviction order, hysteresis, newest-source preservation, and audit overlap.
- [x] Add a synthetic ManaPool row-normalization throughput benchmark.
- [x] Add a synthetic Scryfall card-mapping throughput benchmark.
- [x] Add a disposable full Scryfall archive-import benchmark covering production parsing/mapping, card/ruling/tag writes, schema indexes, and FTS triggers.
- [x] Serve frontend assets, images, logs, and API routes under arbitrary reverse-proxy mount paths using relative browser URLs.
- [x] Reuse the parent card-batch transaction for metadata tags, avoid per-card savepoints, and test batch rollback on tag write failure.
- [x] Benchmark retained Scryfall JSONL parsing, row mapping, and tag derivation; avoid reserializing bounded source lines during bulk import.
- [x] Cache card-tag prepared statements and transaction wrappers per database handle while preserving per-card transactions.
- [x] Test bounded log ring wraparound, cursor ordering, and transfer cleanup.
- [x] Recover live log polling across server restarts and avoid scanning retained entries for empty polls.
- [x] Cancel supervisor retries on shutdown and isolate cleanup failures while draining HTTP connections.
- [x] Send graceful shutdown over IPC on Windows and verify a real service restart.
- [x] Measure populated HTTP startup with millions of sales and render long sales histories in batches.
- [x] Test supervised process restart and rollback of an interrupted SQLite transaction.
- [x] Guard manual deep repairs with a worker SQLite integrity check.
- [x] Serve the interface and diagnostics while storage initializes; retry unavailable searches.
- [x] Compare bounded log buffer write throughput against the prior array-splice strategy.
- [x] Capture target-runtime startup/search/FTS/index benchmarks and replay the full retained ManaPool JSONL ledger through the production reader/writer; see bench/results.md.
- [x] Run search-pool tests and startup smokes on GitHub Actions across Node 22, 24, and 26; run the synthetic performance suite on Node 26.
- [x] Compare pooled-search and card-tag write benchmarks locally on Node 22/24/26; see bench/results.md.
- [x] Compare Windows and Linux pooled search results from GitHub Actions run 49431713275.
- [ ] Compare card-tag write results on Linux after the workflow with the tag benchmark is pushed.
- [x] Add an optional live Scryfall download, streamed SHA256 and response-size validation when available, and full-import benchmark mode; retain and report network time separately from database import.
- [x] Measure the full raw ManaPool catalog import against the retained gzip archive; see bench/results.md.
- [x] Add a disposable raw-import experiment that defers the single-column sales index while retaining the card lookup index.
- [x] Compare 25,000 and 50,000 raw ManaPool batches; retain the faster 25,000-row default.
- [x] Compare deferred sales-index import time on the retained ManaPool archive; retain both production indexes during import.
- [x] Add a disposable MTGJSON import benchmark with optional SHA256-verified live download.
- [x] Run the full SHA256-verified live MTGJSON import and record the result.
- [x] Compare ManaPool sales index maintenance and deferred-build throughput with temporary SQLite databases.
- [x] Defer retained sales index creation during ledger restore and cover failure/restart recovery.
- [x] Add a disposable full-ledger replay benchmark using the production ManaPool JSONL reader and batch writer.
- [x] Compare 5,000 and 25,000 ManaPool replay batches on the first one million real ledger rows; see bench/results.md.
- [x] Replayed the full 5,588,032-row ManaPool ledger at the new 25,000-row default and recorded the comparison against the earlier 5,000-row full run; see bench/results.md.
- [x] Reuse ManaPool ingest counts during daily sync instead of parsing the full catalog a second time.
- [x] Await ManaPool sales-ledger append completion before reporting an import complete; cover pending asynchronous writes with a regression test.
- [x] Store ManaPool sales batches in a transactional outbox and recover failed or interrupted ledger appends.
- [x] Add bounded browser retries for temporary search failures and preserve pagination after a failed page.
- [x] Measure the outbox cost on the retained full raw ManaPool archive; see bench/results.md.
- [x] Record the full raw ManaPool comparison with both sales indexes deferred; see bench/results.md.
- [x] Defer indexes on an empty sales table with persistent recovery and guarded card reads.
- [x] Record the full archive benchmark of the production initial-index path; see bench/results.md.
- [x] Add keyboard access and accessible names to card search controls.
- [x] Serve compiled CSS locally and check stylesheet freshness in browser CI.
- [x] Skip abandoned searches in the SQLite worker queue and return Retry-After for temporary errors.
- [x] Coalesce identical in-flight searches with independent client cancellation.
- [x] Record the SQLite and LMDB document-store comparison and duplicate-search benchmark.
- [x] Validate Content-Length only for identity HTTP bodies; cover transparently decoded gzip responses with a local HTTP regression.
- [x] Defer WAL auto-checkpoints during ledger replay and verify restore/truncation behavior.
- [x] Review the initial Linux startup smoke and benchmark results from GitHub Actions.
- [x] Recheck the smoke and benchmarks after the ManaPool ledger-index milestone.
- [x] Update README after the backend module split and setup settle.
- [x] Commit each coherent milestone locally.


- [x] Guard ledger replay while sales indexes are deferred and resume interrupted restores.

- [x] Exercise a complete source build and restart against local HTTP fixtures.

- [x] Expose search readiness and source state in health responses and the browser.

- [x] Keep search counts and pages in one snapshot; benchmark a bounded count cache with SQLite version invalidation.

- [x] Preserve database files on corruption and validate snapshots before promotion.

- [x] Retry database initialization with bounded backoff while serving health.

- [x] Persist FTS rebuild intent across restarts and retry failed rebuilds.

- [x] Protect administrative actions with loopback checks or a configured bearer token.

- [x] Skip same-day ManaPool replay after verifying the archive signature and completed import audit.

- [x] Back off browser health polling and reuse selected card details.

- [x] Move full card dump reads and JSON encoding to a bounded read worker.

- [x] Bound search query complexity and unsafe pagination before compiling SQL.

- [x] Refresh pending sales for the selected card with cancellation and backoff.

- [x] Allow the live SQLite database to use a separate local path from shared archives.

- [x] Add a disposable HTTP soak benchmark with concurrent SQLite writes and RSS reporting.

- [x] Move card detail reads and JSON encoding to bounded workers and retry busy responses in the browser.

- [x] Coalesce duplicate image downloads and bound speculative preload scheduling.

- [x] Move image audit reads off the HTTP thread and bound asynchronous eviction.

- [x] Apply timeouts to streamed image and Scryfall card response bodies.

- [x] Share the rate limiter timer and honor priority during interval waits.

- [x] Batch image hits and move image metadata writes off the HTTP thread.

- [x] Check cached image HTTP responses under a SQLite write lock and conditionally evict stale rows in the writer.

- [x] Include cached images and persisted hit counts in the HTTP soak.

- [x] Move periodic stats snapshots to the SQLite writer and coalesce pending snapshots.

- [x] Retry busy Raw Dump requests and cancel retries when leaving the tab.

- [x] Stop reading dump sales when the client cancels.

- [x] Bound active encoded dump buffers for slow clients.

- [x] Move audit persistence, retention and passive checkpoints off the HTTP thread.

- [x] Run deep card and image repair on a dedicated worker.

- [x] Bound asynchronous image checks and conditionally remove stale metadata.

## Findings

- Runtime check: `U:\node_modules\better-sqlite3` loads as a package but its native addon is Linux-built and incompatible with this Windows Node host; do not overwrite the shared addon to force local tests.
- Recovery bug: both corruption recovery and snapshot restore called an undefined `removeDbSidecars()`. `lib/database-files.js` now removes only the SQLite WAL/SHM sidecars and propagates real filesystem errors.
- SQLite is staying: a read-only Python 3.11.9 / SQLite 3.45.1 benchmark over the mapped share measured primary-key reads at 1.328 ms p50 / 2.009 ms p95 (500 IDs), FTS pages at 15.819 ms p50, card-sales details at 0.647 ms p50, and the exact 5,588,065-row sales count at 11.387 seconds. The queryable 6.42 GB snapshot was retained under a .corrupt filename and was not integrity-checked; exact counts remain off-thread.
- `idx_sales_scryfall` looks duplicative beside `(scryfall_id, date, source_date)`, but SQLite chooses it for the covering full-table orphan audit. Keep it; card detail uses the composite index.

- [x] Investigate raw dump queue rejections under 32-client load and verify a larger bounded backlog.
- [x] Add a card detail worker progress watchdog and regression tests.
- [x] Confirm the watchdog revision under sustained HTTP load; record results in bench/results.md.

## Lifecycle profiling

- [x] Profile Scryfall card ingestion and compare initial index build strategies.
- [x] Profile ManaPool parsing, normalization, SQLite and ledger stages.
- [x] Profile MTGJSON parsing, mapping and writes per card on a retained archive.
- [x] Measure HTTP search, detail and image stages per request and optimize FTS counts and page plans.
- [x] Optimize cached image delivery and measure browser revalidation behavior.
- [x] Measure detail response costs with paged sales and compare against the full response.

- [x] Benchmark cold metadata tag searches and bound distinct-tag lookup with a scan fallback.

- [x] Benchmark unique-search partition indexes and their Scryfall refresh cost.

- Continue measuring the MTGJSON write path and search-cache behavior under background imports. The UUID index removal is complete.

- MTGJSON checkpoint deferral is complete. Continue measuring the remaining write and mapping stages and HTTP latency under import load.

- Initial Scryfall checkpoint deferral is complete. Continue profiling the next largest stage and serving latency.

- Continue profiling the largest measured ingestion stage after the Scryfall batch-size improvement.

- Measure the updated MTGJSON mapping and full import after the serialization improvement.

- Continue profiling MTGJSON input and SQLite writes after the decoder change.
