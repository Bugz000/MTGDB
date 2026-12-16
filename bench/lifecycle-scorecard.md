# Card lifecycle scorecard

Measurements on Windows x64 with Node 22.14.0 and SQLite 3.54.1, using retained read-only source archives and disposable databases. Times are machine-specific. A source entry, a card printing and a sale are different units. Stage timings can overlap and should not be added blindly.

## Scryfall

| Stage | µs per card | Measurement |
| --- | ---: | --- |
| Read, gunzip and split lines | 80.33 | Per scanned record, earlier 10,000-card sample |
| Parse JSON | 57.75 | Per sampled record |
| Map card with raw JSON reuse | 66.19 | Per sampled record |
| Derive metadata tags | 5.96 | Per sampled record |
| Write cards and tags | 217.71 | 30,000 sampled cards, groups of eight, production revision triggers |
| Build indexes | 22.82 | Included in write total |
| Rebuild FTS | 11.21 | Included in write total |
| Write and index total | 251.75 | Median of three runs, 16 KiB pages |

A later full-archive comparison measured the mapper-plus-tag callback at 74.12 µs/card after the parsed-legality serializer change, down from 84.47 µs/card. This value is the parse-and-map minus parse-only delta over two runs and supersedes the earlier separate map/tag rows above. The write stage is the largest measured Scryfall stage. Write timings include production search revision triggers and use 16 KiB pages. Earlier input and mapping figures came from a different run. The benchmark now installs the same revision triggers as production.

## ManaPool

| Stage | µs per unit | Measurement |
| --- | ---: | --- |
| Read, gunzip and parse | 196.77 | Per scanned catalog entry, 111,821 entries |
| Normalize | 512.29 | Per sampled entry, 17.15 µs per generated sale |
| SQLite indexes and outbox | 61.74 | Per sale, about 1,844 µs per sampled entry; separate batch comparison 50.18 vs 58.52 |
| Ledger serialization, append and outbox deletion | 7.74 | Per sale, about 245 µs per sampled entry |
| Checkpoint | 0.18 | Per sale |

The sample generated 149,346 sales from 5,000 entries. Indexed writes dominate per sampled entry in this benchmark. Initial imports can defer sales indexes. The deferred batch path measured 39.06 µs/sale, excluding index construction. Read timing includes parsing the whole archive and is normalized over scanned entries.\n\nAn additional full-archive statement-size comparison covered 60,532 sales. Indexed write medians were 51.34 µs/sale at 64 rows, 52.25 at 80, 51.16 at 88, and 51.08 at 90. The marginal 0.5% difference did not justify changing the production batch size. The benchmark compares the same sizes with indexes deferred.

## MTGJSON

| Stage | µs per unit | Measurement |
| --- | ---: | --- |
| Read, gunzip and parse | 164.57 | Per scanned card, 116,147 cards, without digest; compact parser with SHA-256 232.52 |
| Map card | 142.74 | Per sampled card, including bounded raw serialization |
| Bounded raw serialization | 78.90 | Flat-container parsed fast path, median of five runs; previous parsed path 87.93 | Measured separately and included in mapping |
| Full upsert | 487.59 | Per sampled card, with FTS and indexes maintained |
| Guarded upsert | 454.40 | Per sampled card, median of three runs |
| Guarded batch upsert | 521.87 | Per sampled card, 32 rows per statement, 16 KiB pages and production revision triggers, median of three runs |
| Deferred write | 164.76 | Per sampled card, with 256 MiB WAL checkpoint target |
| Final checkpoint | 273.50 | Per sampled card, deferred path, 2.19 s |

The 8,000 sampled cards all matched Scryfall seeds. The guarded path fell back 15 times. Seed preparation is benchmark setup and is excluded from write time. Indexed writes are the largest measured stage. The full and single-guarded figures above predate the production-trigger benchmark correction. Raw serialization is the largest mapping component.

## Serving

| Stage | p50 | Workload |
| --- | ---: | --- |
| Search compile | 0.016–0.023 ms | 100,000 synthetic cards |
| Cold count SQL | 16–34 ms | Query-dependent, before count caching |
| Page SQL | 0.8–21.7 ms | Up to 175 results, query-dependent |
| Search encoding | 0.49–0.61 ms | Up to 175 results |
| Paged detail worker round trip | 1.02 ms | 50 sales |
| Full detail worker round trip | 2.39 ms | 500 sales |
| Cached image lookup | 0.052 ms | Local SQLite |
| Cached image file stat | 0.371 ms | Local file |
| Cached image HTTP | 6.16 ms | 256 KiB loopback response |

