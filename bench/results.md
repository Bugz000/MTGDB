# SQLite performance baseline

## Card-tag statement setup

The production Scryfall path previously prepared the same card_tags INSERT and constructed its transaction wrapper for every card with metadata tags. Both are now cached by database connection, while each call still runs its own transaction. Regression tests verify one prepare and one transaction-wrapper construction per handle, and that recovery uses the replacement handle. The disposable production-schema comparison now runs on Node 22, 24, and 26 in CI (25,000 cards, three samples); results will be recorded after that workflow runs. No SQLite write-time comparison was possible on this Windows host because its better-sqlite3 addon is Linux-built; the full database-ingest benchmark remains open.

## Retained Scryfall archive parsing and mapping

Measured on Node v22.14.0 / Windows x64 with the retained backup/Scryfall/2026-12-14/default-cards.jsonl.gz (81,368,812 compressed bytes; 120,287 cards). The benchmark uses the production JSONL reader, card mapper, and metadata-tag derivation, but does not write to SQLite.

| Pass | Before | After |
|---|---:|---:|
| Parse JSONL only | 14.92 s (8,064 records/s) | 14.82 s (8,115 records/s) |
| Parse, map rows, derive tags | 41.32 s (2,911 cards/s) | 25.84 s (4,655 cards/s) |

The mapped pass took 37% less time (1.60x throughput). The Scryfall mapper now reuses the validated source line for scryfall_data when its UTF-8 size is at most 48 KiB, avoiding another bounded serialization of the same card. Larger lines still use safeStringifyBounded. Both samples processed 120,287 cards, derived 478,854 tags, and reported zero malformed or truncated records.

This was one sequential before/after pair; the second archive pass may benefit from the OS file cache. The comparison does not include SQLite transactions, indexes, FTS triggers, or network download time.

## ManaPool daily catalog pass count

Daily sync previously streamed the full catalog to ingest it, then reopened and parsed it again for the audit count. The ingest result now carries the parser's scanned-entry count and clean-end state, so daily sync performs one full source parse. The independent completeness audit keeps its separate recount for corruption and changed-file detection. No raw singles.json archive is retained locally, so no wall-time comparison is reported; the raw-source import benchmark remains open.


Measured read-only against the existing local database on 2026-12-13 with Python 3.11 and SQLite. The database file was about 6.4 GB.

| Operation | Rows / samples | Baseline |
|---|---:|---:|
| cards primary-key lookup (SELECT *) | 500 | earlier baseline pass: p50 0.094 ms, p95 0.118 ms; mapped-share rerun: p50 1.371 ms, p95 2.522 ms, max 16.566 ms |
| COUNT(*) from cards | 120,367 | 173.8 ms (mapped-share rerun) |
| COUNT(*) from manapool_sales | latest: 5,587,881; earlier: 5,576,380 | 11,789 ms (mapped-share rerun) |
| COUNT(*) from image_cache | 795 | 1.47 ms (mapped-share rerun) |
| Count cards missing Scryfall data | indexed | latest rerun: 0.151 ms |
| Exact name count (`name = ?`) | 7 | p50 0.041 ms; indexed covering lookup |
| Name substring count (`name LIKE '%...%'`) | 7 | p50 26.822 ms; covering-index scan |
| FTS count (`lightning*`) | 7 | p50 11.299 ms; FTS5 virtual-table index |
| FTS search page (175 rows + relevance sort) | 7 | p50 16.910 ms; FTS5 + temporary sort |
| Card sales detail (per Scryfall ID, limit 500) | 7 | p50 0.302 ms; `idx_sales_lookup` |

The card lookup plan uses the primary-key index (SEARCH cards USING INDEX sqlite_autoindex_cards_1). This does not support moving card lookups to NoSQL: point reads are already sub-millisecond. Repeated full-table counts and full-database snapshots are the measured costs to remove first.

Reproduce with `python bench/sqlite-baseline.py --db cache/cards.db --reads 500 --samples 7`. It opens the database and enables `query_only`; it does not run the full-file integrity scan. Search timings are storage/runtime-specific and are baselines, not post-change HTTP route measurements.

## ManaPool row-normalization CPU baseline

Measured on 2026-12-13 with Node v22.14.0 on Windows x64. Each of five runs transformed 5,000 synthetic entries with four recent sales each (20,000 rows per run); median throughput was **72,144 rows/second** (range 71,493–73,284). Reproduce with `npm run bench:rows`. Inputs are prepared before timing and the transform is warmed with two full passes. This isolates row mapping, ID hashing, and bounded JSON serialization; it does not include archive parsing, batch writes, SQLite, or disk throughput.

## Scryfall card-mapping CPU baseline

Measured 2026-12-13 with Node v22.14.0 on Windows x64. Each of five runs mapped 5,000 synthetic card objects to the full database row shape; median throughput was **56,280 cards/second** (range 55,554–56,591). Reproduce with `npm run bench:mapping`. Inputs are prepared before timing and the mapper is warmed with two full passes. This measures row mapping, color masks, and bounded serialization only; it excludes archive parsing and database writes.

## ManaPool sales-index replay benchmark

Measured 2026-12-14 with Python 3.12.16 / SQLite 3.53.1 on Windows, using temporary local database files. Each of three samples loaded 150,000 deterministic synthetic sales rows in 5,000-row transactions. The workload includes the production sale columns, a primary key, and the same `ON CONFLICT(id) DO NOTHING` behavior. Deferred cases include index-build time in the reported total. The benchmark probes the card detail query after loading and records its SQLite query plan.

| Index strategy | Median total | Throughput | Detail lookup p50 / p95 | Orphan audit p50 |
|---|---:|---:|---:|---:|
| Three indexes maintained during replay | 4.918 s | 30,502 rows/s | 0.0555 / 0.0689 ms | 96.271 ms |
| Two retained indexes maintained during replay | 4.668 s | 32,135 rows/s | 0.0571 / 0.0770 ms | 95.344 ms |
| Composite index only during replay (diagnostic) | 3.577 s | 41,939 rows/s | 0.0566 / 0.0668 ms | 94.942 ms |
| Three indexes built after replay | 2.577 s | 58,204 rows/s | 0.0595 / 0.1241 ms | 91.522 ms |
| Two retained indexes built after replay | 2.490 s | 60,250 rows/s | 0.0523 / 0.0690 ms | 94.766 ms |
| Composite index only built after replay (diagnostic) | 2.163 s | 69,354 rows/s | 0.0523 / 0.0686 ms | 97.986 ms |

The three-index and two-retained-index variants use idx_sales_lookup for card detail and idx_sales_scryfall for the orphan audit. The composite-only diagnostic switches the orphan audit to scan the wider idx_sales_lookup. I kept idx_sales_scryfall in production to preserve that narrower audit path and removed only the unused date index.

Building the two retained indexes after replay took 2.490 s versus 4.918 s maintaining all three during replay (1.97x faster in this synthetic run). Card lookup p50/p95 stayed near baseline (0.0555/0.0689 ms versus 0.0523/0.0690 ms); the orphan audit plan remained the same and p50 was 94.8 ms versus 96.3 ms. These are local synthetic measurements; full archived-ledger replay remains pending. A target-runtime synthetic replay comparison is recorded below.

Reproduce with `python bench/manapool-sales-indexes.py --rows 150000 --samples 3`. This is a storage/write benchmark, not a full 4.6 GB ledger replay: it excludes JSON parsing, row mapping, worker messaging, and the mapped-share I/O characteristics. The Linux CI rerun below confirms a similar deferred-index gain on a synthetic target runtime; a full archived-ledger replay is still needed.
## SQLite search worker benchmark

Measured in three sequential runs on Node 22.14.0 / SQLite 3.54.1 on Windows x64 against a temporary 30,000-card database using the production schema, FTS triggers, and Scryfall search compiler. Each run measured 1,000 point reads, seven sequential oracle searches, 1,000 concurrent point reads, and a burst of 14 concurrent oracle searches. Values below are medians of the three runs.

| Operation | In-process SQLite | One worker | Four-worker pool |
|---|---:|---:|---:|
| Sequential point read p50 / p95 | 0.024 / 0.033 ms | 0.142 / 0.223 ms | — |
| Sequential oracle search p50 / p95 | 6.877 / 7.369 ms | 7.975 / 8.227 ms | — |
| 1,000 point-read burst elapsed | 34.80 ms | 58.05 ms | 20.59 ms |
| Point-read burst max timer lag | 33.965 ms | 19.280 ms | 18.311 ms |
| 14-search burst elapsed | 119.90 ms | 106.75 ms | 46.37 ms |
| Search burst p95 completion | 112.723 ms | 100.180 ms | 46.055 ms |
| Search burst max timer lag | 119.961 ms | 11.058 ms | 13.941 ms |

The four-worker pool completed the synthetic 14-search burst 2.6x faster than in-process SQLite and cut p95 completion time by 59%; timer lag fell 88%. A single worker reduced timer blocking but did not materially improve burst throughput. Sequential point reads are about six times faster in process, so card detail and other short indexed reads stay on the HTTP connection. The search pool bounds queued requests and recreates its read-only connections after database recovery.

Worker startup took a median 164 ms for the first connection and another 130 ms for the three remaining connections. The application warms the pool after database initialization without delaying HTTP startup. Reproduce with `npm run bench:sqlite-workers -- 30000 1000 7`. The benchmark verifies worker and in-process search results match before reporting timings. These synthetic local results omit Express and network overhead and are not production database measurements.

## FTS recovery startup benchmark

Measured on Node 22.14.0 / SQLite 3.54.1 on Windows x64 over three temporary databases with 120,000 synthetic cards each. Both cases built the same external-content FTS index from an existing card table; timings exclude card import.

| Backfill mode | Median total | Median maximum 1 ms timer lag |
|---|---:|---:|
| Synchronous on the startup thread | 976.12 ms | 975.36 ms |
| Worker thread | 989.28 ms | 15.39 ms |

The total time was similar, but moving the rebuild to a worker kept the event loop responsive while it ran. SQLite reported 874.67 ms of worker-side open and index work. The benchmark verified all 120,000 documents were indexed and both modes returned the same 12,000 `swift` matches. Reproduce with `npm run bench:fts-startup -- 120000 3`. This isolates local FTS rebuild work; production disk and database size may differ.

## Search count strategy comparison

Measured in three sequential Node 22.14.0 / SQLite 3.54.1 runs against the same 30,000-card synthetic database. The alternative uses `COUNT(*) OVER()` in the page query, with a separate count fallback only for an empty/out-of-range page.

| Query shape | Sequential in-process p50 | Sequential worker p50 | 14-query in-process burst | Four-worker burst p95 |
|---|---:|---:|---:|---:|
| Separate count and page queries | 6.933 ms | 7.455 ms | 105.47 ms | 48.397 ms |
| One page query with window count | 9.299 ms | 10.476 ms | 142.66 ms | 47.284 ms |

