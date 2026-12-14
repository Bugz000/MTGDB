# SQLite performance baseline

Measured read-only against the existing local database on 2026-12-13 with Python 3.11 and SQLite. The database file was about 6.4 GB.

| Operation | Rows / samples | Baseline |
|---|---:|---:|
| cards primary-key lookup (SELECT *) | 500 | earlier baseline pass: p50 0.094 ms, p95 0.118 ms; mapped-share rerun: p50 1.371 ms, p95 2.522 ms, max 16.566 ms |
| COUNT(*) from cards | 120,367 | 173.8 ms (mapped-share rerun) |
| COUNT(*) from manapool_sales | 5,576,380 | 11,789 ms (mapped-share rerun) |
| COUNT(*) from image_cache | 795 | 1.47 ms (mapped-share rerun) |
| Count cards missing Scryfall data | indexed | 0.137 ms (mapped-share rerun) |

The card lookup plan uses the primary-key index (SEARCH cards USING INDEX sqlite_autoindex_cards_1). This does not support moving card lookups to NoSQL: point reads are already sub-millisecond. Repeated full-table counts and full-database snapshots are the measured costs to remove first.

Reproduce on a database with python bench/sqlite-baseline.py --db cache/cards.db. The script opens the database read-only and does not run the full-file integrity scan.
