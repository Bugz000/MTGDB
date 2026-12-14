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