The window-count query was 34% slower sequentially and 35% slower in the in-process burst. Its four-worker burst finished at a similar rate, so it offers no consistent gain for the extra SQL and result handling. Keep the existing count/page queries. Reproduce with `npm run bench:sqlite-workers -- 30000 1000 7`; the benchmark checks that both approaches return identical page-one results.

## Snapshot restore event-loop benchmark

Measured on Node 22.14.0 / SQLite 3.54.1 on Windows x64 across three restores of a 17.6 MB synthetic database (30,000 rows). Both paths copy the same closed database file and run `PRAGMA integrity_check(1)` before returning.

| Restore path | Median total | Median event-loop delay |
|---|---:|---:|
| Synchronous copy and check | 77.73 ms | 77.88 ms |
| Worker-thread copy and check | 182.07 ms | 2.21 ms |

Worker startup and messaging add total latency on this small local database, while the synchronous path blocks the event loop for its full duration. Production snapshot sizes and storage differ; the practical gain is request responsiveness while recovery is underway. Reproduce with `npm run bench:snapshot-restore -- 30000 3`.

## HTTP startup smoke

Three local Node 22.14.0 / Windows x64 runs launched the server process with a fresh temporary storage directory, waited for `/api/health` to report `ONLINE (WAL)`, and requested the frontend root. First successful health response and database-ready time were 763.93, 750.36, and 809.33 ms (median 763.93 ms). This is an isolated empty-database application startup measurement; it excludes source aggregation and the supervisor parent process. Reproduce with `npm run smoke:http`.

## Local reruns after the backend merge

Measured on 2026-12-14 with Node 22.14.0 / SQLite 3.54.1 on Windows x64. Three fresh-storage HTTP smoke runs reached `ONLINE (WAL)` in 884.14, 788.98, and 827.31 ms (median 827.31 ms); each also served the frontend root. One 5.04-second sample immediately after the full test and smoke sequence was not reproduced by these three sequential reruns.

A single `npm run bench:sqlite-workers -- 30000 1000 3` run used a temporary 30,000-card database. In-process point reads measured 0.025 ms p50 / 0.046 ms p95; worker round trips measured 0.151 / 0.244 ms. A burst of 1,000 point reads took 29.15 ms in process and 24.76 ms with four workers. For the benchmark's eight-query concurrent search burst, in-process elapsed time was 79.27 ms with 80.12 ms maximum timer lag; four workers took 66.76 ms with 11.84 ms maximum timer lag. These are one-run synthetic measurements, not production traffic results.

Four independent five-sample mapping benchmark runs measured ManaPool normalization medians from 57,460 to 67,872 rows/s (median of run medians: 65,911 rows/s). Scryfall mapping medians ranged from 41,127 to 57,922 cards/s (median of run medians: 54,758 cards/s). These CPU-only Windows results vary between runs. The Linux CI run below measured 408,983 ManaPool rows/s and 280,197 Scryfall cards/s, but these prepared-input mapping rates still exclude full archive parsing and database writes.

## Mapped-share database rerun

Measured read-only on 2026-12-14 with Python 3.11.9 / SQLite 3.45.1 against the retained 6.42 GB snapshot at `cache/cards.db.corrupt.1797231405039`. No integrity check or write was performed. Across seven query samples, card primary-key lookup was 1.292 ms p50 / 1.936 ms p95; FTS page search was 22.086 ms p50 / 34.101 ms p95; card-sales detail was 0.339 ms p50 / 0.493 ms p95. The exact 5,588,065-row sales count took 11.911 seconds. The indexed point read and detail plans remained in place; keep exact counts off the HTTP path.

## ManaPool sales replay rerun

Measured on 2026-12-14 with Python 3.11.9 / SQLite 3.45.1 using temporary local databases, three samples of 150,000 rows per strategy, 5,000-row transactions, and `ON CONFLICT(id) DO NOTHING`. Building the two retained production indexes after replay took 2.730 seconds total (54,951 rows/s), with card detail p50 / p95 of 0.0602 / 0.1229 ms. Maintaining all three indexes during replay took 5.199 seconds (28,850 rows/s). The one-index-after-replay diagnostic took 2.426 seconds (61,819 rows/s), but its orphan audit scans the wider detail index, so it remains a diagnostic rather than the production choice. Temporary benchmark databases were cleaned up after the run.

## GitHub Actions Linux benchmark rerun

