# Completed

## 2026-12-15 — Reverse-proxy paths and MTGJSON import profiling

- Use browser-relative URLs and normalize reverse-proxy mount prefixes dynamically on the server. Assets, cached images, logs, API routes, and extensionless mount roots are covered by the startup smoke test. No configured base path is required.
- Compare full-archive MTGJSON parsing and mapping across chunk sizes, then raise the stream default to 2 MiB after matching row-ID digests and a 2.5% paired improvement.
- Add full-seed write-order and SQL statement-size benchmarks. Sorting was inconclusive and 40-row statements were slower, so production retains source order and 32-row statements.
- Compare ManaPool sale statements from 64 to 90 rows on 60,532 real sales. The production indexed path was tied, so retain 64-row statements and active indexes.
- Replace the Scryfall JSONL readline loop with a chunked decoder after two paired full-archive runs reduced mapping time from 245.13 to 216.39 us/card (11.7%) with identical 120,307-card and mapping checksums.
- Verification passed with 438 Node tests and 2 skips, 34 browser tests, and the proxy-shaped HTTP startup smoke test.

## 2026-12-15 — Tag and year search plans

- Replace per-card tag lookups with set-based row-ID matching. Use the existing release-date index for year equality.
- Verify nulls, negation and date-prefix behavior. The 120,000-card benchmark reduced missing-tag searches from 999 to 231 ms and year searches from 18.33 to 3.91 ms.

## 2026-12-15 — Set search index

- Match the set-code index collation to the search query and migrate existing indexes atomically. A 120,000-card benchmark reduced a matching set search from 16.02 to 2.32 ms.

## 2026-12-15 — Bounded JSON serialization

- Avoid repeated serialization of flat parsed containers when a conservative size bound fits. Real MTGJSON serialization improved from 87.93 to 78.90 µs/card, with matching output.

## 2026-12-15 — Relevance search page loading

- Sort matching row IDs before loading full rows for broad relevance searches. Keep small searches on the direct plan and use rowid to stabilize ties.
- Add ordered-page regression checks and a real-card benchmark. Flying page one improved from 9.35 to 7.09 ms on 30,000 cards.

## 2026-12-15 — Keyboard and clipboard usability

- Add keyboard navigation and selection state to card detail tabs, reduced-motion support, and clear copy feedback with a local clipboard fallback.
- Browser regressions cover tab navigation, copying and card switching. All 30 browser tests passed.
- The ten-minute mixed HTTP soak completed 72,876 requests with no errors and a clean SQLite quick_check. See bench/results.md for the workload and latency.

## 2026-12-15 — Cold Scryfall lookup

- Serve searches and card details from Scryfall while an empty database is building. Queue selected cards for local caching and return to local search after the bulk import.
- Bound concurrent requests and cache repeated searches. Existing databases continue to use local search.
- Serve explicitly partial raw dumps during bootstrap and reuse the card lookup for detail and dump requests.

## 2026-12-15 — Production row benchmark and image formats

- Confirmed all three source imports completed.
- Benchmarked 100,000 real card rows with and without concurrent writes. SQLite had lower p95 latency in both runs.
- Corrected PNG image downloads to use Scryfall’s PNG endpoint and cache extension.

## 2026-12-15 — Scryfall-first startup and storage comparison

- Prioritize initial Scryfall imports while peripheral downloads run in the background. Serve HTTP and image requests independently of full hydration.
- Rename backend to lib, preserve the existing routes, and ignore prompt_override.md while retaining the local file.
- Add an opt-in LMDB card-row read store with revision tracking and SQLite fallback. Search, imports and related records still use SQLite.
- Fix Scryfall image client headers and protect active archive downloads from cleanup. The full Node suite passed 366 tests, followed by a separate concurrent LMDB worker test.
- The warm synthetic card-row benchmark measured SQLite p50 0.0314 ms and LMDB p50 0.1228 ms. SQLite remains the default.
- During live ManaPool ingestion, eight concurrent clients received 200 responses for 120 searches, 120 card details and 80 cached images. Their p95 latencies were 77.3 ms, 302.3 ms and 48.2 ms respectively.

## 2026-12-15 — Integrity and startup diagnostics

- Check SQLite integrity in the repair worker before manual deep cleanup. Skip destructive repairs and record a critical audit error if quick_check fails.
- Serve the interface and in-memory diagnostics before storage initialization; return a retryable search response while the database is unavailable.
- Added corrupt SQLite, startup and browser regression coverage. The full suite passed 358 Node tests and 26 browser tests.
- The retained 6.42 GB snapshot failed quick_check with a freelist error; its original file was read only. A disposable copy was used for the check.

## 2026-12-15 — Supervised crash recovery

- Added an integration test that kills the service and a writer with an open SQLite transaction. The supervisor restarts the service, committed WAL data remains searchable, and the interrupted write is rolled back.
- The recovery test passed three consecutive runs; all 355 Node tests passed. The original and current public API route shapes were reviewed for compatibility.

## 2026-12-15 — Populated startup and sales rendering

- Added a production schema HTTP startup benchmark. With 100,000 cards and 5.6 million sales, three worker starts reached searchable HTTP readiness in 875–894 ms.
- Render sales history in batches of 50 and retain access to all returned rows. Added browser coverage for paging and escaped sale values.
- The earlier hour long HTTP soak completed 197,364 requests with zero errors and passed SQLite quick_check; see bench/results.md for workload and limitations.

## 2026-12-15 — Graceful shutdown on Windows

- Send shutdown over the supervisor IPC channel and force-kill only after the timeout or if IPC fails. The service also shuts down if its supervisor disconnects.
- Exercised a real child process and full source-build restart with graceful IPC shutdown. All 354 Node tests passed.

## 2026-12-15 — Shutdown recovery

- Cancel scheduled supervisor restarts when stopping, including failed forks. Forward shutdown signals even when the worker already announced shutdown.
- Stop accepting HTTP requests and bound stalled response draining. Continue closing resources after individual cleanup failures.
- Added lifecycle and real HTTP shutdown tests; all 352 Node tests passed.

## 2026-12-15 — Live log restart recovery

- Identify each log ring instance and reset the browser cursor after a server restart. Poll sequentially with timeouts, backoff and visibility handling.
- Read only new ring entries by cursor. A local benchmark measured 3.72 ms versus 59.01 ms for 10,000 full scans. All 345 Node and 24 browser tests passed.

## 2026-12-15 — Dump response backpressure

- Bound encoded dump buffers held by slow clients. Release the budget on finish or close, and allow a single oversized response to proceed alone.
- Added route and budget tests; all 343 Node tests passed.

## 2026-12-15 — Cancellable dump reads

- Check cancellation while iterating a card's sales so abandoned dumps release the worker promptly.
- Added iterator cleanup tests and a 100,000 sale benchmark. An abort returned in 6.33 ms in the measured run. All 341 Node tests passed.

## 2026-12-15 — Raw Dump retries

- Retry busy dump requests using the server delay, cancel retries when leaving the tab, and show a manual retry button for failed requests.
- All 22 browser tests passed, including retry, cancellation and manual recovery.

## 2026-12-15 — Importer repair integration

- Enable the dedicated repair pool in the importer worker, where manual and periodic audits actually run. Close the nested pool on shutdown.
- Extended the self-build HTTP test to trigger admin heal and verify a stale row is removed. All 338 Node tests passed.

## 2026-12-15 — Bounded image reconciliation

- Page image metadata and check files with at most 32 concurrent stat calls. Delete only matching rows and retain metadata when storage reports an error.
- On 20,000 image rows, the worker took 1.2 to 1.6 seconds versus 8.2 to 8.8 seconds for sequential checks. Added page, concurrency and replacement tests.

## 2026-12-15 — Deep repair worker

- Run orphan, malformed card and image cache repair on a dedicated SQLite worker. Reset it before database recovery and close it on shutdown.
- Added real SQLite repair and asynchronous audit tests. All 336 Node tests passed.
- On 100,000 cards and 20,000 image rows, direct repair delayed a timer by 8.8 to 9.2 seconds; the worker delayed it by less than 3 ms. See bench/results.md.

## 2026-12-15 — Audit writes and checkpoints

- Batch audit entries on the SQLite writer, bound the queue, and drain it on shutdown. Run audit retention and passive checkpoints on the writer.
- Added queue, recovery, failure and retention tests. All 334 Node tests passed.

## 2026-12-15 — Background stats snapshots

- Write periodic stats snapshots on the SQLite worker and coalesce in-flight writes. Flush the final counters on graceful shutdown.
- Added asynchronous failure and worker persistence tests. The HTTP lock regression now spans a stats interval and checks the snapshot eventually persists. All 331 Node tests passed.

## 2026-12-15 — Cached image HTTP contention

- Added an end-to-end regression serving cached images while a separate SQLite connection holds a write lock. Moved stale row eviction to the conditional image writer.
- Extended the HTTP soak to serve cached images and verify persisted hits. The 10 second smoke run passed with 16 persisted hits and no HTTP errors. All 330 Node tests passed.

## 2026-12-15 — Image writes under contention

- Batch image hits and run image metadata upserts and eviction deletes on a dedicated SQLite writer. Check eviction metadata before deleting and flush hits before budget scans.
- Added buffer, reset, worker and conditional delete coverage. A 250 ms synthetic write lock delayed the direct HTTP timer by 314.34 ms versus 0.80 ms with the worker. All 330 Node tests passed.

