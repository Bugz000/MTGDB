# SQLite performance baseline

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

Building the two retained indexes after replay took 2.490 s versus 4.918 s maintaining all three during replay (1.97x faster in this synthetic run). Card lookup p50/p95 stayed near baseline (0.0555/0.0689 ms versus 0.0523/0.0690 ms); the orphan audit plan remained the same and p50 was 94.8 ms versus 96.3 ms. These are local synthetic measurements; the full archived ledger and target-runtime replay are still pending.

Reproduce with `python bench/manapool-sales-indexes.py --rows 150000 --samples 3`. This is a storage/write benchmark, not a full 4.6 GB ledger replay: it excludes JSON parsing, row mapping, worker messaging, and the mapped-share I/O characteristics. Treat the measured factor as a hypothesis until the target-runtime CI run and a full local replay confirm it.