Measured in the successful [Backend CI run 49421321714](https://github.com/Bugz000/MTGDB/actions/runs/49421321714) for commit fee9673 on an Ubuntu runner with Node v26.13.1 and SQLite 3.54.1. The CI workflow also passed tests and startup smokes on Node 22 and 24. All database benchmarks below use temporary synthetic databases; they do not include production archive download or full-ledger parsing.

The HTTP smoke reached ONLINE (WAL) and served the frontend. Its first health response/database-ready time was **183.21 ms**. The same Node 26 run measured 408,983 ManaPool row normalizations/s and 280,197 Scryfall card mappings/s on prepared synthetic inputs.

The SQLite worker benchmark used 30,000 synthetic cards (3,000 search matches), 5,000 point reads, seven sequential oracle searches, and 14-query bursts. In-process point reads were 0.004 ms p50 / 0.005 ms p95, versus 0.034 / 0.046 ms through a worker. Sequential oracle searches were 2.653 / 2.717 ms in process and 2.798 / 2.851 ms through a worker. In the 14-query burst, four workers reduced elapsed time from 37.67 ms to 23.83 ms, p95 completion from 35.068 ms to 23.546 ms, and max timer lag from 36.718 ms to 1.514 ms. Keep short point reads in process and use the bounded pool for concurrent search work.

On a 120,000-card synthetic database, worker FTS backfill took 324.5 ms versus 350.37 ms synchronously. Maximum 1 ms timer lag fell from 349.43 ms to 0.84 ms.

The 150,000-row ManaPool index benchmark ran three samples with 5,000-row transactions. Maintaining the two production indexes during replay took 2.393 s (62,689 rows/s); building them after replay took 1.201 s total (124,845 rows/s), including 0.250 s of index creation. Card-detail p50 stayed at 0.019 ms and orphan-audit p50 was 36.733 ms during replay versus 35.330 ms after replay. This supports deferring index creation for ledger replay; it is not a full archived-ledger import measurement.

Search-pool comparisons across Node 22, 24, and 26 remain pending the matrix benchmark step in the local workflow change.

## Full ManaPool ledger replay and WAL checkpoint comparison

Measured on Node v22.14.0 / SQLite 3.54.1 on Windows x64. Both runs streamed the retained backup/ManaPool/all_sales_ledger.jsonl (4.623 GB / 4.306 GiB, 5,588,032 rows), used 5,000-row transactions, and wrote to a fresh disposable SQLite database on C:. The source file stayed at 4,623,239,805 bytes and both temporary databases were removed. No malformed JSONL lines were found; the final SQLite row count matched the restored count.

| WAL policy | Total replay | Throughput | SQLite batch transactions | Index builds | Final checkpoint | Stream/read/queue residual |
|---|---:|---:|---:|---:|---:|---:|
| Default 1,000-page auto-checkpoint | 1,392.72 s | 4,012 rows/s | 1,190.63 s | 70.94 s | included in transaction time | 131.15 s |
| Deferred to 100,000 pages, then checkpoint | 863.45 s | 6,472 rows/s | 681.54 s | 68.88 s | 6.29 s | 106.75 s |

The deferred-checkpoint run completed in 38% less time (1.61x throughput). Transaction time fell 43%; index-build time stayed nearly flat. The importer raises wal_autocheckpoint only on its replay connection, restores the prior value afterward, and truncates the WAL only when a passive checkpoint confirms no active reader is holding frames.

These are one baseline and one optimized run, performed sequentially on a mapped-share source with a local temporary database. The second run may benefit from OS file caching; repeat on the target deployment storage before treating the absolute time as a stable production estimate. The benchmark exercises normalized ledger parse/write/index recovery, not raw ManaPool catalog mapping or upstream downloads.

Reproduce with `npm run bench:manapool-ledger -- backup/ManaPool/all_sales_ledger.jsonl 5000`. It requires an existing JSONL ledger and removes only its uniquely-created temporary database directory.

## ManaPool replay batch-size comparison

Measured on Node 22.14.0 / SQLite 3.54.1 on Windows x64. A temporary sample containing the first 1,000,000 records (503 MB) from the retained real ManaPool JSONL ledger was streamed into fresh disposable SQLite databases on C:. Both runs restored exactly 1,000,000 rows, found zero malformed lines, and removed their temporary databases.

| Batch size | Total replay | Throughput | Batch transactions | SQLite transaction time |
|---:|---:|---:|---:|---:|
| 5,000 | 72.56 s | 13,781 rows/s | 200 | 53.39 s |
| 25,000 | 49.14 s | 20,351 rows/s | 40 | 32.43 s |

The 25,000-row batch was 32% faster in total and 1.48x the throughput on this sample. The production default is now 25,000 for ManaPool import and restore. This compares the first million normalized ledger rows; the earlier 5.59-million-row full-ledger benchmark used 5,000-row batches, and raw catalog parsing/download remains outside this measurement. Source ledger was not modified.

## Full ManaPool ledger replay at 25,000-row batches

Measured on Node v22.14.0 / SQLite 3.54.1 on Windows x64 using the complete retained ledger (4,623,239,805 bytes / 5,588,032 rows), with fresh disposable databases on local C:. Both runs restored exactly the source row count and found no malformed lines. The 5,000-row figures are the prior deferred-checkpoint full-ledger run; the 25,000-row figures are today's full replay.

| Batch size | Total replay | Throughput | Transactions | SQLite transaction time | Index build | Final checkpoint | Read/parse/queue |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 5,000 | 863.45 s | 6,472 rows/s | about 1,118 | 681.54 s | 68.88 s | 6.29 s | 106.75 s |
| 25,000 | 638.96 s | 8,746 rows/s | 224 | 459.63 s | 61.91 s | 5.86 s | 111.55 s |

The 25,000-row run finished 26% sooner at 1.35x throughput; measured transaction time was 32.6% lower. Both are single runs on a mapped-share source and a local temporary database, with possible OS file-cache effects, so compare absolute times cautiously. The benchmark exercises normalized ledger read/write/index recovery and excludes raw catalog parsing and network downloads. The new temporary 4.94 GB database was removed and the source remained unchanged.

Reproduce with npm run bench:manapool-ledger -- backup/ManaPool/all_sales_ledger.jsonl 25000.

## Full Scryfall import on retained archives

Measured on Node v22.14.0 / SQLite 3.54.1 on Windows x64, reading all four retained gzip archives (106,879,703 compressed bytes) through the production parser, mapper, import jobs, card-tag writer, ruling writer, tag staging, schema indexes, and FTS triggers into fresh disposable databases on C:. The benchmark excludes network download and live server traffic. Every run read 217,686 records with zero malformed records, callback errors, or truncated archives. Counts matched across runs: 120,287 cards, 478,854 metadata tags, 80,898 rulings, 242,684 oracle-tag links, and 527,302 illustration-tag links.

| Card/ruling batch | Card import | All imports | Outer transaction time | Database size |
|---:|---:|---:|---:|---:|
| 2,500, before savepoint removal | 96.48 s | 120.61 s | 89.71 s | 1,262,710,784 bytes |
| 10,000, before savepoint removal | 93.11 s | 120.46 s | 86.49 s | 1,262,710,784 bytes |
| 2,500, after savepoint removal | 93.86 s | 118.57 s | 87.08 s | 1,262,710,784 bytes |

Changing the batch size to 10,000 did not improve total time, so the production 2,500-card batch remains unchanged. Reusing the parent card transaction for tag writes lowered total import time by 1.7% in one before/after pair and removed nested per-card savepoints. When a tag write fails inside a card batch, that batch now rolls back and the import reports an error; enrichment writes outside a parent transaction still use their own transaction and remain logged/contained. The source archives and live database were unchanged; each disposable database was removed.

Reproduce with npm run bench:scryfall-import, which selects the newest complete local Scryfall archive set, or use -- --download 2500 for a fresh download.


## Live Scryfall download and import (2026-12-14)

Measured on Node v22.14.0 / SQLite 3.54.1 on Windows x64. The benchmark fetched the current Scryfall bulk listing, downloaded all four JSONL archives to local temporary storage using the production atomic downloader, then ran the production import against a fresh disposable database. Downloaded archives totaled 106,943,532 bytes.

| Component | Time |
|---|---:|
| Bulk listing request and parsing | 0.33 s |
| Four downloads, streaming SHA256, and available content-length checks | 3.48 s |
| Schema and FTS setup | 0.08 s |
| Full production archive import | 124.98 s |
| Table-count validation | 0.07 s |
| End-to-end elapsed time | 129.10 s |

The importer read 217,708 records: 120,306 cards, 80,941 ruling records, 4,610 oracle tags, and 11,851 art tags. It reported zero malformed records, callback errors, or truncated archives. Final database counts were 120,306 cards, 478,959 card tags, 80,898 rulings, 242,685 oracle-tag links, and 528,875 illustration-tag links. The disposable database was 1,263,423,488 bytes and was removed with all downloaded archives.

The first live listing attempt returned HTTP 400 because Scryfall rejects the default Node User-Agent. Bulk sync now sends the same project-specific User-Agent used by the single-card API plus an application/json Accept header. A regression test covers the headers. The streamed SHA256 values are recorded by the downloader; Scryfall does not provide a checksum here to compare them against. This is one machine/network run, not a controlled performance comparison.


## Local Node 22/24/26 benchmark matrix (2026-12-14)

Measured on Windows x64 with each version's isolated better-sqlite3 13.2.0 addon (SQLite 3.54.1). The commands and input sizes match the CI benchmark invocations: pooled search used 30,000 synthetic cards, 1,000 point reads, and three search samples; card tags used 25,000 cards, four tags per card, and three alternating legacy/cached runs.

| Node | 8-search burst in process | 8-search burst with 4 workers | Pool time change | Timer lag: in process -> pool | Tag write median: legacy -> cached | Cached tag time change |
|---|---:|---:|---:|---:|---:|---:|
| 22.23.5 | 65.72 ms | 41.97 ms | -36.1% | 66.19 -> 10.66 ms | 17,175.13 -> 15,148.83 ms | -11.8% |
| 24.24.0 | 69.00 ms | 46.55 ms | -32.5% | 68.10 -> 15.59 ms | 26,822.03 -> 26,037.14 ms | -2.9% |
| 26.14.0 | 83.98 ms | 36.48 ms | -56.6% | 83.08 -> 10.77 ms | 27,180.51 -> 25,515.70 ms | -6.1% |

The cached tag strategy was faster on all three runtimes; the improvement ranged from 2.9% to 11.8%. The four-worker pool completed this one eight-search burst 1.48x to 2.30x faster than in-process SQLite and reduced measured timer lag. These burst timings are one benchmark invocation per runtime, so treat them as machine-specific samples rather than statistical medians. The card-tag values are medians of three samples.

The full Node test suite passed on every runtime: 261/261 on Node 22.23.5, 24.24.0, and 26.14.0. Official portable Node archives were checksum-verified before use. The project addon and active Node installation were left untouched; all runtime packages and benchmark databases were in temporary storage. The GitHub Actions Linux comparison remains pending the next CI run.


## Full raw ManaPool import (2026-12-15)

Measured on Windows x64 with Node v22.23.5 and SQLite 3.54.1. The retained 201,953,552-byte gzip catalog was read from the mapped U: share, decompressed to local temporary storage, then passed through the production ManaPool parser, row mapper, 25,000-row BatchWriter, SQLite schema/indexes, and JSONL ledger. The database, decompressed catalog, and ledger were disposable files on C:; all were removed after the run. The input archive was read only.

| Component | Time |
| --- | ---: |
| Gzip decompression (1,461,508,530 bytes) | 10.28 s |
| SQLite/schema setup | 0.05 s |
| Import and ledger completion | 615.29 s |
| Ledger append span (overlaps parsing and SQLite work) | 612.84 s |
| Outer SQLite transactions (134 total) | 432.88 s |
| End-to-end elapsed time | 650.22 s |

The importer scanned 111,821 entries, added 3,332,452 sales rows, and skipped 18 duplicates. It reported zero malformed records and zero ledger errors. A reread of the completed JSONL ledger and a database count both matched 3,332,452 rows. The temporary database was 1,780,891,648 bytes and the ledger was 1,644,702,361 bytes.

Reproduce with `npm run bench:manapool-import -- cache/tmp/manapool_raw_1797030360305.json.gz 25000`. This is one run on mapped-share input and local C: storage, not a before/after comparison; treat the elapsed time as a machine-specific sample. It measures the raw ManaPool import only, not MTGJSON, Scryfall, downloads, or end-to-end aggregation.

## ManaPool raw batch comparison (2026-12-15)

The same retained archive and Windows Node 22.23.5 / SQLite 3.54.1 environment were used for one run at each batch size. Both runs scanned 111,821 entries and produced 3,332,452 matching database and ledger rows with zero malformed records or ledger errors.

| Batch size | Import and ledger | SQLite transactions | Transaction time | Total elapsed | Peak RSS |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 25,000 | 615.29 s | 134 | 432.88 s | 650.22 s | Not captured |
| 50,000 | 659.11 s | 67 | 459.80 s | 695.53 s | 1,091,432,448 bytes |

The 50,000-row import was 7.1% slower in this sample. Keep the 25,000-row production default. Peak RSS was added to the benchmark after the first run, so memory cannot be compared directly. These single runs may reflect filesystem cache and other machine load.

## Deferred raw ManaPool sales index (2026-12-15)

The 25,000-row import was repeated with only `idx_sales_scryfall` deferred until the end. The composite `idx_sales_lookup` remained available for card detail queries, confirmed by `EXPLAIN QUERY PLAN`. Both variants wrote 3,332,452 matching database and ledger rows with zero malformed records or ledger errors.

| Strategy | Import and ledger | Index build | SQLite transactions | Total elapsed | Peak RSS |
| --- | ---: | ---: | ---: | ---: | ---: |
| Maintain both indexes | 615.29 s | 0 s | 432.88 s | 650.22 s | Not captured |
| Defer single-column index | 604.87 s | 13.54 s | 407.89 s | 653.98 s | 838,172,672 bytes |

The deferred import saved 10.42 s before the 13.54 s index build. Total elapsed time was 0.6% longer, so the production import keeps both indexes. These are single runs on mapped-share input and local storage; caching and machine load can affect the comparison. Reproduce with `npm run bench:manapool-import -- cache/tmp/manapool_raw_1797030360305.json.gz 25000 --defer-sales-index`.

## Live MTGJSON AllPrintings import (2026-12-15)

Measured on Windows x64 with Node v22.23.5 and SQLite 3.54.1. The production atomic downloader fetched the configured AllPrintings.json and verified the published SHA256 before the production importer wrote a fresh disposable SQLite database with its FTS triggers enabled. The decoded source was 688,518,306 bytes; SHA256 was `8b49cdf8a89fcc6295db20b29071175ef75ae0de5d2a0de7099fddc7fd1ee2ab`.

| Component | Time |
| --- | ---: |
| Published SHA256 request | 0.37 s |
| Download, decode, hash and write | 10.53 s |
| SQLite and FTS setup | 0.04 s |
| Production import, 2,500-row batches | 101.37 s |
| Count validation | 0.01 s |
| Total elapsed | 112.40 s |

The importer processed 116,147 records with zero skipped or malformed records. Repeated Scryfall IDs were upserted, leaving 113,688 cards and 113,688 FTS rows. Peak process RSS was 541,138,944 bytes; the disposable database was 745,385,984 bytes. The downloaded source and database were removed after the run.

Reproduce with `npm run bench:mtgjson-import -- --download 2500`. This is one live run on local temporary storage and excludes other sources and live server traffic.

## ManaPool transactional outbox (2026-12-15)

The retained raw archive was imported with the transactional outbox enabled on Windows Node 22.23.5 / SQLite 3.54.1, using 25,000-row batches. The run produced 3,332,452 matching database and ledger rows, 18 duplicates, zero malformed records or ledger errors, and zero pending outbox batches.

| Strategy | Import and ledger | SQLite transaction time | Total elapsed | Peak RSS |
| --- | ---: | ---: | ---: | ---: |
| Earlier run, no outbox | 615.29 s | 432.88 s | 650.22 s | Not captured |
| Transactional outbox | 691.94 s | 499.60 s | 726.11 s | 693,895,168 bytes |

The outbox run was 12.5% slower during import and 11.7% slower end to end. These are single runs on a mapped-share source and local temporary storage; other machine activity, including short regression runs during the outbox sample, may affect the difference. The outbox preserves batches across interrupted ledger appends.

## Deferred creation of both ManaPool sales indexes (2026-12-15)

On Windows Node 22.23.5 / SQLite 3.54.1, the same retained raw archive was imported with the transactional outbox and 25,000-row batches. Both runs produced 3,332,452 matching database and ledger rows, 18 duplicates, zero malformed records or ledger errors, and zero pending outbox batches.

| Strategy | Import and ledger | Index build | Total elapsed | Peak RSS |
| --- | ---: | ---: | ---: | ---: |
| Maintain both indexes | 691.94 s | 0 s | 726.11 s | 693,895,168 bytes |
| Defer both indexes | 573.39 s | 29.26 s | 637.74 s | 890,863,616 bytes |

The deferred run was 12.2% faster end to end in this single comparison. During import, card sales lookups required a table scan; after the build, the composite index was used again. Production continues to maintain the indexes during live imports to keep card sales queries fast. These are single samples on local temporary storage with a mapped-share input.

## Production initial sales index deferral (2026-12-15)

The actual guarded initial-import path was run against the retained raw archive on Windows Node 22.23.5 / SQLite 3.54.1. The benchmark used the production persistent marker, outbox, and index rebuild. The final card lookup used the composite index.

| Strategy | Import and ledger | Index build | Total elapsed | Peak RSS |
| --- | ---: | ---: | ---: | ---: |
| Maintain both indexes, outbox | 691.94 s | 0 s | 726.11 s | 693,895,168 bytes |
| Production initial deferral | 552.35 s | 23.35 s | 610.33 s | 840,134,656 bytes |

The production path was 15.9% faster end to end in this single comparison. Both runs produced 3,332,452 matching database and ledger rows, 18 duplicates, zero malformed records or ledger errors, and zero pending outbox rows. During deferral, card details report pending sales and raw dumps return 503. These are individual runs; storage cache and machine load can affect timing.

## Document stores (2026-12-15)

A synthetic 100,000-document workload on Windows Node 22.23.5 compared SQLite JSON, SQLite columns and LMDB 3.5.12 documents with a secondary name index. Results are medians of three runs; point reads used 100,000 lookups.

| Store | Write | Point reads | Read p50 / p95 | 200 prefix pages | Size |
| --- | ---: | ---: | ---: | ---: | ---: |
| SQLite JSON | 4,017 ms | 5,314 ms | 52.1 / 72.2 µs | 15.01 ms | 75,042,816 B |
| SQLite columns | 3,436 ms | 4,456 ms | 45.7 / 63.8 µs | 14.72 ms | 65,265,664 B |
| LMDB documents | 5,511 ms | 1,214 ms | 12.7 / 19.1 µs | 16.78 ms | 88,080,384 B |

Peak process RSS was 197,312,512 bytes. LMDB won warm point reads; SQLite columns won writes, prefix pages and size. This synthetic comparison does not measure the full production schema, FTS or equivalent durability settings. Production remains on SQLite.

## In-flight search coalescing (2026-12-15)

A local SQLite FTS benchmark used 100,000 rows, bursts of 32 requests and seven samples. Both paths received cancellation signals.

| Burst | Direct | Coalesced | SQLite executions |
| --- | ---: | ---: | ---: |
| Identical | 70.26 ms | 9.08 ms | 32 to 1 |
| Distinct | 9.30 ms | 9.98 ms | 32 to 32 |

Coalescing reduced duplicate work in this workload; distinct queries added 0.68 ms per burst. Timing varies with machine load and query mix. Reproduce with `npm run bench:coalesced-search -- 100000 7`.

## Search snapshots and count cache (2026-12-15)

A 100,000-card synthetic SQLite WAL database used the production query compiler and FTS triggers. Nine alternating samples compared separate reads, a snapshot without a cache, and a warm snapshot with the per-worker count cache. Results are p50 milliseconds.

| Query | Separate reads | Snapshot | Cached count |
| --- | ---: | ---: | ---: |
| creature | 143.750 | 145.363 | 92.383 |
| swift | 23.843 | 24.132 | 14.560 |
| name:Card | 15.379 | 15.241 | 0.417 |

The cache preserves exact counts within the page snapshot and clears when SQLite reports a commit from another connection. Broad result pages still need to sort matches. Timings are warm and exclude HTTP and worker dispatch; imports can invalidate the cache frequently. Reproduce with `npm run bench:search-snapshots -- 100000 9`.

With the count cache enabled, the 100,000-row, 32-request coalescing benchmark measured 8.86 ms direct versus 1.86 ms shared for duplicate requests, and 10.51 ms versus 15.37 ms for distinct requests. Both paths executed 32 distinct searches. This is one set of seven samples; scheduling and cache warmth affect burst timings.

## ManaPool verified restart (2026-12-15)

On Windows Node 22.23.5, the production sync path processed 100,000 synthetic entries (7,600,010 archive bytes) in 8,121.72 ms initially. A verified restart took 2.29 ms; replaying the same archive into the populated database took 5,263.13 ms. The final database contained exactly 100,000 sales. This is one local synthetic run, excluding network and process startup; real catalogs and share storage will differ. Reproduce with `npm run bench:manapool-restart -- 100000`.

## Raw card dumps (2026-12-15)

A disposable Windows SQLite database held 100,000 sales for one card. Direct reading and JSON encoding took 424.81 ms and delayed a zero-delay timer by 425.01 ms. A warm dedicated worker took 507.66 ms, while the timer ran after 0.78 ms. Both produced 19,378,013 bytes; worker startup took 152.96 ms. This is one synthetic run without HTTP or network transfer. Reproduce with `npm run bench:card-dump -- 100000`.

## Linux and Windows pooled search comparison (2026-12-15)

[Backend CI run 49431713275](https://github.com/Bugz000/MTGDB/actions/runs/49431713275) passed on Node 22, 24 and 26 at commit 6b88a26. The Linux search command used 30,000 cards, 1,000 point reads and an eight-search burst on Node 22 and 24. The Windows values below are from the earlier local matrix in this file.

| Runtime | Windows in process → 4 workers | Linux in process → 4 workers |
|---|---:|---:|
| Node 22 | 65.72 → 41.97 ms | 28.95 → 20.84 ms |
| Node 24 | 69.00 → 46.55 ms | 28.45 → 17.86 ms |

Linux timer lag fell from 27.97 to 2.88 ms on Node 22 and 27.48 to 1.49 ms on Node 24. Linux Node 26's later synthetic step used a 14-search burst (50.24 → 26.93 ms), so it is not directly comparable with the eight-search Windows result. The machines, Node patch versions and source revisions differ; these are separate samples, not a controlled operating-system comparison.

The run predates the card-tag CI step in the current workflow. Compare those results after the next push.

## HTTP soak (2026-12-15)

A Windows Node 22.23.5 baseline ran for 600 seconds with 30,000 synthetic cards, eight HTTP clients and a separate SQLite writer. It completed 41,414 requests (69.01/s) and 29,750 writes. Search, card and health requests had no errors; 776 of 2,068 dump requests returned 503 under the original two-request queue limit. Peak server RSS was 214,343,680 bytes. Search p50/p95 was 17.81/44.50 ms; card p50/p95 was 5.78/10.92 ms.

The dump queue now allows 16 outstanding requests. A regression test exercises 12 concurrent dumps. Reproduce the soak with `npm run bench:http-soak -- 600 30000 8`. The workload uses local synthetic data and excludes network imports.

With the 16-request dump queue, a second 600-second run completed 41,232 requests (68.70/s), including 2,061 dumps, with zero errors. SQLite quick_check passed with 30,000 cards and 59,750 sales after 29,750 writes. Peak RSS was 218,062,848 bytes. Search p50/p95 was 18.84/49.11 ms; card p50/p95 was 5.62/12.36 ms. This run predates the card detail worker change. A later 600-second run with detail workers completed 42,220 requests (70.36/s) with zero errors and a successful quick_check. Search p50/p95 was 13.83/36.89 ms; card p50/p95 was 4.17/8.44 ms. Peak server RSS was 250,208,256 bytes. These runs have different machine load and are not a controlled speed comparison.

## Card detail worker (2026-12-15)

On Windows Node 22.23.5, a 32-request burst with 500 sales per card produced identical responses totaling 1,680,076 bytes in the direct and worker paths. Median of five alternating rounds: direct 47.37 ms elapsed / 47.45 ms timer delay; two workers 30.33 ms elapsed / 0.57 ms timer delay. Worker startup took 170.44 ms on demand. This synthetic local benchmark excludes HTTP transfer. Reproduce with `npm run bench:card-details -- 500 5`.

## Image audit reads (2026-12-15)

On Windows Node 22.23.5, a 100,000-row synthetic image cache returned 5,000 ordered candidates. Across three rounds the direct read took 113.17 ms with 113.26 ms timer delay; the worker took 153.65 ms with 1.92 ms timer delay. Worker startup took 151.19 ms. File deletion was not included. Reproduce with `npm run bench:image-audit -- 100000 3`.

## Image write contention (2026-12-15)

On Windows Node 22.23.5, a separate SQLite connection held a write transaction for 250 ms. A direct image hit update took 311.08 ms and delayed the HTTP timer by 314.34 ms. The image write worker took 285.89 ms while the timer ran after 0.80 ms. This is one synthetic lock contention run. Reproduce with `npm run bench:image-write-contention`.

## Cached images in the HTTP soak (2026-12-15)

A 10 second smoke run with 10,000 cards and 4 clients served 16 cached images, persisted all 16 hits, and reported no HTTP errors. SQLite quick_check passed. This workload adds image requests to the earlier soak, so rates are not directly comparable. The hour long run is recorded separately when complete.

## Deep repair event loop (2026-12-15)

Windows Node 22.23.5, 100,000 synthetic cards and 20,000 image rows referencing one existing file, three rounds. Direct repair took 8,787–9,152 ms and delayed the timer by 8,787–9,152 ms. The worker took 8,570–8,784 ms with timer delays of 0.26–2.83 ms. The scan includes synchronous filesystem checks; the HTTP soak was running concurrently. Reproduce with npm run bench:deep-repair -- 100000 20000 3.

## Bounded image reconciliation (2026-12-15)

With 100,000 cards and 20,000 cached image rows, the new worker completed in 1,223–1,600 ms across three rounds. The legacy sequential filesystem checks took 8,193–8,771 ms. Worker timer delays were 0.25–7.89 ms. Windows Node 22.23.5, one shared fixture image, concurrent HTTP soak. Real storage latency and file distribution can change the result.

## Cancellable card dump (2026-12-15)

With 100,000 sales, the direct read and encoding took 431.97 ms, the worker took 569.24 ms, and the cancellable worker took 610.74 ms. All returned 19,378,013 bytes. An abort scheduled after 5 ms returned in 6.33 ms. Windows Node 22.23.5; concurrent HTTP soak. Reproduce with npm run bench:card-dump -- 100000.

## Incremental live log reads (2026-12-15)

With a full 2,000-entry ring, 10,000 empty polls took 59.01 ms using a full scan and 3.72 ms using the cursor offset. Windows Node 22.23.5, one synthetic run during HTTP soaks. Reproduce with npm run bench:log-ring (or node bench/log-ring.js).

## Populated HTTP startup (2026-12-15)

Windows Node 22.23.5, 100,000 synthetic cards and 5,600,000 sales in the production schema. The 1,388,957,696-byte database took 112.84 seconds to seed. Three fresh worker processes reached searchable HTTP readiness in 875.24, 891.45 and 894.04 ms. First card detail took 190.01–201.57 ms, first broad search 171.02–175.05 ms, and warm detail p50 4.08–5.05 ms. The OS cache was not flushed; source endpoints returned local 503s, and supervisor process startup was excluded. This is not a measurement of a full live import. Reproduce with npm run bench:http-startup -- 100000 5600000 3.

## Hour long image and write soak (2026-12-15)

A 3,600-second Windows Node 22.23.5 run on an earlier backend revision used 100,000 synthetic cards, eight HTTP clients, cached images and a separate SQLite writer. It completed 197,364 requests with zero errors and 178,450 writes. SQLite quick_check passed; 9,865 image hits persisted and the final sales count was 278,450. Peak RSS was 320,602,112 bytes. Search p50/p95 was 98.49/159.19 ms; card 8.57/15.38 ms; dump 7.17/13.98 ms; image 13.02/25.19 ms; health 6.35/12.64 ms. Other verification ran concurrently, so these are not isolated throughput measurements.

## Instrumented soak diagnostic (2026-12-15)

A 180-second Windows Node 22.23.5 run with 100,000 synthetic cards and eight clients completed 11,332 requests with zero errors and 8,900 writes. SQLite quick_check passed. Search p50/p95 was 38.55/93.77 ms. The soak now logs its first five failures per endpoint immediately and requests graceful service shutdown. Longer concurrent runs are recorded separately.

## 32-client HTTP stress (2026-12-15)

A 180-second run with 100,000 synthetic cards and a concurrent writer completed 44,091 requests at 244.8 requests/s. Search p50/p95 was 42.17/102.11 ms; card detail was 9.74/29.92 ms. SQLite quick_check passed and all 2,205 image hits persisted. Forty of 2,203 raw dump requests received a retryable 503 from the 16-item queue; other endpoints had no errors. The bounded dump queue was increased to 64 for the follow-up run. This is synthetic load, and concurrent benchmarks shared the host.

## One-hour soak and dump backlog follow-up (2026-12-15)

The one-hour, 8-client run on 100,000 synthetic cards completed 199,164 requests with 16 card-detail timeouts (10 seconds each) clustered in one interval. Search, dumps, images and health had no errors. Search p50/p95 was 88.40/151.22 ms and card detail 7.17/10.68 ms. The writer committed 176,600 sales, all 9,955 image hits persisted, and SQLite quick_check passed. Peak RSS was 316,440,576 bytes. The run shared the host with other verification work; the cause of the timeouts was not established.

After increasing the single dump worker’s bounded backlog from 16 to 64, the 180-second, 32-client follow-up completed 44,404 requests at 246.55 requests/s with zero errors, including 2,233 dumps. Search p50/p95 was 39.47/99.27 ms and card detail 9.15/27.65 ms. SQLite quick_check passed, 2,235 image hits persisted and the writer committed 8,850 sales. This run preceded the detail worker watchdog.

## Supervised startup with 5.6 million sales (2026-12-15)

On Windows, Node 22.23.5, the disposable database contained 100,000 cards and 5,600,000 sales (1,388,957,696 bytes). Seeding took 123.19 seconds. Three fresh supervisor and service starts reached health in 1,042.52 / 903.05 / 901.34 ms and search readiness in 1,042.53 / 1,018.22 / 988.63 ms. First card detail took 187–194 ms, first search 168–173 ms, and warm detail p50 4.16–4.60 ms. The OS file cache was not flushed, other benchmarks shared the host, and source requests returned local 503 responses. This measures startup with a populated database, not a full initial import. Reproduce with npm run bench:http-startup -- 100000 5600000 3 --supervised.

## Fifteen-minute watchdog soak (2026-12-15)

With 100,000 synthetic cards and 16 clients, the watchdog revision completed 101,317 requests at 112.55 requests/s with zero errors. Search p50/p95 was 95.98/155.64 ms and card detail 12.11/25.83 ms. SQLite quick_check passed; 44,500 sales were written and all 5,060 image hits persisted. Peak server RSS was 307,601,408 bytes. This run preceded the supervisor IPC change and shared the host with other benchmarks.

## Twenty- and forty-minute soak follow-ups (2026-12-15)

The 20-minute run used 100,000 synthetic cards and 16 clients on the backlog revision before the detail watchdog. It completed 135,528 requests at 112.93 requests/s with zero errors. Search p50/p95 was 90.56/152.48 ms and card detail 10.53/19.13 ms. SQLite quick_check passed; 59,400 sales were written and all 6,780 image hits persisted. Peak server RSS was 317,546,496 bytes.

An older 40-minute revision, with eight clients, completed 134,036 requests with 16 card-detail timeouts and no other endpoint errors. SQLite quick_check passed, 117,050 sales were written and 6,705 image hits persisted. This run overlapped other verification on the same host. The cause of the timeouts remains unconfirmed; the later watchdog run is reported separately.

## Supervised HTTP integration load (2026-12-15)

A disposable copy of the HTTP soak harness started the normal supervisor for 180 seconds with 100,000 synthetic cards and 16 clients. It completed 22,016 requests at 122.25 requests/s with zero errors. Search p50/p95 was 44.38/99.20 ms and card detail 8.56/20.63 ms. SQLite quick_check passed, 8,900 sales were written, and all 1,098 image hits persisted. The supervisor does not forward worker heartbeats to the harness, so RSS was unavailable.

## Card document stores and live import (2026-12-15)

A local Windows run with 10,000 synthetic rows and 30,000 warm reads measured SQLite at 25,801 reads/s (p50 0.0314 ms, p95 0.0554 ms) and LMDB at 6,744 reads/s (p50 0.1228 ms, p95 0.2704 ms). Both paths include SQLite read transactions and LMDB includes revision checks. Search and related records remain in SQLite. Reproduce with npm run bench:card-store -- 10000 30000.

During a live ManaPool import, eight concurrent clients completed 120 searches, 120 card details and 80 cached images with HTTP 200. Search p50/p95 was 29.5/77.3 ms, detail 18.1/302.3 ms and image 23.0/48.2 ms. This short run does not establish sustained load performance.

## Production card rows and concurrent writes (2026-12-15)

A disposable copy of 100,000 real card rows was measured on Windows with 15,000 point reads per path. SQLite idle p50/p95 was 0.1580/0.2373 ms at 5,986 reads/s. LMDB was 0.2116/0.3051 ms at 4,460 reads/s. With a separate writer updating 50 rows every 10 ms, SQLite measured 0.1800/0.2900 ms at 5,208 reads/s and LMDB 0.1963/0.3464 ms at 4,674 reads/s. Both paths had revision tracking enabled. The source was opened read-only and search and related records were excluded. Results are a short single run.

Reproduce with npm run bench:production-stores -- <source-db> 100000 15000. The benchmark needs temporary disk space for a copy and LMDB data.

## Live HTTP after hydration (2026-12-15)

With all sources synced, eight concurrent clients completed 200 searches, 200 card details and 120 cached images with HTTP 200. Search p50/p95 was 27.5/47.8 ms, detail 14.1/19.8 ms and image 20.5/41.2 ms. This was a short local run.

## Ten-minute mixed HTTP soak (2026-12-15)

The updated code ran with 100,000 synthetic cards and 16 clients for 600 seconds. It completed 72,876 requests at 121.43 requests/s with zero errors. Search p50/p95 was 73.29/135.26 ms, card detail 6.95/12.97 ms, dump 5.38/10.19 ms, and cached image 14.52/24.93 ms. The writer inserted 29,700 sales, all 3,649 image hits persisted, and SQLite quick_check returned ok. Peak RSS was 309,067,776 bytes. This isolated run used a synthetic database.

## Conditional FTS updates (2026-12-15)

On Windows Node 22.14.0, three alternating runs updated 50,000 synthetic cards in fresh local WAL databases. Each update changed the price and assigned the indexed fields their existing values. The legacy trigger took 7,437–7,806 ms (median 7,556 ms), versus 497–558 ms (median 505 ms) for the conditional trigger. WAL file sizes after the update were 7,061,712 and 2,846,952 bytes respectively. Both variants passed FTS integrity checks. This measures unchanged text updates only; edits to indexed text still require reindexing. Reproduce with `node bench/fts-update-trigger.js 50000 3`.

## Card lifecycle profiling and initial index builds (2026-12-15)

A 20,000-card sample was selected every fifth record from the retained Scryfall archive. Windows Node 22.14.0, local SQLite, three alternating write runs. The input read includes gzip and line splitting. Parse and mapping were timed separately.

| Stage | µs per card |
| --- | ---: |
| Read, gunzip and split | 83.06 |
| JSON parse | 53.31 |
| Map, reusing raw JSON | 65.48 |
| Derive tags | 5.31 |
| Card writes with secondary indexes, no FTS | 388.41 |
| Estimated incremental FTS cost | 119.21 |
| Tag writes after cards | 72.63 |
| Combined card, FTS and tag writes | 663.38 |
| Checkpoint after combined writes | 0.26 |

Independent stage timings are not strictly additive. FTS cost is the difference between two separate runs. A 60,000-card consecutive sample then compared total writes, including any deferred index builds. Median normal writes took 39.57 s, batch-sorted writes 41.52 s, and deferred secondary indexes plus FTS 33.54 s. The last strategy was about 15% faster than normal in this run. Each run checked card and tag counts and FTS integrity. Deferral is limited to empty card tables and has durable recovery markers. Existing databases retain their indexes.

Reproduce with `node bench/card-lifecycle.js <default-cards.jsonl.gz> 20000 5 3`. For the targeted comparison set `MTG_PROFILE_MODES=combined,sorted,deferred-both` and use `60000 1 3`. Network time and concurrent HTTP traffic are excluded.

## ManaPool lifecycle profiling (2026-12-15)

A retained raw archive contained 111,821 entries. Sampling every twentieth entry yielded 5,000 entries and 149,346 sales. The full gzip/JSONStream read took 135.8 s, or 1,214 µs per source entry. Normalization took 619 µs per sampled entry or 20.71 µs per sale. SQLite indexes and transactional outbox writes took 64.62 µs per sale, ledger serialization, append and outbox removal 7.74 µs per sale, and checkpoint 0.22 µs per sale. The write and ledger stages were measured separately; production overlaps them. All sale and ledger counts matched. These are one-run measurements on a local copy.

Reproduce with `node bench/manapool-lifecycle.js <singles.json.gz> 5000 20`.

## MTGJSON lifecycle and streaming parser (2026-12-15)

On Windows Node 22.14.0, the retained AllPrintings archive contained 116,147 cards. Three alternating runs verified identical card counts and UUID order. The old JSONStream parser took a median 46.32 s (398.83 µs/card), versus 26.17 s (225.35 µs/card) for the bounded per-set native JSON parser, a 43.5% reduction. The scanner holds one set at a time and limits individual members to 128 Mi characters. Reproduce with `node bench/mtgjson-stream.js <AllPrintings.json.gz> 3`.

A sample of 8,000 real MTGJSON cards matched to 8,000 Scryfall rows measured mapping at 117–135 µs/card and bounded raw serialization at 97–129 µs/card. Three alternating SQLite runs measured the full upsert at 446.02 µs/card and a guarded upsert at 422.42 µs/card, a 5.3% reduction. The guard omitted unchanged name, rarity and CMC index updates and fell back for 15 cards. All card rows and FTS integrity matched. Removing the UUID index did not improve the earlier test. An attempted narrow update fell back on all 8,000 cards because the sources use different set-code casing, so it was discarded.

Reproduce with `node bench/mtgjson-lifecycle.js <AllPrintings.json.gz> <default-cards.jsonl.gz> 8000 10 3`. Seed preparation is excluded from write timings. These are local archive and disposable SQLite measurements, with no network or concurrent traffic.

## Search count invalidation under background writes (2026-12-15)

On 100,000 synthetic cards, 48 warm searches per mode with image and sale writes between rounds measured SQL p50/p95 of 35.683/68.470 ms using data_version invalidation and 0.917/26.947 ms using transactional search revisions. With price updates every fourth round, the corresponding figures were 26.944/58.366 ms and 0.870/22.213 ms. Pages are always read from the current snapshot. Card predicate and tag changes invalidate counts, while price-only and raw-data changes retain them.

Three alternating 50,000-card write runs measured median inserts at 6,364 ms without revisions and 6,573 ms with revisions, and updates at 4,280 ms and 4,488 ms. The revision triggers add roughly 3–5% in this synthetic workload. Reproduce with `node bench/search-invalidation.js 100000 12` and `node bench/search-revision-writes.js 50000 3`. These measurements exclude HTTP and worker dispatch.

## HTTP read stages and FTS plans (2026-12-15)

On 100,000 synthetic cards, 20 warm samples measured a 27.37 ms median count and 1.03 ms page for t:creature, and a 16.30 ms count and 21.84 ms page for o:flying. Encoding 175 rows took about 0.5–0.6 ms. A 500-sale detail measured 0.11 ms card lookup, 0.03 ms JSON parsing, 0.95 ms sales lookup, 1.36 ms total read and 0.49 ms encoding. Worker round trip was 2.83 ms. A 256 KiB cached image measured 0.04 ms SQL lookup, 0.27 ms stat and 6.86 ms HTTP over loopback. These stages overlap and are synthetic.

At 300,000 cards, a 20%-match FTS query took 43.23 ms to count through cards and 5.55 ms directly through FTS. Its first page took 54.54 ms in the default plan and 21.10 ms with name-index ordering. At 0.1% selectivity, forcing the index was slower, 28.13 ms versus 1.85 ms. The production planner uses the index only for simple ascending-name FTS searches with at least 5% of cards matching. It counts directly through FTS only for a single positive predicate. Both page plans use rowid to break name ties.

Reproduce with `node bench/http-read-lifecycle.js 100000 20`, `node bench/search-index-order.js 300000 5` and `node bench/search-page-plans.js 100000 12`. The plan benchmark verifies equal rows and counts.

## Browser image freshness (2026-12-15)

A Chromium benchmark loaded 32 local 256 KiB JPEG responses twice in a shared browser context. With max-age=0, the second visit made 32 conditional requests, all returning 304. With the production one-hour freshness policy, it made zero image requests. Across three runs, median repeat navigation was 85.09 ms and 77.07 ms respectively. Local loopback timings vary. The change also reduces server-side hit counting during the freshness period. Generic back placeholders remain revalidatable.

Reproduce with `node bench/image-browser-cache.js 32 3`. HTTP integration tests cover ETag revalidation after freshness expires.

## Paged card sales (2026-12-15)

On 100,000 synthetic cards with 500 sales per sampled card, 30 warm rounds measured 2.389 ms p50 for the full detail worker round trip and 1.023 ms for the first 50 sales. Read plus encode fell from 2.204 to 0.767 ms and the response from 57,200 to 12,351 bytes. The legacy unpaged API remains available. Reproduce with npm run bench:http-read -- 100000 30. Timings include local worker transfer and are machine-specific.

## Native ManaPool JSON framing (2026-12-15)

A read-only comparison on the retained gzip archive scanned 111,821 entries. JSONStream took 169.28 seconds (1,513.86 µs/entry) and native member framing took 78.54 seconds (702.37 µs/entry), a 2.15× improvement in one alternating-order pair. Both produced the same SHA-256 over serialized entries. Timings include gzip, I/O, serialization and hashing and exclude database writes. Reproduce with npm run bench:manapool-stream -- <singles.json.gz> 1.

## String-skipping JSON framing (2026-12-15)

The native scanner now skips complete quoted strings in the regex engine and limits chunks to 65,536 characters. On the same retained archive, a single read-only digest run took 58.54 seconds versus 78.54 seconds for the preceding native scanner, or 523.55 versus 702.37 µs/entry. Both matched the legacy SHA-256. This includes gzip, I/O, serialization and hashing. Long escaped strings and split boundaries are covered by tests.

## Initial card-tag index deferral (2026-12-15)

On 30,000 sampled real Scryfall cards, two alternating write runs measured 10.39/9.95 seconds with the tag index maintained and 9.59/9.66 seconds with it built afterward. The reported upper medians were 346.48 and 322.04 µs/card, including index and FTS builds. Initial imports now defer the tag index under the existing recovery marker. Reproduce with MTG_PROFILE_MODES=deferred-both,deferred-tags node bench/card-lifecycle.js <default-cards.jsonl.gz> 30000 3 2.

## Compact ManaPool catalog parsing (2026-12-15)

The production compact parser processed 111,821 entries in 37.07 seconds (331.52 µs/entry), compared with 58.54 seconds for string-skipping framing and 169.28 seconds for JSONStream. All three runs produced the same SHA-256. These are single runs of the 202 MB compressed archive, including I/O, gzip and hashing, without database writes. The compact path validates candidate boundaries with JSON.parse and falls back to the general scanner for other shapes or large records. Reproduce with MTG_STREAM_MODES=legacy,native,compact npm run bench:manapool-stream -- <singles.json.gz> 1.

A separate three-run tag-table layout experiment measured 354.77 µs/card with rowid and 337.46 µs/card with WITHOUT ROWID, including index and FTS builds. The roughly 5% gain did not justify a migration of existing databases. Reproduce with MTG_PROFILE_MODES=deferred-tags,deferred-tags-wor node bench/card-lifecycle.js <default-cards.jsonl.gz> 30000 3 3.

## Batched Scryfall metadata tags (2026-12-15)

Three alternating 30,000-card real-data runs measured 350.97 µs/card for individual tag inserts and 320.51 µs/card for multi-row tag inserts, including index and FTS builds. A separate two-run experiment verified identical card and tag digests across baseline, batched, positional and insert-only strategies. Production batches up to 256 tag rows per statement inside the card transaction. Reproduce with MTG_PROFILE_MODES=deferred-tags,deferred-tags-batched node bench/card-lifecycle.js <default-cards.jsonl.gz> 30000 3 3.

## Positional Scryfall bindings (2026-12-15)

Three alternating 30,000-card real-data runs measured 321.52 µs/card for named bindings and 302.03 µs/card for positional bindings with batched tags, including index and FTS builds. The production importer now uses positional bindings derived from the same SQL column list. Reproduce with MTG_PROFILE_MODES=deferred-tags-batched,deferred-tags-batched-positional node bench/card-lifecycle.js <default-cards.jsonl.gz> 30000 3 3.

## Multi-row Scryfall upserts (2026-12-15)

Three alternating real-card runs of the production writer measured 304.34 µs/card for positional single-row writes and 295.99 µs/card for groups of eight, including index and FTS builds. An isolated 8-versus-16-row experiment found similar performance, so production uses eight. Tests compare conflict results and verify rollback on failed batches. Reproduce with MTG_PROFILE_MODES=deferred-tags-batched-positional,deferred-tags-batched-multi8 node bench/card-lifecycle.js <default-cards.jsonl.gz> 30000 3 3.

The consolidated per-stage measurements are in bench/lifecycle-scorecard.md. Source lifecycle benchmarks use the current production parsers.

## Compact MTGJSON framing (2026-12-15)

A full 116,147-card archive comparison with identical SHA-256 validation measured 298.87 µs/card for general framing and 232.52 µs/card for compact framing, including I/O and gzip. Both produced the same digest. Reproduce with `npm run bench:mtgjson-stream -- <AllPrintings.json.gz> 1`. Other JSON shapes and explicit member limits use the general scanner.

## Batched MTGJSON writes (2026-12-15)

Three alternating runs over 8,000 real cards measured 469.02 µs/card for full upserts, 454.40 for single guarded upserts and 444.09 for guarded 32-row batches. All strategies produced identical rows and passed FTS integrity checks. The update-first experiment measured 450.15 µs/card against 454.40 for guarded writes and did not justify replacing them. Reproduce with `npm run bench:mtgjson-lifecycle -- <AllPrintings.json.gz> <default-cards.jsonl.gz> 8000 10 3`.

## Parsed card serialization (2026-12-15)

Five alternating runs on 8,000 real MTGJSON cards measured median bounded serialization at 113.62 µs/card for the general serializer and 102.74 µs/card for the parsed fast path. All output strings matched. The fast path uses a conservative bound and falls back to exact accounting near the limit. Reproduce with `npm run bench:mtgjson-serialization -- <AllPrintings.json.gz> 8000 10`.

## Batched ManaPool sales (2026-12-15)

Three alternating runs over 60,532 real sales measured median indexed writes and outbox serialization at 58.52 µs/sale for single inserts and 50.18 for 64-row batches. With sales indexes deferred, the medians were 45.97 and 39.06 µs/sale. All sales and outbox digests matched. Index construction and ledger append are excluded. Reproduce with `npm run bench:manapool-batch -- <singles.json.gz> 2000 40 3`.

## ManaPool normalization (2026-12-15)

Three alternating real-data runs measured 16.70 µs/sale for the original normalizer and 15.30 for parsed serialization plus a shared hash prefix, over 5,000 entries and 150,100 sales. All normalized fields matched after excluding ingestion timestamps. A separate five-round test found no benefit from timestamp caching or reusing fallback snapshot serialization. The production lifecycle benchmark measured 17.15 µs/sale on a slightly different 5,000-entry sample.

## Fresh SQLite page size and bulk HTTP load (2026-12-15)

On 30,000 real Scryfall cards, three runs measured 284.38 µs/card at 4 KiB and 236.81 at 16 KiB, including deferred index and FTS builds. A 75,391-sale sample also benefited from 16 KiB pages. WITHOUT ROWID increased write time and database size in that sample.

Four 30-second bulk-ingest HTTP runs used 30,000 synthetic cards and 32 clients. At 4 KiB, search p95 was 45.42 and 43.66 ms with 243,000 and 244,000 writes. At 16 KiB it was 34.32 and 34.82 ms with 278,000 and 277,000 writes. All runs had zero errors and passed quick_check. The worker uses production sales batching and the transactional outbox. Reproduce with `MTG_SOAK_WRITER=bulk` and `MTG_SOAK_PAGE_SIZE=4096` or `16384` in the environment before running `npm run bench:http-soak -- 30 30000 32`. The card, HTTP read and sales-batch benchmarks accept `MTG_BENCH_PAGE_SIZE`.

## Revision-aware import measurements (2026-12-15)

Lifecycle and full-import benchmarks now install production search revision triggers. Fresh full-import and MTGJSON benchmark databases also use the configured benchmark page size. Three 30,000-card runs measured Scryfall writes and index builds at 277.60, 251.75 and 231.34 µs/card for 8, 16 and 32 KiB pages respectively. Four 30-second HTTP soaks with 32 clients measured search p95 at 33.67 and 34.62 ms with 16 KiB, and 41.20 and 33.14 ms with 32 KiB. The 16 KiB setting remains the default because the larger pages did not improve concurrent sales throughput or consistently improve serving latency. All soaks had zero errors and passed quick_check.

Coalescing tag revision changes within each card batch measured 259.34 µs/card versus 257.14 for the existing triggers in a separate three-run comparison. Sorting MTGJSON updates by rowid did not improve the 521.87 µs/card original-order median. Neither change was adopted. A separate three-run ID sort of sales also slowed indexed writes from 44.00 to 47.05 µs/sale.

## Late relevance-page loading (2026-12-15)

Nine alternating page-query runs on 30,000 real cards measured first-page medians of 9.35 → 7.09 ms for flying, 10.99 → 8.85 ms for counter, 10.07 → 7.82 ms for draw, and 38.90 → 36.53 ms for creature. The second page of flying improved from 12.48 to 8.96 ms. A rare two-word query was unchanged. Both plans returned identical ordered rows. Counts and HTTP overhead are excluded. Production uses late loading for relevance-ordered print searches with at least 1,000 matches, with rowid as a deterministic tie breaker. Reproduce with `node bench/search-late-pages.js <default-cards.jsonl.gz> 30000 4 9`.

A separate 30,000-card FTS prefix-index probe found no consistent query improvement. Prefixes 4/5/6 increased rebuild time from 353 ms to 1,028 ms and database size from 265 MB to 272 MB. The existing FTS index remains unchanged.

## Flat parsed JSON containers (2026-12-15)

Five alternating runs over 8,000 real MTGJSON cards measured bounded serialization at 87.93 µs/card before and 78.90 µs/card after. All output strings matched. An additional 32,000 comparisons at four limits matched the previous implementation. The fast path conservatively bounds flat arrays and objects, and uses exact serialization for complex or near-limit values.

## Case-insensitive set index (2026-12-15)

A 120,000-card synthetic database showed that set searches used a covering-index scan because the query required NOCASE and the index used binary collation. Replacing the index reduced count-plus-page median time from 16.02 to 2.32 ms for a matching set and from 49.74 to 0.12 ms for a missing set. Results matched. Existing databases migrate the index in one transaction on their next boot. Reproduce with `node bench/search-set-index.js`.

## Tag and release-year search plans (2026-12-15)

On 120,000 synthetic cards with 480,000 metadata tags, five alternating count-plus-page runs reduced missing-tag search from 998.98 to 231.15 ms, rare-tag search from 606.45 to 252.14 ms, and missing art-tag search from 210.91 to 60.56 ms. Broad tag queries were nearly unchanged. The set-based plans preserve null and negation behavior. A release-year range used the existing date index and reduced the same workload from 18.33 to 3.91 ms. Reproduce with `node bench/search-predicate-plans.js`.

## Larger Scryfall insert groups (2026-12-15)

Three alternating runs over 30,000 real cards measured 263.33 µs/card for eight-row statements and 246.78 for sixteen-row statements, including index and FTS builds and production revision triggers. The existing 2,500-card transaction size is unchanged. Reproduce with MTG_PROFILE_MODES=deferred-tags-batched-multi8,deferred-tags-batched-multi16 and node bench/card-lifecycle.js <default-cards.jsonl.gz> 30000 4 3.

## Illustration lookup index (2026-12-15)

On 120,000 synthetic cards, a full illustration index reduced rare-art count plus page from 72.68 to 27.64 ms and missing-art from 62.40 to 28.42 ms. Index construction took 92.94 ms. A partial index excludes null illustration IDs. On 8,000 real-card refreshes, median write time was 131.31 µs/card without the index, 140.89 with the full index, and 137.62 with the partial index. Initial build time was within noise. The partial index trades some refresh cost for faster art lookups. Reproduce with node bench/search-illustration-index.js.

The committed partial-index benchmark measured rare art at 68.85 to 27.64 ms, missing art at 59.07 to 28.53 ms and broad art at 399.45 to 449.05 ms. Broad matches can cost more with the index.

Separate MTGJSON experiments found no benefit from wider update guards, staging tables, split raw payloads or a mapping/writer pipeline. The best guarded variant measured 524.59 µs/card versus 520.27 for baseline. Split payloads measured 551.38–563.08 versus 522.09. Worker pipeline batches measured 760.08–942.77 versus 632.36 µs/card, excluding worker startup. All comparisons matched card digests and FTS integrity.

## Repeated search pages (2026-12-15)

The implemented page cache was tested over 120,000 synthetic cards with nine alternating warm runs. Tag searches measured 86.02–243.15 ms without page caching and 0.72–0.88 ms with it. Missing tags measured 0.098 ms cached. Art searches measured about 16.3 ms without and 0.86 ms or less with caching. Prices are reread in the same snapshot, and price-ordered searches bypass the cache. The default retains only pages taking at least 5 ms, up to 32 pages and 8 MiB per worker. The benchmark forces retention to compare all queries. Reproduce with node bench/search-page-cache.js.

## Cold metadata tag lookup (2026-12-15)

On 30,000 real Scryfall cards with 119,796 metadata tags and 758 distinct values, five alternating count-plus-page runs reduced flying from 53.13 to 16.61 ms, rare from 45.56 to 4.43 ms, and missing from 43.20 to 4.51 ms. The keyword query rose from 80.66 to 84.37 ms. Short and wildcard terms retain the scan plan. A bounded 2,048-value index walk falls back to the scan for high-cardinality data. Reproduce with node bench/search-tag-lookup.js <default-cards.jsonl.gz>.

## Unique search filter reuse (2026-12-15)

The unique-card and unique-art window already filters its input. Removing the duplicate outer filter reduced count-plus-page time on 120,000 synthetic cards from 658.18 to 444.54 ms for flying unique cards and 1428.12 to 1071.13 ms for haste unique art. Unfiltered unique searches were similar. Reproduce with node bench/search-unique-plans.js.

## Unique partition indexes (2026-12-15)

Two expression indexes matching the unique-card and unique-art window partitions and ordering reduced unfiltered count plus page from 817.00 to 525.47 ms and 900.14 to 575.31 ms respectively on 120,000 synthetic cards. Building both indexes took 503 ms locally. A separate 8,000-real-card Scryfall refresh measured 122.48 to 126.27 µs/card with both indexes. Selective year and tag queries did not improve consistently. Reproduce the read comparison with node bench/search-unique-index.js.

A grouped MAX alternative with a binary ordering key measured only 734.98 to 709.93 ms for unique cards and 859.95 to 821.75 ms for unique art. A broad tag query slowed from 1052.61 to 1103.99 ms. The window implementation remains in use. The experimental comparison is in bench/search-unique-aggregate.js.

## MTGJSON UUID index ablation (2026-12-15)

Three alternating runs over 8,000 real cards measured the first MTGJSON write at 416.43 µs/card with the UUID index and 408.46 without it. A repeat write measured 64.99 and 60.82 µs/card respectively. The UUID is returned in card details but no API query filters by it. The unused index is removed in background maintenance on existing catalogs. All card digests and FTS integrity checks matched. Reproduce with node bench/mtgjson-uuid-index.js <AllPrintings.json.gz> <default-cards.jsonl.gz> 8000 10.

A separate compression trial reduced database size from 110.3 MB to 89.6 MB, but encoding plus writing increased from about 3.33 s to 4.47 s for 8,000 cards. Decoding also slowed raw reads. Narrow guarded updates and targeted FTS update triggers showed no consistent first-write improvement, so neither experiment was adopted.

## MTGJSON checkpoint scheduling (2026-12-15)

Three alternating runs on 8,000 real cards with 16 KiB pages measured 544.08 µs/card for automatic checkpoints and final truncation versus 438.25 µs/card with a 256 MiB checkpoint target and final checkpoint. The deferred write itself took 164.76 µs/card, followed by about 2.19 s of checkpoint work. WAL size reached 242.7 MB. All card digests and FTS integrity checks matched. Long-lived readers can delay WAL reuse beyond the target. Reproduce with node bench/mtgjson-wal.js <AllPrintings.json.gz> <default-cards.jsonl.gz> 8000 10.

Two 20-second HTTP soaks per mode with 32 clients and 2,500-card MTGJSON transactions measured 125,000–132,500 updates with default checkpoints and 172,500–177,500 with deferral. Search p95 was 98.23–106.65 ms and 95.49–97.74 ms respectively. All requests succeeded and quick_check passed. Set MTG_SOAK_WRITER=mtgjson before running node bench/http-soak.js 20 30000 32. Set MTG_SOAK_WAL_PAGES=1000 for the automatic comparison.

A page-size trial found 8 KiB faster for MTGJSON first writes, 363 versus 534 µs/card, but slower for Scryfall writes and index builds, 294.90 versus 264.10 µs/card. Concurrent search p95 also favored 16 KiB slightly. The 16 KiB default remains in place to prioritize Scryfall and HTTP serving.

## Scryfall initial checkpoint scheduling (2026-12-15)

Three alternating runs on 30,000 real cards measured 274.53 µs/card with automatic checkpoints and 266.73 µs/card with deferred checkpoints, including final checkpoint, index and FTS builds. The policy is used only for the initial empty-catalog build. Reproduce with MTG_PROFILE_WAL=1 and MTG_BENCH_PAGE_SIZE=16384 before running node bench/card-lifecycle.js <default-cards.jsonl.gz> 30000 4 3.

### Scryfall insert group size

Three alternating checkpoint-inclusive runs on 24,062 real cards measured 303.87 µs/card at 16 rows, 291.76 at 18, 289.68 at 24, and 292.98 at 32. The default is 18 rows, keeping 972 bound parameters below the portable 999 limit. Earlier 64 and 128 row trials showed no additional gain.

### MTGJSON bounded serialization

A five-run alternating 8,000-card comparison measured roughly 54 µs/card for the single-pass bounded parsed path versus 70 µs/card for the previous parsed path. The fast path checks a conservative size and depth bound before stringifying, with the original serializer as fallback. Real-card and randomized parity checks cover truncation and unusual keys.

Full MTGJSON row mapping on the same 8,000-card sample measured 76.14 → 60.45 µs/card (five-run medians). Every mapped field matched the legacy output except the expected timestamp.

### MTGJSON streaming UTF-8 decoding

On a 7,509-card, 33 MB real archive, five alternating runs measured about 107 µs/card with the existing decoder and 99 µs/card with streaming TextDecoder at 1 MiB chunks. Digests matched. A separate 100,000-case byte-sequence comparison matched StringDecoder, including malformed and split UTF-8.

Full 116,147-card archive, two alternating runs per mode, measured 156.60–161.33 µs/card with the legacy decoder and 146.82–147.62 µs/card with TextDecoder. All UUID digests matched.

## MTGJSON full-seed writes and stream chunk size (2026-12-15)

A disposable 120,307-card Scryfall seed was used to compare original MTGJSON record order with sorting each 2,496-row ingest group by Scryfall ID. A sample of 7,744 cards spread across all 116,147 records measured a median 1,306.58 µs/card in source order and 1,274.20 after sorting, including checkpoint time. Digests and FTS integrity matched. A second sample measured 1,328.77 and 1,326.20 µs/card, effectively a tie. Ordering remains unchanged. Reproduce with node bench/mtgjson-seeded-writes.js <AllPrintings.json.gz> <default-cards.jsonl.gz> 8000 15 3 32,40,48,52.

Alternating full-archive tests compared 1 MiB and 2 MiB gzip/input chunks. With the production MTGJSON mapper in the callback, medians were 218.41 and 212.92 µs/card across 116,147 cards, with matching mapped-ID digests. The parser default is now 2 MiB. A stream-only digest workload was nearly tied, showing that the gain comes from the read/decode stage. The benchmark script compares compact-decoder 1 MiB and 2 MiB modes directly.

A five-run 32-versus-40 confirmation measured 1,354.22 µs/card for 32-row statements and 1,373.16 for 40-row statements, including final checkpointing. The full-row digests matched. The earlier three-run matrix was noisy and favored 40, but the repeat comparison reversed that result. The production writer retains 32 rows per SQL statement. Reproduce with node bench/mtgjson-seeded-writes.js <AllPrintings.json.gz> <default-cards.jsonl.gz> 8000 15 5 32,40.

## ManaPool sale statement sizes (2026-12-15)

On the retained archive, five statement variants were compared over 60,532 sales with and without the sales indexes. Indexed medians were 61.14 µs/sale for single inserts, 51.34 for 64-row statements, 52.25 for 80, 51.16 for 88 and 51.08 for 90. The indexed digests and outbox matched. The 0.5% difference between 64 and 90 rows was within run variation, so the production default stays at 64. With indexes deferred, medians were 42.40 at 64 rows and 40.23 at 90, excluding index construction. Production keeps indexes active while serving. Reproduce with npm run bench:manapool-batch -- <singles.json.gz> 2000 40 3 64,80,88,90.

## Scryfall JSONL reader chunking (2026-12-15)

Two alternating comparisons used the 81,392,695-byte, 120,307-card Scryfall archive and the production card mapper and metadata-tag derivation. The committed readline path averaged 29.49 seconds (245.13 us/card). The chunked StringDecoder path averaged 26.03 seconds (216.39 us/card), an 11.7% reduction. Both runs matched processed, malformed, skipped-card and tag counts plus the mapping checksum. A raw-line SHA256 comparison also matched across every record. This stage excludes SQLite writes, indexes, FTS work and network download time.

## Scryfall database write-stage profiling (2026-12-15)

On 30,000 real Scryfall cards, a five-run upsert profile measured 252.40 µs/card for transactional card writes, 30.85 for index builds, 16.78 for FTS rebuild, and 300.13 total. Individual index build medians ranged from about 1.6 to 7.9 µs/card, with the card-tag tag index largest. Timings include each stage’s work and exclude network download.

A 2,500-card transaction remained the best tested size. A five-run paired comparison measured 300.27 µs/card at 2,500 cards and 308.50 at 5,000. A 10,000-card exploratory run was slower. An initial tag-width comparison printed the requested width but failed to pass it to the writer, so those measurements were excluded. After fixing the wiring, two three-run series on 30,000 real cards ran in opposite width orders. Totals at 256 rows were 326.94 and 299.15 µs/card, at 288 were 307.70 and 301.98, and at 333 were 310.21 and 316.26. The 288-row width was 5.9% faster than 256 in one order and 0.9% slower in the reverse order. The 333-row width was slower than 288 in both series. Keep the production width at 256. SQLite threads=4 increased total time from 299.57 to 323.95 µs/card. threads=8 was effectively tied at 301.69. An insert-only initial-build path measured 303.30 versus 300.13 for normal upserts and was removed. These results did not justify production changes.

Reproduce the stage profile with MTG_PROFILE_MODES=deferred-tags-batched-multi18 and node bench/card-lifecycle.js <default-cards.jsonl.gz> 30000 4 5. MTG_PROFILE_TAG_STATEMENT_SIZE, MTG_PROFILE_SQLITE_THREADS, and MTG_PROFILE_CARD_TRANSACTION_SIZE vary one setting at a time.
A separate three-run confirmation on the same 30,000-card archive measured 327.65 µs/card total: 272.16 for card writes, 36.50 for indexes, and 18.33 for FTS. This differs from the earlier paired baseline, so absolute timings vary across sessions; the parameter comparisons above were alternating tests and the production defaults remain unchanged.

## Scryfall legality serialization (2026-12-15)

A sampled CPU profile over 30,000 real cards and six mapper passes showed safeStringifyBounded as the largest mapper hotspot. Scryfall legalities are already parsed JSON objects, so mapping now uses the existing safe parsed-object serializer for that field. Its output is covered by existing bounded-serializer parity tests and an exact card-mapping assertion.

Two full-archive comparisons processed the same 120,307 cards. Average parse-only time was 13.340 seconds before and 13.310 after. Average parse, mapping, and tag-derivation time fell from 23.501 to 22.226 seconds. Subtracting parse-only work gives a mapper-plus-tag callback decrease from 84.47 to 74.12 µs/card, a 12.3% reduction. Full parse-plus-map elapsed time fell 5.4%. Both versions reported 478,965 tags and checksum 1,273,696, with zero malformed records or callback errors. This benchmark includes local archive reading and gzip and excludes SQLite writes and network.
## Scryfall metadata-tag table layout (2026-12-15)

Two opposite-order series each used three runs per layout on 30,000 cards, with 18-row card statements and 256-row tag statements. Rowid totals were 295.88 and 319.92 µs/card. WITHOUT ROWID measured 286.76 and 280.33 µs/card. Inserts improved in both orders, while total index time was comparable. The tag index itself was slower to build without rowid.

The read comparison used 30,000 real cards, 119,796 tags, 758 distinct values, and five alternating query runs per term. Results were mixed. WITHOUT ROWID improved frame, promo, and keyword searches by roughly 4–19% in the reversed-order series, while flying was similar. Rare and missing searches were 26% and 35% slower. Broad tag:a and tag:% searches were about 30% and 57% slower. Those wildcard scans can touch most of the tag index, whose entries are larger without rowid. The faster bulk writes do not justify regressing those search paths, so production retains the rowid table.

## Background writes under concurrent HTTP load

Measured on Windows with Node v22.14.0 and a fresh synthetic 100,000-card database per run. Each sample ran for 30 seconds with 32 concurrent clients. The request workload mixes search, detail, dump, cached image, and health calls. Every run had zero HTTP errors and passed SQLite quick_check.

| Background writer | Batch size and pause | Requests/s median | Search p50 / p95 ms | Card p50 / p95 ms | Writer rows per 30 seconds |
| --- | --- | ---: | ---: | ---: | ---: |
| Light writer | 50 rows each second | 284.08 | 10.08 / 22.63 | 7.21 / 18.87 | 1,450 |
| ManaPool sales and outbox | 1,000 sales, default pause | 241.41 | 58.23 / 82.87 | 7.08 / 24.22 | 281,000 |
| MTGJSON card updates | 2,500 cards, 25 ms default pause | 226.25 | 18.75 / 330.81 | 8.07 / 25.69 | 273,750 |
| MTGJSON card updates | 1,000 cards, 25 ms default pause | 216.20 | 23.38 / 373.22 | 7.43 / 26.76 | 217,000 |
| MTGJSON card updates | 500 cards, 25 ms default pause | 203.73 | 74.44 / 400.56 | 7.05 / 25.28 | 168,500 |
| MTGJSON card updates | 2,500 cards, 100 ms pause | 221.79 | 22.81 / 324.47 | 7.58 / 27.36 | 218,750 |
| MTGJSON card updates | 2,500 cards, 500 ms pause | 193.92 | 119.37 / 403.00 | 6.99 / 25.37 | 106,250 |

The light writer is a low-load comparison, not a zero-write baseline. The sustained synthetic MTGJSON writer produces a heavy repeated-update workload. Smaller batches lowered writer throughput without reducing search tail latency. A 100 ms pause had no meaningful effect, and 500 ms worsened search latency while reducing throughput. The production 2,500-row batch remains. The measurements did not justify adding an inter-batch pause to ingestion.

The repeated 2,500-row MTGJSON runs had search p95 ranges of 280.58–381.03 ms at the default pause, 317.52–331.41 ms with a 100 ms pause, and 397.68–408.31 ms with a 500 ms pause. The 1,000-row runs ranged from 364.01 to 382.42 ms, and 500-row runs from 392.16 to 408.96 ms. ManaPool search p95 ranged from 81.94 to 83.79 ms. The measurements are not a forecast of live latency during a one-time archive import. All run databases used temporary storage and were removed.

For example, on PowerShell the pacing experiment used MTG_SOAK_WRITER=mtgjson, MTG_SOAK_BATCH_SIZE=2500, and MTG_SOAK_WRITER_DELAY_MS=100 before running node bench/http-soak.js 30 100000 32.

## Larger MTGJSON transaction batches

Two 30-second synthetic HTTP soaks per setting used 100,000 cards and 32 clients. At 5,000 rows, median throughput was 234.32 requests/s and search p95 was 280.76 ms. At 10,000 rows, these were 249.98 requests/s and 236.02 ms. The earlier 2,500-row baseline was 226.25 requests/s and 330.81 ms. All runs had zero HTTP errors and passed SQLite quick_check.

Two real full-archive imports per setting used the newest complete AllPrintings archive discovered under configured storage. Each processed 116,166 records with zero skipped or malformed records, and produced matching 113,707-card and FTS counts. Median elapsed time was 61.24 seconds at 2,500 rows, 57.20 at 5,000, and 57.88 at 10,000. Peak process RSS medians were 777, 811, and 900 MiB respectively. The 10,000-row setting gives the best measured HTTP serving results and a modest import-time gain, with higher peak memory. MTGJSON_BATCH_SIZE can be lowered from 10,000 for memory-constrained deployments. These measurements use local disposable databases and do not predict every host or live workload.

The default batch is shared by production import and benchmark code. The batch-size regression test crosses the configured boundary and verifies two transactions. Reproduce the HTTP setting with MTGJSON_BATCH_SIZE=10000, MTG_SOAK_WRITER=mtgjson, and node bench/http-soak.js 30 100000 32. MTGJSON full-import benchmarks discover the newest usable archive dynamically under configured storage, prefer a compressed archive within the newest dated folder, and still accept explicit paths or live download mode.