## 2026-12-15 — Shared rate limiter timer

- Queue starts behind one interval timer and select urgent work before background work when a slot opens. Promotions also apply while the timer is waiting.
- Added priority and timer failure tests. All 326 Node tests passed.

## 2026-12-15 — Streamed response timeouts

- Keep image and card-back timeouts active through file streaming, and Scryfall card timeouts through JSON decoding. Release failed response bodies and limiter slots.
- Validate image Content-Length only for identity encoding. Added stalled body and compressed response tests.

## 2026-12-15 — Image cache audit

- Move budget scans and candidate sorting to a read-only worker. Recheck candidates under the write lock, remove files asynchronously in batches, and preserve entries when file removal fails.
- Coordinate image file promotion with eviction. Added worker parity and real file eviction tests.
- On 100,000 synthetic rows, timer delay fell from 113.26 ms to 1.92 ms. The detail worker HTTP soak also passed 42,220 requests with zero errors. See bench/results.md.

## 2026-12-15 — Image download scheduling

- Share in-flight downloads for the same image, promote queued preloads when requested urgently, and limit speculative preloads to 16 cards.
- Recheck start intervals after concurrent timers wake. Added regression coverage for duplicate requests, promotion and timer spacing.

## 2026-12-15 — Card detail workers

- Read card details and encode JSON in a bounded read-only worker pool. Preserve enrichment, pending sales and response fields; close workers during recovery.
- Retry busy detail requests in the browser when Retry-After is present. Added worker parity, cancellation, HTTP burst and browser coverage.
- All 310 Node tests and 19 browser tests passed. A 32-request synthetic burst reduced timer delay from 47.45 ms to 0.57 ms; see bench/results.md.

## 2026-12-15 — HTTP soak and dump queue

- Added a disposable HTTP soak with concurrent SQLite writes, latency and RSS reporting, and final database integrity checks. Added a loopback bind option for safe local runs.
- Raised the bounded raw dump queue from 2 to 16 after sustained load exposed 503 responses. Added a concurrent HTTP regression check.

## 2026-12-15 — Separate database path

- Added MTG_DB_PATH for a local SQLite file while keeping archives and images under MTG_STORAGE_DIR. The default path remains unchanged.
- Updated the complete build/restart integration test to exercise a separate database path and documented the Windows setup.

## 2026-12-15 — Linux benchmark comparison

- Read the successful GitHub Actions run 49431713275 and compared its pooled search measurements with the recorded Windows matrix. Both platforms benefited from four workers in the eight-search burst on Node 22 and 24.
- Added the card dump and ManaPool restart benchmarks to the Node 26 CI performance step. These new CI measurements await a push.

## 2026-12-15 — Pending sales refresh

- Refresh selected card details when sales become available, with backoff and cancellation on selection changes or hidden tabs.
- All 18 Playwright tests passed, including automatic refresh and cancellation.

## 2026-12-15 — Search input limits

- Reject queries over 4,096 characters, 256 tokens or 32 nested groups and unsafe page offsets before compilation or worker dispatch.
- Added regression tests for rejected input and quoted parentheses.

## 2026-12-15 — Raw card dump worker

- Read and encode full card dumps on a dedicated worker with a bounded queue, cancellation, snapshot consistency, and index readiness checks. Reset the worker during database recovery.
- Added SQLite and HTTP coverage for dump fidelity, missing cards, pending indexes, busy responses, and disconnects.
- A 100,000-sale synthetic dump delayed a timer by 425 ms directly versus 0.78 ms with the worker; total response preparation rose from 425 to 508 ms.

## 2026-12-15 — Browser request lifecycle

- Pause health polling in hidden tabs, cancel active checks on hide, and back off after failures. Resume immediately when visible.
- Reuse selected card details and avoid duplicate history entries on retries. Stop deep-link pagination when selection changes.
- All 16 Playwright tests passed.

## 2026-12-15 — Verified ManaPool restart

- Reuse a completed same-day import when the archive signature and audit match; invalidate the signature before any replay or forced download. Archives changed during import cannot be marked reusable.
- Added restart, forced failure, missing audit and changed archive coverage, plus a disposable production-path benchmark. On 100,000 synthetic entries, cached sync took 2.29 ms versus 5,263.13 ms for replay.

## 2026-12-14 — Scryfall import benchmark and card-tag savepoint removal

- Added a disposable benchmark that runs all four retained Scryfall archives through the production parser, mapper, import jobs, card-tag writer, staging, schema indexes, and FTS triggers.
- Reused the existing card batch transaction for metadata tags; a tag write failure now rolls back that containing card batch, while standalone enrichment writes keep their own transaction.
- Full import time fell from 120.61 s to 118.57 s (1.7%) at the same 2,500-row batch size and exact row counts. Raising to 10,000 rows did not improve total time, so the production batch size stayed at 2,500.
- Network download remains outside the benchmark; raw MTGJSON and ManaPool catalogs are not present in the retained backups.
- Focused card-tag and Scryfall importer tests passed 9/9; the full Node suite passed 253/253.

## 2026-12-14 — ManaPool replay batch-size tuning

- Raised the default ManaPool import/replay batch from 5,000 to 25,000 rows after a one-million-row prefix of the retained ledger restored in 49.14 s versus 72.56 s (1.48x throughput).
- Both SQLite runs restored exactly one million rows with zero malformed lines. The source ledger was unchanged and temporary databases were removed.
- Added a regression test for the default 25,000-row transaction size and recorded the method and limitations in bench/results.md.
- Full replay on 2026-12-14: the same 5,588,032-row ledger completed in 638.96 s at 25,000 rows per transaction (8,746 rows/s), versus 863.45 s at 5,000 (6,472 rows/s). The new run wrote 224 batches, compared with about 1,118; exact database count matched and no malformed lines were found. Both databases were temporary and removed. The comparison is one sequential run per batch size on Windows, with the source on the mapped share and database on local C:, so storage and OS cache can change the absolute times.

## 2026-12-14 — cached card-tag writes

- Card-tag insert statements and per-card transaction wrappers are now created once per database handle and reused; database recovery naturally receives a new cache entry.
- Preserved the existing per-card transaction boundary and logged-error behavior. Tests verify one prepare/transaction wrapper per handle and refresh after handle replacement.
- Full SQL write timing remains open because the local better-sqlite3 addon is built for Linux; see TODO.md.

## 2026-12-14 — bounded Scryfall source-line reuse

- The JSONL reader now passes through each parsed source line. Scryfall bulk import and archive recovery store that already-validated line directly when it is at most 48 KiB; oversized lines retain the bounded safe serializer.
- On the retained 81.4 MB archive (120,287 cards), parse-plus-map/tag time fell from 41.32 s to 25.84 s (1.60x throughput). Parse-only was 14.92 s before and 14.82 s after.
- Both runs were sequential on the same Windows host with the same mapped-share archive; this benchmark excludes database writes and is one before/after pair. Focused parser, mapping, import, and recovery tests passed 24/24.

## 2026-12-14 — single-pass ManaPool daily sync

- Daily sync now records catalog entry counts and parser completion from the ingestion stream, removing its separate full-file count-and-parse pass.
- The independent completeness audit still recounts the archived catalog when it runs.
- Focused ManaPool tests passed 13/13. No raw singles.json archive is retained locally, so this pass-count reduction has no wall-time comparison yet.

## 2026-12-14 — full ManaPool ledger replay optimization

- Added a disposable replay benchmark that uses the production JSONL reader and batch writer on the retained 4.62 GB ledger; it verifies the database row count and removes only its temporary database.
- Deferred SQLite auto-checkpoints on the restore connection, restored the previous 1,000-page policy afterward, and checkpointed/truncated the WAL when no active reader held frames.
- The 5,588,032-row replay fell from 1,392.72 s to 863.45 s at the same 5,000-row batch size (1.61x throughput). Transaction time fell from 1,190.63 s to 681.54 s; index-build time stayed near 70 s.
- Full Node regression suite passed 247/247; focused ManaPool importer suite passed 7/7. Source ledger size was unchanged and the benchmark database was removed.
- These are single sequential before/after runs on Windows with a mapped-share input and local temp database. Raw source parsing/mapping and a target-storage rerun remain open in TODO.md.

## 2026-12-14 — Linux startup, search, and replay benchmarks

- Reviewed the successful main GitHub Actions run for fee9673: all tests and SQLite/HTTP smokes passed on Node 22, 24, and 26.
- Recorded Node 26 Linux HTTP readiness at 183.21 ms, synthetic row-mapping throughput, pooled search and timer-lag measurements, worker FTS backfill, and the 150,000-row ManaPool index replay comparison in bench/results.md.
- Production archive parsing/full-ledger throughput and the Node 22/24/26 pooled-search comparison remain open in TODO.md.

## 2026-12-14 — frontend usability and project guide

- Kept the existing dark card-browser design and added a stacked narrow-screen layout for results and card details.
- Connected the health indicator to /api/health; canceled obsolete search and card-detail requests, surfaced partial-query warnings, and restored query/card state on browser back and forward.
- Rewrote README.md with setup, configuration, storage, API routes, benchmark guidance, dashboard shortcuts, and the current network-exposure limitation.
- Inline frontend JavaScript syntax, the full 245-test Node suite, and `git diff --check` passed. Browser-level interaction coverage remains open in TODO.md.