Search count caching and adaptive query plans change warm-path behavior. Image and HTTP timings include different amounts of work. See bench/results.md for load, startup, and additional measurements.

### Updated MTGJSON measurements

| Stage | µs per card | Measurement |
| --- | ---: | --- |
| Read, gunzip and parse | 141.88–142.77 | 2 MiB chunks, 116,147 cards, two runs, no database writes |
| Parse plus production row mapping | 212.92 | 2 MiB chunks, median of three paired full-archive runs; 1 MiB measured 218.41 |
| Full-seed batch write and checkpoint | 1,354.22 | Median of five runs using 32-row statements over 7,744 MTGJSON cards and a 120,307-card seed; 40-row statements measured 1,373.16 |

The two chunk modes produced identical card counts and mapped-ID digests. Sorting 2,496-row MTGJSON groups measured 1,274.20 µs/card in this archive-wide sample versus 1,306.58 in source order, while a separate sample tied at 1,326.20 versus 1,328.77. The sorting result is too small and inconsistent to adopt. The full-seed write measurement captures index, FTS and WAL costs absent from earlier smaller-seed probes.

## Reproduction

Run the following from the repository root with local copies of the archives.

    npm run bench:card-lifecycle -- <default-cards.jsonl.gz> 10000 8 3
    npm run bench:manapool-lifecycle -- <singles.json.gz> 5000 20
    npm run bench:mtgjson-lifecycle -- <AllPrintings.json.gz> <default-cards.jsonl.gz> 8000 10 3
    npm run bench:http-read -- 100000 30

For focused Scryfall write comparisons, set MTG_PROFILE_MODES to the comma-separated modes listed in bench/results.md. For parser comparisons, use npm run bench:manapool-stream with MTG_STREAM_MODES set to legacy,native,compact. All benchmarks use temporary storage or read-only source archives. Fresh databases use 16 KiB pages. Set MTG_BENCH_PAGE_SIZE to 4096 to compare the earlier layout.

Set-code search now uses a NOCASE index. On 120,000 synthetic cards, count plus page measured 2.32 ms versus 16.02 ms with the earlier binary index. See bench/search-set-index.js.

Tag and year search plan comparisons are recorded in bench/results.md. The benchmark includes count and page queries over 120,000 synthetic cards.

The sixteen-row Scryfall insert group measured 246.78 µs/card versus 263.33 for eight rows across three real-card runs. See bench/results.md for reproduction.

Illustration searches now use a partial index. On 120,000 synthetic cards, missing-art count plus page improved from 62.40 to 28.42 ms. Real-card refresh writes increased from 131.31 to 137.62 µs/card in the separate sample.

Repeated slow search pages are now cached per search worker within an 8 MiB limit. On the synthetic catalog, warm tag pages dropped from 86–243 ms to under 1 ms, including fresh price reads. Price-ordered queries bypass the cache.

Cold metadata searches now enumerate distinct indexed tags with a bounded fallback. On 30,000 real cards, missing-tag count plus page fell from 43.20 to 4.51 ms. Broad keyword searches rose from 80.66 to 84.37 ms.

Unique searches apply their filter only inside the representative-selection window. On the synthetic catalog, flying unique-card count plus page improved from 658.18 to 444.54 ms.

Partition-order indexes reduced unfiltered unique-card and unique-art searches from 820 to 523 ms and 854 to 583 ms on 120,000 synthetic cards. The real-card refresh cost increased from 122.48 to 126.27 µs/card. Both indexes are deferred during initial builds. Existing catalogs build them in a background worker after startup.

The unused MTGJSON UUID index was removed after a real-card ablation measured 416.43 → 408.46 µs/card on first write and 64.99 → 60.82 µs/card on repeat writes. Existing catalogs remove it in background maintenance.

The checkpoint-aware MTGJSON total measured 438.25 µs/card versus 544.08 with default automatic checkpoints, including final checkpoint work. See bench/mtgjson-wal.js and bench/results.md.

Initial Scryfall builds now defer checkpoints too. Three alternating real-card runs measured 274.53 → 266.73 µs/card including the final checkpoint and index builds.

Scryfall initial-build insert groups now contain 18 rows. A three-run checkpoint-inclusive comparison measured 303.87 → 291.76 µs/card versus 16 rows.

MTGJSON raw serialization now uses a bounded single-pass parsed path, measured at about 54 µs/card versus 70 µs/card previously on 8,000 real cards. This is a stage measurement, not an end-to-end import time.

MTGJSON compact input uses streaming TextDecoder. The bounded 7,509-card archive measured roughly 107 → 99 µs/card with matching output digests. Full-archive verification is tracked in the results.