## 2026-12-14 — non-blocking image fallback

- Changed generic card-back SVG checks and creation to asynchronous filesystem operations, with one shared in-flight write for concurrent image requests.
- Added regression coverage that forbids synchronous filesystem calls on the fallback path.
- Verified all 245 unit tests plus the SQLite and HTTP startup smoke checks.
- Rechecked empty-database HTTP startup and recorded local search and ingestion microbenchmarks; target-runtime throughput measurements remain open in `TODO.md`.
- Confirmed the merged `main` GitHub Actions runs passed for the Node 22, 24, and 26 matrix.

## 2026-12-13 — baseline and first performance pass

- Confirmed the local repo and GitHub remote; created the codex/mtgdb-fast-backend work branch.
- Read the project prompt and recorded the user's override to preserve the current frontend.
- Measured the existing 6.4 GB SQLite database: 500 indexed card lookups had 0.094 ms p50 / 0.118 ms p95; counting 5.58 million sales took 12.1 seconds.
- Kept SQLite because indexed point reads remain 1.4 ms p50 over the mapped share; the 11.8-second sales count and full-file copies are the measured bottlenecks.
- Added a read-only benchmark script and a Node built-in test suite for the stats worker scheduler.
- Removed startup and initial-audit full-file integrity scans.
- Moved exact dashboard counts to a throttled read-only worker thread.
- Removed full database snapshots from every guarded bulk mutation; imports keep committed batch transactions and can replay archived source data after failure.
- Deferred the initial self-audit so it cannot delay the HTTP service.

## Verified

- Node syntax check passes.
- All four counts-client regression tests pass.
- Git diff whitespace check passes.
- The frontend file has not been changed.


## 2026-12-13 — importer isolation

- Moved rehydration, audit, MTGJSON, ManaPool, Scryfall, enrichment, disk audit, and card-back bootstrap into a dedicated worker thread. HTTP routes keep serving while imports parse and write.
- The importer opens the schema initialized by the HTTP process, so only one connection performs schema migrations.
- Admin resync actions queue while first-run rehydration is running, then dispatch when the worker reports ready.
- Manual restore and shutdown stop the importer before replacing or checkpointing the database.
- Added three action-queue tests; the complete suite now has seven passing tests.

## Not yet verified

- The local `better-sqlite3` native addon targets Linux, while this workspace runs Windows Node. Runtime boot and HTTP smoke tests still need the target Linux runtime.


## 2026-12-13 — search parser and query benchmarks

- Moved the Scryfall query compiler into `lib/search-query.js`; shared color bits now live in `lib/color-bits.js`.
- Added six tests for free text, exact names, field filters, mana matching, format JSON lookup, unique printing selection, and sort modifiers.
- Expanded the read-only benchmark to cover FTS counts/pages, exact and substring name filters, card sales detail, indexed card lookup, and exact table counts.
- On the mapped 6.4 GB database, the seven-sample medians were 16.91 ms for a 175-row FTS page, 26.82 ms for a substring-name count, 0.30 ms for sales detail, and 0.04 ms for exact-name count. The substring query scans the covering name index; FTS and sales use their indexes.
- The latest run saw 5,587,881 sales rows; the earlier baseline recorded 5,576,380. Counts can change as the local database is updated.


## 2026-12-13 — smaller import core

- Moved `BatchWriter` and its stream pause/resume helper to `lib/batch-writer.js`; importer call sites keep the same transaction and replay behavior.
- Added tests for batch thresholds, conflict skips, filtered rows, salvage of malformed archive rows, and stream resumption after a failed write.
- Removed unused `axios`, `chalk`, `stream-chain`, and `stream-json` dependencies from the package manifest and lockfile. Runtime still uses native fetch/streams plus `JSONStream`.
- The suite now has 16 passing tests across worker scheduling, action dispatch, search compilation, and batch writes.


## 2026-12-13 — shared DB primitives

- Moved `ManaCost` into `lib/mana-cost.js` and added parser/multiset/exact-match tests.
- Moved the FIFO `AsyncMutex` into `lib/async-mutex.js` and tested ordering, queue depth, observer failure, and idempotent release.
- Checked sales indexes with SQLite query plans. Kept the one-column `idx_sales_scryfall`: it speeds the covering orphan audit; card details already use `idx_sales_lookup`.
- The suite now has 21 passing tests.


## 2026-12-13 — worker state merge

- Kept HTTP and importer lock status in separate fields so one thread cannot overwrite the other's queue depth.
- Merged worker history events into the HTTP history ring instead of replacing it every second.
- Added two regression tests for lock-state isolation and shared history ordering. The suite now has 23 tests.


## 2026-12-13 — importer lifecycle tests

- Extracted importer restart/backoff, message forwarding, and bounded shutdown into `lib/restarting-worker.js`.
- Added deterministic tests for worker crashes, exponential retry, readiness backoff reset, spawn failures, action messages, graceful stop, and retry cancellation.
- Wired the HTTP daemon to the tested host; importer restart state is no longer spread across the server entry point.
- The suite now has 26 passing tests.


## 2026-12-13 — search HTTP boundary

- Moved `/api/search` registration and its page projection into `lib/routes/search.js`; the existing error envelope, filters, relevance order, and 175-row pagination remain intact.
- Added route-level tests for missing queries, pagination links, SQL parameter ordering, and DB errors.
- The suite now has 29 passing tests.


## 2026-12-13 — card detail routes

- Moved `/api/cards/:scryfallId` and `/api/cards/:scryfallId/dump` into `lib/routes/cards.js`.
- Moved UUID validation and tolerant JSON-column parsing into `lib/card-utils.js`; import validators share the same UUID expression.
- Added coverage for validation, related sales/tags/rulings/images, malformed JSON, enrichment nudges, and dump response shape.
- The suite now has 35 passing tests.


## 2026-12-13 — admin route boundary

- Moved restore and resync route registration into `lib/routes/admin.js`.
- Tests cover the resync allowlist, case normalization, unavailable-worker 503, and restore success/not-found responses.
- The suite now has 38 passing tests.

## 2026-12-13 — health and stats route boundary

- Moved `/api/health` and `/api/stats` into `lib/routes/status.js`.
- Added tests for live health metadata, preserving the stats object, and returning only the last 50 requests.
- The full suite now has 41 tests.

## 2026-12-13 — image cache route boundary

- Moved `/cache/:scryfallId/:type.jpg` into `lib/routes/images.js` and moved image type/layout rules with it.
- Added six route tests for validation, cached assets, stale-file eviction, urgent misses, generic back-face fallback, and errors.
- The full suite now has 47 tests.

## 2026-12-13 — live log routes

- Moved `/api/log` and `/log` plus the embedded monitor HTML into `lib/routes/log.js`.
- Confirmed the embedded page matches the committed server version exactly.
- Added tests for initial and incremental log polling and the HTML response.
- The full suite now has 50 tests.

## 2026-12-13 — ManaPool row normalization

- Moved recent-sale and price-snapshot expansion into `lib/manapool-rows.js`; moved bounded serialization into `lib/safe-json.js`.
- Added five tests for sale normalization, duplicate transaction stability, malformed entries, snapshot fallback, and serializer bounds.
- Added `npm run bench:rows`; the synthetic baseline is 72,144 rows/second median on Node v22.14.0 Windows x64.
- The full suite now has 55 tests.

## 2026-12-13 — archive stream readers

- Moved the shared JSONPath and gzipped JSONL readers into `lib/json-streams.js`.
- Error-report callbacks are now guarded so a faulty logger cannot escape a stream event handler.
- Added four tests for plain/gzipped input, per-record failures, malformed JSONL, and tolerant truncated archives.
- The full suite now has 59 tests.

## 2026-12-13 — card import mapping

- Moved MTGJSON/Scryfall mappers, their UPSERT SQL contracts, and metadata-tag derivation into `lib/card-mapping.js`.
- Removed an unused `firstValue` helper and stale timeout documentation while extracting the mapping code.
- Added five mapping/SQL/tag tests and `npm run bench:mapping`; baseline median is 54,623 cards/second on Node v22.14.0 Windows x64.
- The full suite now has 64 tests.

## 2026-12-13 — ManaPool import service

- Moved ManaPool archive counting, idempotent sales ingestion, ledger recovery, and completeness audit writes into `lib/manapool-import.js`.
- Added four tests for duplicate sale replay, accepted-row ledger writes, missing/present ledger recovery, complete/partial audit status, and entry counting.
- The full suite now has 68 tests.

## 2026-12-14 — Scryfall bulk import boundary

- Moved default-card, rulings, oracle-tag, and art-tag bulk jobs into `lib/scryfall-imports.js`.
- Truncated gzip streams and row-write callback failures now fail the sync so its upstream timestamp is not advanced.
- Tag snapshots load into temporary tables and replace the active snapshot in one transaction only after stream validation.
- Added five tests for card mapping/tags, ruling ID replay, staged tag replacement, truncation recovery, and callback failure handling.
- The full suite now has 73 tests.

## 2026-12-14 — MTGJSON importer

- Moved the streamed MTGJSON card write path into `lib/mtgjson-import.js`.
- Processing/write errors now fail the sync instead of advancing the source hash; archive UPSERT replay fills partial batches on retry.
- Failed syncs now remove their temporary downloaded payload.
- Added four tests for UUID filtering, mapping, repeated archive replay, read failures, and a failed-write recovery replay.
- The full suite now has 77 tests.

## 2026-12-14 — card enrichment service

- Moved Scryfall card upsert, metadata tags, checked-absent sentinel, and enrichment counters into `lib/card-enrichment.js`.
- Added four tests for repeated card replay, tag writes, 404 sentinel behavior, and retryable fetch/database failures.
- The full suite now has 81 tests.

## 2026-12-14 — Scryfall card API client

- Moved single-card request timeout, response handling, 429 backoff, and limiter release into `lib/scryfall-card-client.js`.
- Added five direct client tests for success, 404, 429, HTTP errors, and timeout cleanup.
- The full suite now has 86 tests.

## 2026-12-14 — durable JSONL ledger

- Moved the serialized append and tolerant replay class into `lib/jsonl-ledger.js`.
- Replay now resolves partial progress on stream-open/read errors; reporter callbacks cannot poison the append chain.
- Added four filesystem tests for concurrent appends, malformed replay, missing ledgers, and append failure recovery.
- The full suite now has 90 tests.

## 2026-12-14 — backend configuration

- Moved environment-derived paths, API endpoints, batch sizes, worker intervals, and disk-budget values into `lib/config.js`.
- Preserved existing defaults and override behavior; added four tests for paths, environment overrides, budget bounds, and server export coverage.
- The full suite now has 94 tests.

## 2026-12-14 — SQLite schema module

- Moved card columns, migration metadata, table/index SQL, FTS triggers, and connection pragmas into `lib/schema.js`.
- Added four contract tests tying card creation to migration columns and covering tables, indexes, FTS updates, and WAL/cache settings.
- The full suite now has 98 tests.

## 2026-12-14 — database migration service

- Moved column additions, structural table/index repairs, and FTS creation/backfill into `lib/migrations.js` with injected database and logging dependencies.
- Added four fake-database tests for idempotent column migration, audit counts, legacy image/sales migration, and FTS backfill.
- The full suite now has 102 tests.

## 2026-12-14 — rate limiter service

- Moved the lane-aware concurrency scheduler into `lib/rate-limiter.js` with injectable clock and delay functions for deterministic verification.
- Made release idempotent and covered concurrency, minimum spacing, urgent lane priority, unknown-lane fallback, and duplicate release.
- The full suite now has 106 tests.

## 2026-12-14 — log buffering and transfer monitoring

- Replaced the full-buffer array splice with an O(1) circular log buffer while preserving monotonically increasing IDs, timestamps, and cursor semantics.
- Extracted transfer progress tracking into an injected service and retained separate live redraw behavior for image transfers.
- Added eight tests for wraparound, cursors, progress rendering, cleanup on failure, and observer isolation.
- Full suite: 114 tests. Synthetic Node 22.14 benchmark (50,000 writes, five runs, capacity 2,000) measured median throughput of 82,122 writes/s for the prior array strategy and 2,649,652 writes/s for the circular buffer, about 32× faster.

## 2026-12-14 — card detail statement reuse

- Added a per-database prepared statement cache for the fixed card detail and dump queries. WeakMap ownership ensures a restored database connection gets fresh statements.
- Endpoint tests verify the response fields, seven statement preparations across repeated detail requests, and new preparations after connection replacement.
- Full suite: 119 tests. Live database latency could not be measured here: `better-sqlite3` is present, but its Linux native addon fails to load under Windows Node (`not a valid Win32 application`). Target-runtime startup/search/ingest benchmarks remain pending.

## 2026-12-14 — process supervisor

- Moved the child-process restart supervisor out of `server.js` into `lib/supervisor.js`, with injected clock, timers, fork, logging, and exit dependencies.
- Added four deterministic tests covering environment propagation, bounded restart backoff and ready reset, heartbeat watchdog kills, intentional shutdown, and synchronous fork recovery.
- Full suite: 123 tests. Server and supervisor syntax checks pass; frontend remains unchanged.

## 2026-12-14 — headless server startup

- Blessed is now loaded only for an interactive main process; headless and worker processes skip TUI screens, widgets, per-request terminal logs, and redraws.
- Console logging and the web log ring remain active in headless mode, and interactive terminal behavior stays enabled.
- Added four mode-selection tests. Full suite: 127 tests; server syntax and frontend-preservation checks pass.

## 2026-12-14 — streamed card repair sweeps

- Moved orphan, malformed-card, and image-cache cleanup routines into `lib/card-repair.js` with injected database, filesystem, path, UUID, and log dependencies.
- Full-table checks now iterate rows without materializing entire tables; image rows are buffered only when stale, and healthy caches skip write transactions.
- Added four repair tests. Full suite: 131 tests; server syntax passes.

## 2026-12-14 — snapshot recovery and sidecar cleanup

- Moved legacy snapshot listing, retention, integrity validation, and newest-to-oldest restore fallback into `lib/snapshot-recovery.js`.
- Fixed both recovery paths that called an undefined `removeDbSidecars()`. The shared helper removes the SQLite WAL and SHM sidecars and reports real filesystem errors.
- Added seven tests covering sidecar cleanup, snapshot ordering/retention, corrupt-candidate fallback, and lock release.
- Full suite: 138 tests. Existing snapshot restore behavior remains available; bulk imports still avoid full-database snapshots.

## 2026-12-14 — disk budget auditor

- Moved image-cache and archive-budget accounting, culling, and audit overlap state into `lib/disk-audit.js`.
- Retained usage-ranked image eviction, the 92% hysteresis target, oldest-first mixed archive culling, and the newest snapshot/date folder protection.
- Added five tests for byte thresholds, deletion order, recovery-source protection, metrics, and overlap.
- Full suite: 143 tests; the frontend remains unchanged.

## 2026-12-14 — MTGJSON sync coordinator

- Moved checksum lookup, conditional download, archive creation, import locking, sync metadata, and failure cleanup into lib/mtgjson-sync.js.
- Preserved archive failure as a logged warning that does not block ingestion; checksum and import failures remain retryable.
- Added six tests for unchanged data, checksum mismatch, successful ingest, archive failure, import failure, and network failure.
- Full suite: 149 tests; server and module syntax checks pass, and the frontend remains unchanged.

## 2026-12-14 — ManaPool sync coordinator

- Moved atomic gzip extraction, archive reuse/refresh decisions, sales ingestion, import audit, sync metadata, and retry reporting into lib/manapool-sync.js.
- Added six tests for decompression cleanup, fresh sync, archive reuse, forced refresh, small-file replacement, and failure propagation.
- Full suite: 155 tests; the frontend remains unchanged.

## 2026-12-14 — ManaPool completeness auditor

- Moved archive integrity checks, stale count-snapshot protection, high-water tracking, and conditional archive replay into lib/manapool-audit.js.
- Added eight tests for missing/corrupt archives, count drift, stale snapshots, high-water recovery, absent audit records, and failed replay.
- Full suite: 163 tests; the frontend remains unchanged.

## 2026-12-14 — Scryfall bulk sync coordinator

- Moved remote bulk-listing validation, per-file freshness checks, retrying downloads, hash sidecars, import locking, metadata, and error containment into lib/scryfall-sync.js.
- Preserved independent update schedules and sequential continuation when one bulk source fails.
- Added five tests for freshness skips, forced sync, successful import, malformed listings, and per-source failure handling.
- Full suite: 168 tests; the frontend remains unchanged.

## 2026-12-14 — Interruptible enrichment worker

- Extracted the Scryfall enrichment trickle loop into lib/enrichment-worker.js with injected database, timers, stop state, and enrichment behavior.
- Admin actions and image-cache misses now wake the worker during both its normal interval and idle backoff.
- Added five tests for candidate enrichment, direct requests, idle wake-up, cache-miss wake-up, and query-error recovery.
- Full suite: 173 tests; the frontend remains unchanged.

## 2026-12-14 — Image-cache service

- Moved image CDN fetches, limiter handling, atomic writes, SHA-256 metadata, hit tracking, preload scheduling, and generic card-back assets into lib/image-cache.js.
- Preserved the configured image CDN base, content-length validation, 404 behavior, and quiet background misses.
- Added six tests for fallback assets, successful cache writes, 404, partial-file cleanup, photo fallback, and preload deduplication.
- Full suite: 179 tests; the frontend remains unchanged.

## 2026-12-14 — Database lifecycle and startup repair

- Extracted SQLite open, migration, recovery retry, corrupt-file preservation, and live/WAL/SHM size accounting into lib/database-manager.js.
- Fixed a confirmed boot blocker: server initialization called an undefined registerManaMatchFunction. The working matcher is now exported from lib/schema.js and passed to the manager; removed the obsolete helper that also referenced undefined globals.
- Added seven lifecycle tests and two matcher registration tests.
- Full suite: 188 tests. Target Linux startup remains pending because this host cannot load the Linux-only better-sqlite3 native addon.

## 2026-12-14 — Portable performance benchmark pass

- Node 22.14.0 synthetic throughput medians: ManaPool normalization 72,804 rows/s; Scryfall row mapping 61,266 cards/s.
- Bounded log writes measured 2,954,646/s with the circular buffer versus 83,536/s with push/splice at a 2,000-entry cap, about 35.4x faster.
- Read-only Python 3.11.9 / SQLite 3.45.1 baseline against the retained 6.42 GB database snapshot: point reads 1.328 ms p50 / 2.009 ms p95, FTS page 15.819 ms p50, sales detail 0.647 ms p50, exact sales count 11.387 seconds.
- The live database file is absent and Node cannot load the Linux-only better-sqlite3 addon on this Windows host, so fresh startup and post-change target-runtime benchmarks remain pending.

## 2026-12-14 — Bounded search statement reuse

- Search count and result SQL now reuse prepared statements per database connection; the least-recently used SQL shapes are evicted at a 128-entry limit.
- Added tests for search parameter rebinding, prepare reuse, and LRU eviction. The full suite passes 195 tests.
- The frontend remains unchanged; target-runtime SQLite timing remains pending.

## 2026-12-14 — backup rehydration service

- Extracted newest-archive selection, tolerant streamed card patching, per-source timeouts, and ManaPool ledger fallback into `lib/backup-rehydration.js`.
- Archive discovery now uses directory entries instead of issuing one `stat` call per candidate folder; card restoration remains additive and skips known IDs.
- Added five focused tests for archive selection, missing-card patching, source order, ledger restore guards, and timeout containment. Full suite: 195 tests.
- Target-runtime startup and ingest timing remain pending because this Windows host cannot load the repository's Linux-only native SQLite addon.
## 2026-12-14 — current synthetic benchmark rerun

- Node 22.14.0 medians: ManaPool normalization 67,049 rows/s; Scryfall mapping 56,792 cards/s.
- At 2,000 log entries, the circular buffer handled 3,176,842 writes/s versus 79,876 writes/s for push/splice, about 39.8× faster.
- Results vary by host load; these synthetic CPU tests do not replace the still-pending target Linux startup and database-backed timing run.
## 2026-12-14 — atomic download service

- Moved shared HTTP downloads and streaming SHA256 calculation into `lib/atomic-download.js`, used by MTGJSON, ManaPool, and Scryfall sync.
- Downloads still verify Content-Length and optional expected hashes before atomic rename; progress observer failures remain isolated.
- Timeouts now abort both fetch and the stream pipeline, and cleanup waits for the pipeline to settle before removing `.part` files.
- Added five tests for successful writes, size/hash mismatch, HTTP errors, progress callback isolation, and stalled partial downloads. Full suite: 200 tests.
## 2026-12-14 — periodic worker scheduler

- Moved the shared leading/non-leading background loop into `lib/periodic-worker.js`; MTGJSON, Scryfall, ManaPool, and disk audit keep their existing cadence and retry settings.
- Added four deterministic tests for first-run order, interval timing, retry delay and error logging, and no overlapping task runs.
- Full suite: 204 tests. The frontend remains unchanged.
## 2026-12-14 — self-audit service

- Moved schema checks, deep orphan/card/image repair, ManaPool completeness coordination, audit status, and overlap protection into `lib/self-audit.js`.
- Schema reinitialization is now awaited, keeping the audit guard active until the asynchronous repair completes.
- Added six tests for absent DB, healthy schema, awaited repair, deep repair counts, failure recording, and overlapping-run suppression. Full suite: 210 tests.
## 2026-12-14 — stats persistence service

- Moved the allowlisted stats snapshot and three sync timestamp restorations into `lib/stats-persistence.js`.
- Preserved the database-unavailable no-op, kept live request-rate metrics out of persisted state, and contained malformed snapshots and serialization errors.
- Added six tests for allowlisting, timestamp hydration, absent/malformed data, serialization failure, and DB readiness.
## 2026-12-14 — Scryfall archive hash reuse

- Scryfall now writes its `.sha256` sidecar from the hash already computed by the streaming downloader, removing one full read of each applicable compressed archive.
- Sync rejects a missing streamed hash before ingest or advancing the upstream timestamp.
- Added a 32 MiB local-file benchmark: median single pass 185 ms versus 479 ms for write plus reread; the avoided second read alone measured 293 ms on this host. This is a synthetic Windows-host result, not target-Linux timing.
- Added a missing-hash sync regression test. Full suite: 217 tests.
## 2026-12-14 — single-pass gzip archive hashing

- MTGJSON gzip archives now feed compressed chunks through a SHA256 transform before disk, so writing the archive and its checksum sidecar takes one pass over the compressed output.
- Preserved atomic `.part` rename, compression level, sidecar format, and returned byte count.
- Added three tests for gzip content/hash agreement and cleanup/preservation after input or pipeline failures. Full suite: 220 tests.
## 2026-12-14 — batched archive rehydration membership

- Replaced the per-card `SELECT 1` in archive recovery with one sequential ID scan and an in-memory set shared across sources.
- IDs enter the set only after a successful row write, preserving fallback to another archive when a prior row is malformed or fails. A second source also cannot overwrite a card already restored from the first.
- The production recovery path starts only when `cards` is empty; this removes up to one synchronous SQL lookup per archive record. Tests verify zero per-card existence queries and one ID scan across sources.
- Full suite remains at 220 tests; target SQLite timing is still pending on the Linux runtime.
## 2026-12-14 — asynchronous image-cache validation

- Replaced `existsSync()` plus `statSync()` on every cached image request with one asynchronous `fs.stat()` call, avoiding synchronous filesystem stalls on the HTTP event loop.
- Kept nonempty regular-file validation, stale-row eviction, refetch behavior, and hit accounting.
- Added coverage for one stat per cache hit and empty-file eviction. Full suite: 221 tests; frontend remains unchanged.
## 2026-12-14 — image-route statement reuse

- Cached the fixed card-layout, image-cache, and stale-row delete statements per database connection, avoiding repeated prepares on image-heavy pages.
- The shared WeakMap cache naturally prepares fresh statements after database recovery replaces the connection.
- Route tests verify one prepare across repeated hits and one fresh prepare for a replacement connection. Full suite remains at 221 tests.

## 2026-12-14 — Linux SQLite startup CI

- Added an isolated smoke command that creates a temporary SQLite database through the production database manager, migrations, WAL setup, FTS triggers, and `MANA_MATCH` registration; it verifies fresh and repeat startup, then removes only its temporary directory.
- Added GitHub Actions coverage on Ubuntu for Node 22, 24, and 26, with the full unit suite and SQLite smoke on all versions; synthetic row, mapping, log-ring, and archive-hash benchmarks run on Node 26.
- The first CI run exposed that better-sqlite3 9.6.0 could not build against Node 24 or 26. Upgraded to 13.2.0, which uses N-API; the replacement passed install, tests, audit, and the startup smoke on Node 22, 24, and 26.
- The Ubuntu Node 26 smoke reported SQLite 3.54.1. CI passed all 221 tests and the smoke checks for fresh open, WAL, migrations, FTS triggers, `MANA_MATCH`, and repeat open.
- Fresh schema initialization on the Ubuntu Node 26 runner took 50.86 ms; repeat connection open took 1.13 ms; corrupt-file fallback plus fresh schema took 3.88 ms. These timings cover the database manager, not the entire HTTP process.
- Synthetic Ubuntu Node 26 medians: 529,082 ManaPool rows/s; 392,941 card mappings/s; 11,991,981 circular log writes/s versus 333,253 array writes/s; archive hashing took 112 ms in one pass versus 142 ms for write plus reread.
- `npm audit --omit=dev` found three fixable production advisories in transitive Express dependencies. Refreshed only compatible lockfile versions; the audit now reports zero production vulnerabilities, and CI checks this on every run.
- The smoke check uses its own temporary database, and the existing database and frontend are untouched.

## 2026-12-14 — local Scryfall JSONL recovery

- Fixed backup discovery to select `default-cards.jsonl.gz` by exact filename and parse it with the existing gzip JSONL reader. Recovery had been looking for `.json.gz` and using a regular JSON parser, so it skipped the retained Scryfall cards archive (and could select `art-tags` if it matched by suffix).
- Added a compressed JSONL regression that places `art-tags.jsonl.gz` beside the cards file and verifies only card rows are restored. GitHub Actions passed all 222 tests on Node 22, 24, and 26; the production audit, isolated SQLite smoke, and Node 26 benchmarks also passed.
- Read-only parse of the retained 81,368,812-byte archive found 120,287 valid card records in 15.43 seconds on Node 22.14.0 over the mapped Windows share. This measures gzip/JSONL parsing only; SQLite insert time is not included.
- Source archives and the existing database were left untouched.

## 2026-12-14 — ManaPool ledger restore indexes

- Removed the unused date-only sales index and added a migration that drops it from existing databases. Kept idx_sales_scryfall for the covering orphan audit and idx_sales_lookup for card detail.
- Ledger recovery now drops both retained sales indexes during replay, rebuilds them in a finally block, and stores a pending/complete marker. If the importer is interrupted after partial batches, startup sees the pending marker and safely replays the permanent ledger idempotently.
- Added regression coverage for index restoration on success and failure, pending recovery on restart, and legacy date-index removal. The four focused suites passed 21 tests.
- Added a temporary-database benchmark covering both card-detail lookup and the orphan audit. On Python 3.12.16 / SQLite 3.53.1, two retained indexes built after replay took 2.490 s per 150,000 rows versus 4.918 s maintaining three indexes during replay; both query plans stayed indexed. Full CI and full-ledger replay remain pending.
- After separating the index SQL constants, the Windows SQLite 3.54.1 smoke passed fresh/repeat open, migrations, and ledger index recovery (51.78 ms / 8.08 ms / 39.46 ms). All 223 Node tests passed. Target Linux verification and full-ledger replay remain pending.

## 2026-12-14 — resumable archive and ledger startup recovery

- Card archive rehydration now persists a pending/complete marker. Startup retries the archive when the card table is empty or a previous restore stopped before completion.
- ManaPool ledger recovery now runs independently of card archive recovery, so an interrupted sales replay resumes even when card rows already exist.
- All 226 Node tests passed. The SQLite 3.54.1 smoke passed fresh/repeat open, migrations, corruption recovery, and the sales index migration/rebuild checks.

## 2026-12-14 — pooled SQLite search reads

- Added a four-thread, read-only SQLite pool for `/api/search`, including per-worker prepared-statement reuse and the `MANA_MATCH` search function. Point reads remain on the main connection.
- The pool warms after database initialization, does not delay HTTP startup, caps queued requests, and resets its connections when database recovery advances the connection generation.
- Added route and pool regression tests and extended the isolated SQLite smoke to exercise FTS and mana-cost search through real worker connections.
- Three Windows Node 22 / SQLite 3.54.1 synthetic runs over 30,000 cards measured a 14-query FTS burst at 46.37 ms median with four workers versus 119.90 ms in process; p95 completion fell from 112.72 ms to 46.06 ms. Sequential point-read p50 was 0.024 ms in process versus 0.142 ms through one worker, so card detail stays in process.
- All 232 Node tests passed locally, and the SQLite 3.54.1 smoke passed fresh/repeat/recovery plus worker FTS and mana search. GitHub CI across Node 22/24/26 remains pending.

## 2026-12-14 — off-thread FTS recovery

- Fixed empty-index detection to inspect FTS5's `cards_fts_docsize` table. A normal `SELECT` from this external-content virtual table can return card rows even when its search index is empty.
- Startup now creates the FTS table and triggers quickly, starts the HTTP listener, and rebuilds a missing index in a worker. Text searches receive a retryable 503 until the rebuild completes; other routes remain available.
- Stops the count, search, and FTS worker connections before replacing a database snapshot, so open readers cannot prevent recovery on Windows.
- The isolated SQLite smoke now removes and rebuilds an index through the worker and verifies FTS and mana search afterward. All 239 Node tests passed locally.
- Three synthetic 120,000-card runs measured similar FTS build time (976 ms synchronous, 989 ms worker) while maximum event-loop timer lag fell from 975 ms to 15 ms. CI validation remains pending.

## 2026-12-14 — search count query benchmark

- Compared the existing separate count/page queries with a one-query `COUNT(*) OVER()` alternative across three 30,000-card synthetic runs.
- The window-count query was 34% slower sequentially and 35% slower in an in-process concurrent burst; four-worker results were effectively tied. Kept the existing count and page statements.

## 2026-12-14 — off-thread snapshot recovery

- Moved snapshot file copy and SQLite integrity validation to a dedicated worker. Recovery waits for its result before accepting the candidate and still tries older snapshots after failed validation.
- Kept reader workers quiesced before replacement and added worker restore validation to the SQLite startup smoke.
- Added a repeatable synchronous-versus-worker benchmark for restore time and event-loop delay.
- Local smoke passed on Node 22.14.0 / SQLite 3.54.1: snapshot restore completed in 125.05 ms; corrupt-database fallback completed in 58.19 ms.
- Three 17.6 MB synthetic snapshot runs measured 77.73 ms synchronous restore with 77.88 ms median event-loop delay, versus 182.07 ms in a worker with 2.21 ms delay. Worker restoration takes longer overall on this small local file, but avoids blocking HTTP requests during copy and integrity validation.
- Added unit coverage for worker success, worker errors, missing validation results, and shutdown. Full suite: 245 passing tests. GitHub Actions and push remain pending because this checkout has no usable GitHub write credentials.

## 2026-12-14 — isolated HTTP startup check

- Added `MTG_STORAGE_DIR` so the database, image cache, and source archives can live on a separate mounted volume while frontend assets stay in the application directory.
- Added an HTTP smoke test that starts the real server with temporary storage, waits for `/api/health` to report `ONLINE (WAL)`, and requests the existing frontend. CI now runs it on Node 22, 24, and 26.
- Three local Node 22.14.0 Windows runs reached a healthy database and first HTTP response in 750–809 ms (median 764 ms) from application process start. These runs use a fresh empty database and do not include data aggregation.
- The latest SQLite startup/recovery smoke passed; fresh schema open was 56.73 ms, repeat open was 9.46 ms, worker snapshot restore was 130.20 ms, and corrupt-file fallback was 45.50 ms. A follow-up HTTP smoke reached readiness in 726.99 ms and served the frontend.
- Rechecked the retained database read-only on the mapped share: indexed card reads were 1.292 ms p50, FTS pages 22.086 ms p50, and exact sales count remained an 11.911-second off-thread operation.
- Reran temporary sales-index benchmarks on Python 3.11 / SQLite 3.45; the two retained indexes built after replay loaded 150,000 synthetic rows in 2.730 seconds (54,951 rows/s).

- Moved the frontend fallback file check out of the Express catch-all request handler; `node --check server.js` and all 6 focused image-cache tests passed.

## 2026-12-14: lighter card-detail API usage

- Card selection now loads the bounded `/api/cards/:id` response (up to 500 recent sales) for the normal overview. The full related-record dump is requested only when Raw Dump is opened, then cached for that selected card; changing cards aborts any stale dump request.
- Added `public/card-api.js` for same-origin search, card, dump, and health requests. Search and card requests retain their abort signals.
- Added four regressions for query encoding, card-ID encoding and abort forwarding, uncached health checks, inline-script syntax, and lazy dump endpoint use.
- Focused frontend API suite passes 4/4. Full browser interaction coverage for responsive layout, history, and stale requests remains in TODO.


## 2026-12-14: live Scryfall download and bulk-sync headers

- Fixed the Scryfall bulk listing request to send the shared project User-Agent and an application/json Accept header. The first live benchmark attempt had received Scryfall's explicit HTTP 400 rejection of Node's default User-Agent.
- Added an optional Scryfall network-to-import benchmark mode. It uses the production atomic downloader and importer, reports listing/download/import timings separately, and removes its temporary archive and database files.
- Live run: 106,943,532 downloaded bytes in 3.48 seconds; import completed in 124.98 seconds; 217,708 records read with zero malformed records, callback errors, or truncated archives. See bench/results.md.
- Full Node regression suite passed 261/261 using an isolated Windows-native SQLite addon; no project dependencies or user database were changed.


## 2026-12-14: local Node 22/24/26 benchmark matrix

- Ran the CI pooled-search and card-tag benchmark commands under isolated Node 22.23.5, 24.24.0, and 26.14.0 Windows x64 runtimes with SQLite 3.54.1.
- The four-worker search pool beat in-process completion by 32.5% to 56.6% in the sampled eight-search burst. Cached card-tag writes beat legacy setup by 2.9% to 11.8% across three-run medians.
- Full test suite passed 261/261 on each runtime. See bench/results.md for timings and caveats; Linux GitHub Actions comparison remains pending.

## 2026-12-14 — browser regression coverage

- Added an isolated Playwright harness for responsive layout, query/card history navigation, stale-search cancellation, and deferred full-dump fetching.
- Added a separate Chromium GitHub Actions job; the production server and runtime dependencies remain unchanged.
- Playwright Chromium browser suite passed 4/4 locally; the production dependencies and Node test path remain unchanged.


## 2026-12-15 — ManaPool ledger write completion

- ManaPool catalog ingestion now waits for the queued JSONL ledger append chain before reporting completion, and drains pending appends when catalog streaming fails.
- Added a regression test proving ingestion stays pending until the asynchronous ledger append resolves.
- The complete Node 22.23.5 suite passed 262/262 on Windows with SQLite 3.54.1 in an isolated validation copy.


## 2026-12-15 — full raw ManaPool catalog benchmark

- Added a disposable benchmark using the production raw catalog parser, mapper, SQLite schema/indexes, BatchWriter, and JSONL ledger. It validates the persisted ledger and database row counts and removes all temporary outputs.
- The retained 201,953,552-byte archive decompressed to 1,461,508,530 bytes and imported in 650.22 seconds on Node 22.23.5 / SQLite 3.54.1. It scanned 111,821 entries and wrote 3,332,452 matching database and ledger rows with zero malformed records or ledger errors. See bench/results.md.
- The source archive and existing database were unchanged.
- Constrained benchmark cleanup to verified temporary directories and known files, with nonrecursive removal. A one-row benchmark smoke and the focused ledger regression passed.

## 2026-12-15 — raw ManaPool batch comparison

- The 50,000-row run took 659.11 s for import and ledger versus 615.29 s at 25,000. Both produced 3,332,452 matching rows without errors; 50,000 peaked at 1,091,432,448 bytes RSS. Keep the 25,000-row default. See bench/results.md.

## 2026-12-15 — encoded HTTP download fix

- The configured MTGJSON endpoint returned `Content-Encoding: gzip` with a compressed Content-Length. Fetch exposes decoded bytes, so the downloader now skips that incompatible length comparison while retaining SHA256 validation and identity response length checks.
- A local HTTP gzip regression passed against the production downloader.

## 2026-12-15 — MTGJSON benchmark harness

- Added a disposable production-import benchmark with optional SHA256-verified download, FTS count validation, peak memory reporting, and constrained cleanup. A one-card fixture passed.

## 2026-12-15 — deferred raw ManaPool index comparison

- The deferred single-column index run preserved the composite card lookup plan and produced matching row counts. It took 653.98 s total versus 650.22 s with both indexes maintained; keep the current production strategy. See bench/results.md.

## 2026-12-15 — live MTGJSON import

- Downloaded and verified the published SHA256 for AllPrintings.json, then imported it into a disposable SQLite database with FTS triggers. The 116,147 records produced 113,688 cards and matching FTS rows with zero malformed records. Import took 101.37 s; total time was 112.40 s. See bench/results.md.
- The complete Node suite passed 263 tests after the HTTP encoding fix.

## 2026-12-15 — ManaPool ledger outbox

- Sales batches and their ledger payloads now commit in the same SQLite transaction. Successful appends remove their outbox entries; failed or interrupted appends remain available for startup and import retry. A crash after append can repeat lines, which ledger replay deduplicates by sale ID.
- Added real SQLite rollback/recovery coverage and an importer failure regression. All 265 Node tests passed in the isolated Windows-native validation copy. Full raw-import overhead is being measured.

## 2026-12-15 — browser search recovery

- The first search page retries temporary indexing and pool errors with a cancellable, bounded delay. A failed later page can be retried without skipping results.
- All 265 Node tests and seven Playwright browser tests passed in the isolated Windows validation checkout.

## 2026-12-15 — keyboard navigation and outbox measurement

- Search and sort controls have accessible names. Card results support keyboard focus, Enter, and Space.
- All 265 Node tests and eight browser tests passed. The full raw ManaPool import with the outbox produced matching database and ledger counts with no pending batches; timing is in bench/results.md.

## 2026-12-15 — local frontend styles

- Replaced the runtime Tailwind CDN script with a checked-in stylesheet, generated from the pinned build dependency. Browser tests now use the production styles; CI checks the generated file is current.

## 2026-12-15 — search cancellation

- Disconnected clients mark queued search work for skipping before SQLite starts it. Running queries can finish, but their results are discarded. Temporary search errors include Retry-After headers.
- Added route, pool, and real SQLite worker regression coverage.

## 2026-12-15 — deferred sales indexes

- The full disposable ManaPool import deferred both sales indexes, rebuilt them, and verified the final card lookup plan and matching ledger counts. See bench/results.md for timing and the availability tradeoff.

## 2026-12-15 — guarded initial sales indexes

- Initial imports defer sales indexes only when the sales table is empty. A durable marker guards sales reads, and startup or a later import rebuilds unfinished indexes. Card details report pending sales; raw dumps return a retryable 503.
- Added SQLite tests for cross-connection visibility, interrupted and failed builds, import failure recovery, and route behavior. The full Node suite, HTTP smoke, and ten browser tests passed. The production-path full archive benchmark is running.

## 2026-12-15 — production initial-index benchmark

- The production guarded deferral path completed the full raw archive in 610.33 s, including 23.35 s to build indexes. All 3,332,452 sales matched the ledger and no outbox rows remained. See bench/results.md.

## 2026-12-15 — search sharing and document stores

- Identical in-flight searches share one SQLite worker request. Each client can cancel independently; the worker is cancelled when the last client leaves.
- Added synthetic document store and duplicate search benchmarks. LMDB improved warm point reads, while SQLite columns won writes and prefix queries. See bench/results.md.

## 2026-12-15 — ledger restore recovery

- Ledger replay marks sales indexes pending atomically, rebuilds them on success, and leaves failed restores resumable. Bulk writes and restores share the import lock.
- Added real SQLite cross-connection and restart coverage. The full Node suite passed (280 tests).

## 2026-12-15 — self-build integration

- Added optional source mirror URLs and an HTTP fixture test that builds all sources from empty storage, checks search and card details, and verifies reuse and deduplication after restart.

## 2026-12-15 — search readiness

- Health now reports whether cards and the full-text index are ready, plus durable source sync markers and current source states. The browser shows the status and cancels stalled health polls.
- The full Node suite passed (284 tests), as did 12 browser tests.

## 2026-12-15 — search snapshots and counts

- Count and page reads now share a WAL snapshot. A bounded per-worker count cache invalidates on commits by other connections; cancellation after a count skips the page.
- Added concurrency, invalidation and eviction tests. All 287 Node tests passed. Warm synthetic searches improved in the recorded benchmark; see bench/results.md.

## 2026-12-15 — database recovery safety

- Startup only recovers automatically for SQLite corruption errors. Original database and sidecars are preserved before recovery; filesystem failures stop recovery without deleting the original.
- Snapshot restores validate a staged copy before swapping files and roll back the swap if promotion fails. Added real SQLite and failure-path tests.

## 2026-12-15 — startup retries

- The HTTP listener starts before database initialization. Failed initialization retries with bounded backoff; source workers start only after the database is ready.
- The self-build integration test now simulates a blocked database path and verifies recovery after it becomes available.

## 2026-12-15 — FTS recovery

- A durable marker survives partial FTS population and is cleared in the rebuild transaction. Failed rebuilds retry with backoff; source imports wait for the index.
- Added real SQLite tests for partial indexes, worker rebuild and failure markers.

## 2026-12-15 — administrative API access

- Administrative actions require loopback access by default, including a loopback Host and same-origin browser requests. A configured bearer token permits authenticated remote access.
- Added guard tests and HTTP integration coverage for rejected cross-origin requests.

## Live log gaps and dump bursts

The log feed now reports entries lost when its ring wraps, and the live view displays a warning. Unit and browser tests cover a wrapped buffer. A 32-client stress run exposed raw dump queue rejections, so the single dump worker now accepts up to 64 pending IDs instead of 16. The response byte budget and worker count remain bounded. A real worker test covers a 32-request burst.

## Detail worker progress watchdog

Added a progress watchdog to the card detail pool. A worker that fails to initialize or stops answering queued requests is replaced on demand; affected requests receive a retryable busy response. Tests cover stalled and uninitialized workers. The cause of the brief card timeouts observed in a one-hour soak remains unconfirmed.

## Supervised startup measurement

The HTTP startup benchmark now supports --supervised to include the normal supervisor process. The supervisor accepts a shutdown request over its parent IPC channel and waits for the service to exit. A disposable smoke run verified startup and clean shutdown.

## HTTP smoke isolation

The HTTP smoke now starts the normal supervisor, requests graceful shutdown over IPC, and overrides the database path and source URLs with disposable local values. A smoke run with an inherited sentinel database path confirmed that path was untouched.

## 2026-12-15 — FTS update efficiency

- Upgrade the legacy card update trigger atomically so changes to prices and other unindexed fields do not rewrite the FTS index.
- Cover existing-database migration, changed text, null values and rowid changes. A 50,000-card synthetic benchmark reduced median update time from 7,556 ms to 505 ms. See bench/results.md for limits and reproduction.

## 2026-12-15 — Lifecycle profiling and initial card indexes

- Add real-archive stage profilers for Scryfall cards and ManaPool sales, reporting per-item costs.
- Defer secondary card indexes and FTS only during an empty-table Scryfall import. Publish both atomically and recover interrupted builds through the FTS repair path.
- A 60,000-card benchmark reduced median write and index build time from 39.57 s to 33.54 s. Batch sorting was slower and was not adopted. See bench/results.md for measurements and limitations.

## 2026-12-15 — MTGJSON import throughput

- Stream MTGJSON one set at a time with bounded framing and native JSON parsing. Cover chunk boundaries, malformed input, gzip failures and callback errors.
- Skip unchanged indexed columns in guarded MTGJSON upserts, falling back to the full update when values differ. Verify row equality and FTS integrity.
- On the retained archive, parser median fell from 46.32 s to 26.17 s. Sampled writes fell from 446.02 to 422.42 µs per card. See bench/results.md for measurements and limitations.

## 2026-12-15 — Search count cache under background writes

- Track card predicate and tag changes transactionally. Image, sales, price-only and raw-data writes no longer evict cached search counts. Page rows remain current.
- Add cross-connection and rollback tests, plus read and write benchmarks. The warm SQL median fell from 35.683 ms to 0.917 ms with unrelated writes on 100,000 synthetic cards. Revision tracking added 3–5% to the measured write workload.

## 2026-12-15 — Adaptive FTS search plans

- Profile search compilation, counts, pages, encoding, detail reads, worker transfer and cached image HTTP stages.
- Count single positive FTS predicates directly in the FTS index. For broad ascending-name matches, scan the name index with stable rowid ties. Track catalog cardinality transactionally and fall back if the index is missing.
- On 300,000 synthetic cards at 20% selectivity, median count fell from 43.23 ms to 5.55 ms and first-page SQL from 54.54 ms to 21.10 ms. Rare searches retain the default plan.

## 2026-12-15 — Browser image freshness

- Cache real card images for one hour with ETag revalidation. Generic backs retain their existing cache behavior.
- Chromium repeat visits eliminated 32 conditional requests in the test. Advisory server hit counts no longer include browser-fresh repeats.

## 2026-12-15 — Paged card sales

- Load the first 50 sales with card details and fetch later pages on demand, retaining the unpaged API and retrying failed pages.
- Verified the worker, route, browser and compatibility paths. 392 Node tests passed, 2 skipped, 34 browser tests passed, and both startup smokes passed. See bench/results.md for measurements.

## 2026-12-15 — Native ManaPool streaming

- Reused native JSON member framing for ManaPool imports and entry audits, and shared the framing with MTGJSON.
- Added chunk-boundary, malformed-input, callback-error and gzip tests. The real 111,821-entry archive produced the same digest and parsed in 78.54 seconds versus 169.28 seconds with JSONStream. See bench/results.md.

## 2026-12-15 — Faster JSON framing

- Skip complete JSON strings during framing, with bounded chunk sizes and long-string regression coverage.
- The real ManaPool digest run improved from 78.54 to 58.54 seconds. See bench/results.md for scope and limitations.

## 2026-12-15 — Initial tag-index build

- Defer the card-tag lookup index with the other initial indexes and restore it during the atomic recovery-aware build.
- Real sampled writes improved from 346.48 to 322.04 µs/card including index construction. Added index publication and restart coverage.

## 2026-12-15 — Compact ManaPool parsing

- Validate compact catalog boundaries with native JSON parsing and fall back to general framing when necessary.
- The real archive parsed in 37.07 seconds with identical digest, down from 58.54 seconds. A tag-table layout experiment did not justify a migration. See bench/results.md.

## 2026-12-15 — Batched card tags

- Write metadata tags in bounded multi-row statements inside each Scryfall card batch. Preserve conflict handling and transaction rollback.
- Real-card benchmark improved from 350.97 to 320.51 µs/card including index builds. Added transaction and conflict tests.

## 2026-12-15 — Positional card bindings

- Bind Scryfall import rows positionally using columns derived from the upsert SQL. Added named-versus-positional insert and conflict regression coverage.
- The measured write-and-index stage improved from 321.52 to 302.03 µs/card. See bench/results.md.

## 2026-12-15 — Multi-row card upserts

- Write Scryfall cards in groups of eight inside each existing transaction. Validate the affected row count and roll back on failure.
- Real-card write and index time improved from 304.34 to 295.99 µs/card. Added conflict and rollback tests.

## 2026-12-15 — Compact MTGJSON parsing

- Frame compact sets with validated native JSON parsing and fall back to the general scanner for other shapes and custom limits.
- Full-archive digest matched across 116,147 cards. Parsing improved from 34.71s to 27.01s including SHA-256 validation. The full Node suite passed 405 tests with 2 skipped, all 34 browser tests passed, and both startup smokes passed.

## 2026-12-15 — Batched MTGJSON writes

- Use guarded 32-row inserts with ordered handling for repeated IDs and full-update fallback for changed indexed fields.
- Real-card write time improved from 454.40 to 444.09 µs/card. The full rows and FTS integrity matched. Added conflict, duplicate and rollback tests.

## 2026-12-15 — Parsed card serialization

- Avoid per-value JSON serialization for primitive MTGJSON fields using a conservative length bound. Re-run the exact serializer when the bound reaches the limit.
- Five alternating runs over 8,000 cards improved median serialization from 113.62 to 102.74 µs/card. Added edge-case equivalence tests.

## 2026-12-15 — Batched ManaPool sales

- Insert up to 64 sales per SQLite statement and use returned IDs to preserve duplicate handling and transactional ledger outbox contents.
- Across 60,532 real sales, indexed writes improved from 58.52 to 50.18 µs/sale. Deferred-index writes improved from 45.97 to 39.06 µs/sale. Added duplicate and rollback tests.

## 2026-12-15 — ManaPool normalization

- Reuse the parsed bounded serializer and a per-variant hash prefix. Preserve the original sale ID format and raw payloads.
- A five-round experimental comparison measured 16.70 to 15.30 µs/sale across 150,100 sales. Timestamp caching and snapshot reuse did not improve the measured workload.

## 2026-12-15 — SQLite page size and bulk HTTP load

- Set 16 KiB pages before WAL for new databases. Existing databases retain their page size and data.
- Sampled Scryfall build time improved from 284.38 to 236.81 µs/card. Four 32-client bulk-ingest soaks completed without errors, with lower search latency at 16 KiB.
- A sales-table WITHOUT ROWID experiment was slower and larger, so the table layout remains unchanged.

## 2026-12-15 — Larger Scryfall statements

- Increase Scryfall insert groups from eight to sixteen within the existing transaction. Three real-card runs improved median total write time from 263.33 to 246.78 µs/card.
- Exercise duplicate IDs, partial groups, invalid group sizes and rollback across statement boundaries.

## 2026-12-15 — Illustration search index

- Add a partial card illustration index and verify art search, negation and deferred index publication.
- Missing-art count and page improved from 62.40 to 28.42 ms on 120,000 synthetic cards. Real-card refresh writes rose from 131.31 to 137.62 µs/card.

## 2026-12-15 — Cache expensive search pages

- Retain bounded slow search pages until the search revision changes. Read current prices on cache hits and bypass caching for price ordering.
- Add regression coverage for price refresh, revision invalidation, eviction and oversized pages. The 120,000-card benchmark reduced repeated tag pages from 86–243 ms to under 1 ms.

## 2026-12-15 — Cold tag lookup

- Walk distinct indexed metadata tags for selective text searches, with a bounded fallback for high-cardinality databases. Retain scans for short or wildcard terms.
- The real-card benchmark reduced missing-tag searches from 43.20 to 4.51 ms. Added high-cardinality, case, wildcard and negation regression coverage.

## 2026-12-15 — Unique search filter reuse

- Remove the duplicate outer predicate when the unique-card or unique-art window already applies it.
- Add equivalence checks for text, tags, negation, missing IDs and tied release dates. The flying unique-card benchmark improved from 658.18 to 444.54 ms.

## 2026-12-15 — Unique partition indexes

- Add covering expression indexes for unique-card and unique-art selection. Defer their construction with the other initial card indexes.
- Broad unique searches improved by roughly one third in the synthetic benchmark. A real-card refresh increased from 126.95 to 133.21 µs/card. Retain the window query after a grouped alternative showed little consistent benefit.

- Removed the unused MTGJSON UUID index through background card-index maintenance. Added a real-card write benchmark and migration coverage. Full Node, browser and startup checks passed.

- Deferred MTGJSON WAL checkpoints to a 256 MiB target with safe restoration and nonblocking truncation. Real-card write plus checkpoint improved from 544.08 to 438.25 µs/card. Added failure-path and reader-pinning tests and an MTGJSON HTTP soak mode.

- Applied the measured WAL policy to initial Scryfall builds. Checkpoint-inclusive ingestion improved from 274.53 to 266.73 µs/card across three alternating real-card runs.

- Increased Scryfall insert groups from 16 to 18 after checkpoint-inclusive benchmarks, retaining the portable SQLite parameter limit.

- Added a bounded single-pass parsed JSON serializer with fallback and parity tests for MTGJSON raw data.

- Switched compact MTGJSON input to streaming TextDecoder after UTF-8 parity and throughput checks.

## 2026-12-15 — Scryfall write-stage profiling

- Measured card insert, tag batch, individual index builds, FTS rebuild, and checkpoint cost per card on real Scryfall rows.
- Alternating tests did not establish a repeatable improvement from tag statement widths, SQLite worker threads, larger card transactions, or insert-only writes. Retained the production defaults and documented the measured variance in bench/results.md.

## 2026-12-15 — Faster Scryfall legality mapping

- Reuse the parsed-object serializer for card legalities after CPU profiling identified bounded serialization as the mapper hotspot.
- Full-archive mapping plus tag derivation improved 12.3% per card, with matching card, tag, and checksum results.
## 2026-12-15 — Metadata tag storage comparison

- Compared rowid and WITHOUT ROWID tables with the 18-row card writer and 256-row tag statements. WITHOUT ROWID improved write throughput, but real-card tag searches showed repeatable slowdowns for rare, missing, and broad wildcard terms.
- Kept the existing rowid table to protect search latency. No production schema change was made.

## 2026-12-15 — Dynamic archive benchmark paths

- Select the newest Scryfall card archive or complete archive set and the newest MTGJSON AllPrintings archive under configured storage instead of requiring dated or manually entered paths.
- Keep explicit path arguments and cover automatic Scryfall and MTGJSON selection with integration tests.
- The frontend keeps relative asset and API URLs. The HTTP startup smoke verifies these beneath the /MTGDB proxy prefix.

## 2026-12-15 — Background write impact under HTTP load

- Compared light writes, ManaPool sale batches, and MTGJSON card updates with 100,000 synthetic cards and 32 clients across repeated 30-second runs.
- Light-write search p95 was 22.63 ms. ManaPool bulk sales measured 82.87 ms. MTGJSON at 2,500 rows measured 330.81 ms. All workloads had zero HTTP errors and passed SQLite quick_check.
- Smaller MTGJSON batches of 1,000 and 500 rows reduced writer throughput and increased search p95. Follow-up tests at 5,000 and 10,000 rows improved serving metrics, with 10,000 strongest in the tested set. The default is now 10,000 with a bounded environment override. A 100 ms pause did not help, and 500 ms worsened latency and throughput. Full-archive timings and peak RSS are recorded in bench/results.md.
