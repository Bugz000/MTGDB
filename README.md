# MTGDB

MTGDB is a self-hosted Magic: The Gathering data aggregator with a SQLite search API, card and sales history views, cached card images, and a compact browser interface.

The browser interface keeps the existing dark, card-focused design and serves its compiled stylesheet locally. The HTTP service starts independently of data imports; archive parsing and database writes run in background workers. The project is active, and its API and stored data formats may change.

## What it does

- Imports card, printing, pricing, and tag data from MTGJSON, ManaPool, and Scryfall.
- Searches card names, oracle text, and supported Scryfall-style query fields.
- Serves unified card records, sales history, tags, rulings, and raw database dumps.
- Caches Scryfall card images locally, including front and back faces.
- Exposes health, runtime statistics, incremental logs, and manual resync/restore routes.
- Starts serving HTTP before the first full import finishes. Full-text search can return a retryable response while its index is being prepared.

SQLite remains the authoritative storage engine. An optional LMDB document store can cache card rows for detail and dump reads. On the retained 6.42 GB database snapshot, indexed card reads measured 1.29 ms p50 and card-sales details 0.34 ms p50. Exact sales counts took 11.9 seconds and stay off the HTTP request path. See [bench/results.md](bench/results.md) for methods, workload details, and machine-specific limits.

## Demo

[Watch the MTGDB demo](https://youtu.be/Hc5C4GahXds).

## Quick start

Requirements: Node.js 22 or newer and npm.

~~~sh
git clone https://github.com/Bugz000/MTGDB.git
cd MTGDB
npm install
npm start
~~~

The HTTP service listens on port 3000 by default. The first run downloads source archives and builds local data in the background; the interface and health endpoint are served while that work continues.

Useful checks:

~~~sh
npm test
npm run smoke:sqlite
npm run smoke:http
~~~

Run without the interactive terminal dashboard by setting MTG_HEADLESS=1:

~~~sh
MTG_HEADLESS=1 npm start
~~~

On PowerShell:

~~~powershell
$env:MTG_HEADLESS = '1'
npm start
~~~

## Browser regression tests

The browser suite covers the responsive layout, card navigation, search cancellation and retries, keyboard access, local styles, and deferred raw-dump loading. Install project dependencies and Chromium once, then run:

~~~sh
npx playwright install chromium
npm run test:browser
~~~

GitHub Actions runs this separately from the Node unit suite. After changing utility classes in public/, run npm run build:css and commit public/tailwind.css. The browser CI job checks that the stylesheet is current.

## Terminal dashboard

Interactive mode is enabled by default. Use these keys in the terminal:

- q or Ctrl+C: stop the service.
- s: resync Scryfall data.
- r: resync MTGJSON data.
- m: resync ManaPool data.
- h: run the self-heal audit.
- e: request Scryfall enrichment.
- b: restore a database snapshot.
- d: run the disk-space audit.

## Configuration and storage

| Variable | Default | Purpose |
| --- | --- | --- |
| PORT | 3000 | HTTP listen port. |
| MTG_HOST | system default | Optional address to bind the HTTP listener, such as 127.0.0.1. |
| MTG_ADMIN_TOKEN | unset | Bearer token for administrative API access. Without it, only local loopback requests are accepted. |
| MTG_HEADLESS | unset | Set to 1 to disable the terminal dashboard. |
| MTG_STORAGE_DIR | project directory | Root for the database, image cache, work files, source archives, and snapshots. |
| MTG_DB_PATH | cache/cards.db | Override the SQLite database location. Local disk is recommended for WAL. |
| MTGJSON_BATCH_SIZE | 10000 | MTGJSON rows per import transaction (1 to 10000). Lower it on memory-constrained hosts. |
| MTG_CARD_STORE | sqlite | Select sqlite or lmdb for card detail and dump rows. Search, imports and related records remain in SQLite. |
| MTG_SCRYFALL_LIVE_SEARCH | enabled | Set to 0 to disable sending search queries to Scryfall during the initial empty-database bootstrap. Existing databases remain local-first. |
| MTG_LMDB_PATH | database path + .lmdb | Local directory for the optional LMDB document store. |
| MTG_STATS_PERSIST_INTERVAL_MS | 30000 | Stats snapshot interval in milliseconds (1000 to 3600000). |
| MTG_DUMP_RESPONSE_BUDGET_MB | 64 | Maximum combined encoded dump buffers for active responses (1 to 1024 MiB). One oversized response may proceed alone. |
| MTG_DB_PATH | MTG_STORAGE_DIR/cache/cards.db | Optional path to the live SQLite database, independent of the storage root. |
| MTGJSON_API_URL | MTGJSON AllPrintings URL | Optional mirror for the uncompressed JSON payload. |
| MTGJSON_SHA_URL | MTGJSON SHA256 URL | Optional mirror for the matching published checksum. |
| MANAPOOL_SINGLES_URL | ManaPool singles gzip URL | Optional mirror for the compressed catalog. |
| SCRYFALL_BULK_LIST_URL | Scryfall bulk listing URL | Optional mirror for the JSON listing; its entries must include jsonl_download_uri. |
| DISK_BUDGET_GB | 50 | Total storage budget used by the disk audit. |
| DISK_BUDGET_CACHE_PERCENT | 0.80 | Fraction of the storage budget assigned to the database and image cache. |

The public frontend always loads from the project’s public directory. Setting MTG_STORAGE_DIR moves only runtime data.

Use a local disk for SQLite. WAL requires shared memory on one host and is unsuitable for network filesystems. See [SQLite WAL documentation](https://www.sqlite.org/wal.html). If archives and images must stay on a share, set MTG_DB_PATH to an absolute path on local disk; for example, in PowerShell:

~~~powershell
$env:MTG_STORAGE_DIR = 'U:\'
$env:MTG_DB_PATH = 'C:\MTGDB\cards.db'
npm start
~~~

Changing the path does not move an existing database. Point it at an existing database or let the service build a new one.

Default runtime paths:

- cache/cards.db: SQLite database in WAL mode.
- cache/images: cached card images.
- cache/tmp: temporary downloads and processing files.
- backup/MTGJSON, backup/ManaPool, backup/Scryfall: source archives and recovery data.
- backup/snapshots: retained database snapshots.

For example, to put runtime data on another volume:

~~~sh
MTG_STORAGE_DIR=/srv/mtgdb-data npm start
~~~

Set the storage variable in the shell or service environment before starting the process. The application does not read a .env file. For a project on a network share, put the live SQLite database on local storage using MTG_DB_PATH so WAL locking works reliably.

## Search and browser interface

Enter a query such as c:blue t:creature or lightning in the search box. Results use pages of 175 cards and load more as the result list is scrolled. The sort menu adds an order field unless the query already includes order: or sort:.

The URL stores the query, selected sort, and selected card. It can be bookmarked or shared with another user of the same instance. The card details panel includes an overview, import stages, and a raw JSON dump. On narrow screens, the results and details panel stack vertically.

The browser uses a small same-origin API client. Search and card requests pass through abort signals so obsolete results cannot replace newer selections. When search is temporarily unavailable, the first page retries automatically with a bounded delay; changing the query cancels the retry. Failed later pages can be retried from the results list. Card selection loads the bounded /api/cards/:id response first; the full database dump and complete related-record lists load only when the Raw Dump tab is selected. Sales history loads in batches of 50. Use the button in the history panel to fetch the next page.

## HTTP API

All routes are served from the same host and port as the frontend. JSON errors use a success:false field and an error message, except search errors, which include object:error, code, and details.

| Method | Endpoint | Purpose |
| --- | --- | --- |
| GET | /api/health | API/database status, search readiness, source states, process uptime, generation, and supervision state. |
| GET | /api/stats | Runtime counters and the latest 50 HTTP request records. |
| GET | /api/search?q=...&page=1 | Search cards. The q parameter also accepts the alias query; page defaults to 1. Each page contains up to 175 results. Queries are limited to 4,096 characters, 256 tokens and 32 nested groups; invalid limits return 400. |
| GET | /api/cards/:scryfallId | Unified card record, up to 500 recent sales, cached image metadata, tags, and rulings. During the initial sales import, sales_pending indicates that sales are still being prepared. |
| GET | /api/cards/:scryfallId/sales?offset=50&limit=50 | Fetch another page of recent sales. The limit is 1–100 and the history is capped at 500 rows. Returns sales_total and sales_next_offset. Use ?sales_limit=50 on the card detail endpoint to request its first page. |
| GET | /api/cards/:scryfallId/dump | Raw card record plus related sales, images, metadata/oracle/art tags, and rulings. This can be a large response. Returns 503 with Retry-After while sales indexes are pending. |
| GET | /cache/:scryfallId/:type.jpg | Cached image. Supported types: small, normal, large, png, art_crop, and border_crop. Add ?face=back for the back face. |
| GET | /api/log?since=sequence | Incremental log entries after the supplied sequence number. Omit since to read the current ring buffer. |
| GET | /log | Live log viewer page. |
| POST | /api/admin/resync/:source | Trigger one of mtgjson, manapool, scryfall, heal, or diskspace. |
| POST | /api/admin/restore | Restore from the most recent usable snapshot. |

The health response keeps status for the database state and adds searchReady and sources. searchReady requires at least one card and a ready full-text index. Each source reports its current state and synced, which indicates a successful local import, not necessarily that upstream has no newer data. The browser polls health while visible and shows a pending indicator until cards are searchable.

Search responses include total_cards, has_more, and data. When another page exists they include next_page. Partially parsed queries include warnings; the frontend displays them. Full-text queries return HTTP 503 with code search_indexing while the FTS index is being prepared. A durable marker makes interrupted rebuilds resumable; failed rebuilds retry in the background and imports wait for a complete index. A saturated search pool can also return HTTP 503 with code search_busy. Both responses include a Retry-After header. Search counts and pages use one SQLite snapshot. Each read worker caches up to 128 exact counts and invalidates them when another connection commits. When a client disconnects, queued searches are skipped; if a count is already running, the worker skips the page once that count finishes.

Examples:

~~~sh
curl --get 'http://localhost:3000/api/search' \
  --data-urlencode 'q=c:blue t:creature' \
  --data-urlencode 'page=1'

curl 'http://localhost:3000/api/cards/<scryfall-id>'

curl -X POST 'http://localhost:3000/api/admin/resync/scryfall'
~~~

## Runtime design

The supervisor monitors and restarts the service worker. On shutdown it requests worker cleanup over IPC, cancels pending restarts, stops accepting HTTP requests, and allows active responses up to one second to drain before closing stalled connections. Cleanup proceeds even if an individual resource fails to close. If the database is temporarily unavailable, HTTP health remains available and startup retries with backoff up to one minute. Startup only attempts automatic snapshot recovery for SQLite corruption errors. It preserves the original database and WAL files first; permission, lock and migration errors leave the files untouched. Snapshot restores validate a staged copy before swapping it into place. Manual deep repair runs SQLite quick_check in a worker first and skips destructive cleanup if the database fails the check. The browser pauses health polling in hidden tabs and increases the interval after failures. Repeated selection of the same card reuses its loaded details; a failed detail request can be retried without adding duplicate history entries. When sales are pending, the selected card refreshes automatically with backoff while the tab is visible.

The HTTP process starts the listener before checking storage directories or opening the database. The interface, health, stats and live logs remain available during database recovery; search retries after a 503. A separate importer worker handles source downloads, parsing, batch writes, rehydration, and audits. Read-only workers handle exact dashboard counts, concurrent full-text searches, card details, and raw card dumps. Card detail and dump workers read consistent snapshots and encode JSON away from the HTTP thread. Two detail workers accept up to 64 outstanding requests; busy responses include Retry-After. The dump worker starts on demand and accepts up to 64 outstanding requests. A stalled detail worker is recycled after seven seconds without progress; affected requests receive a retryable 503.

Image cache audits read eviction candidates on a worker in batches of at most 5,000. File removal is asynchronous, and candidates are checked again under the write lock before removal. Concurrent downloads of the same image share work; queued preloads can be promoted for an urgent request. Image metadata writes use a worker, and cache hits are counted in batches.

On a same-day restart, ManaPool skips archive replay only when a completed import audit and the archive size and modification time match the saved signature. A changed archive, missing audit, forced sync, or interrupted import triggers a replay. The deep audit can still check archive contents independently.

Bulk writes use transactions. ManaPool sales batches are also recorded in a SQLite outbox in the same transaction. The importer drains pending batches to the permanent JSONL ledger on startup and before ingestion; an interrupted append may repeat lines, which replay deduplicates by sale ID. Downloaded archives are kept for idempotent replay after failures. SQLite uses WAL mode; indexed image lookups remain in process, while card details, search bursts and exact counts use bounded read-only workers. Ledger replay uses the same guard and resumes after interruption. On an empty sales table, the importer defers the two sales indexes until the initial import ends. A persistent marker guards sales reads and lets the importer rebuild indexes after a crash. Card details remain available with sales_pending; raw dumps return 503 until the indexes are ready. Later imports maintain the indexes normally.

## Benchmarks

Run npm run bench:http-startup -- 100000 5600000 3 --supervised to measure the normal supervisor and service startup against a disposable populated database. Omit --supervised to measure only the service process. This creates a large temporary database on the local temp volume and removes it after the run. See [bench/results.md](bench/results.md) for measurements and limits.

The benchmark scripts use temporary databases unless a database path is explicitly supplied. Read-only database runs enable query_only and do not run a full-file integrity scan.

~~~sh
npm run bench:sqlite-workers -- 30000 1000 3
npm run bench:coalesced-search -- 100000 3
npm run bench:rows
npm run bench:mapping
npm run bench:scryfall-archive
npm run bench:scryfall-import
npm run bench:scryfall-import -- --download 2500
npm run bench:card-tags -- 25000 3
npm run bench:http-soak -- 600 30000 8
# Includes cached image responses and checks persisted hit counts.
npm run bench:http-soak -- 3600 100000 8
npm run bench:deep-repair -- 100000 20000 3
npm run bench:image-write-contention
npm run bench:image-audit -- 100000 3
npm run bench:card-details -- 500 5
npm run bench:card-dump -- 100000
npm run bench:manapool-restart -- 100000
npm run bench:manapool-ledger -- /path/to/all_sales_ledger.jsonl 25000
npm run bench:manapool-import -- /path/to/manapool_raw.json.gz 25000
npm run bench:manapool-import -- /path/to/manapool_raw.json.gz 25000 --defer-sales-index
npm run bench:manapool-import -- /path/to/manapool_raw.json.gz 25000 --defer-sales-indexes
npm run bench:manapool-import -- /path/to/manapool_raw.json.gz 25000 --initial-sales-indexes
npm run bench:mtgjson-import -- --download 2500
python bench/sqlite-baseline.py --db cache/cards.db --reads 500 --samples 7
~~~

### Import benchmarks

The Scryfall archive command runs the production parser, mapper and tag derivation without database writes. The full import command runs all four retained archives through the importer, indexes and FTS triggers in a disposable database. Pass --download instead of an archive path to fetch the current archives; the command reports download time separately and validates available content lengths and row counts.

The card tag command compares cached writes with the former setup and checks that both write the same number of tags. The MTGJSON command accepts a local AllPrintings.json or .gz, or --download to fetch and verify the published SHA256.

The ManaPool ledger command streams a normalized JSONL ledger through the production reader and batch writer. The raw import command optionally decompresses a singles archive, then runs the production parser, mapper, SQLite writes and ledger. It verifies persisted row counts and leaves the source unchanged.

For raw imports, --defer-sales-index builds the single-column index after import while retaining the card lookup index. --defer-sales-indexes defers both indexes. --initial-sales-indexes measures the production guarded initial import path.

### Serving benchmarks

The HTTP soak creates a disposable database, binds to loopback, and mixes search, card, dump and health requests while a separate worker writes to SQLite. Arguments are seconds, synthetic card count and concurrent clients. It reports latency percentiles, errors, throughput and server RSS from heartbeats, then checks database integrity and row counts. Percentiles use the most recent 20,000 samples per endpoint; maximums cover the entire run. Source URLs point to an unavailable loopback address, so the test excludes network imports.

The card dump benchmark compares direct and worker response preparation and timer delay. The ManaPool restart benchmark compares a verified cache hit with replay of the same synthetic catalog.

See [bench/results.md](bench/results.md) for measurements and limitations. Synthetic results do not predict full archive download or production storage throughput.

### Optional document-store comparison

The storage benchmark compares SQLite JSON and column layouts with LMDB documents and a separately maintained name index. It checks row and query results. LMDB is an experimental benchmark dependency; the application uses SQLite. This synthetic test does not cover full-text search, the complete schema, or network storage.

Install the pinned benchmark dependency in a new temporary directory. For PowerShell:

~~~powershell
$deps = Join-Path ([IO.Path]::GetTempPath()) ('mtgdb-bench-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $deps | Out-Null
[IO.File]::WriteAllText((Join-Path $deps 'package.json'), '{"private":true}')
npm install --prefix $deps --no-save lmdb@3.5.12
$env:MTG_BENCH_LMDB_MODULE = Join-Path $deps 'node_modules\lmdb'
npm run bench:stores -- 100000 100000 3
~~~

On Unix, set MTG_BENCH_LMDB_MODULE to the absolute path of the installed lmdb package. The arguments are document count, point reads, and samples.

## Network exposure

Administrative routes accept loopback requests with a loopback Host and matching browser origin by default. Set MTG_ADMIN_TOKEN to require a bearer token for all admin requests, including local ones. Use a long random token and send it in the Authorization header. Read endpoints remain public; use a firewall or authenticated reverse proxy to restrict access to the service. Forwarded headers do not grant admin access.

## Project layout

- lib/: database lifecycle, API routes, importers, caches, and workers.
- public/: the static browser interface.
- scripts/: isolated startup and recovery smoke checks.
- test/: Node built-in unit and regression tests.
- bench/: repeatable query, import, and worker benchmarks.
- cache/ and backup/: default runtime data locations.
- TODO.md and COMPLETED.md: remaining and delivered work.

The package metadata declares the MIT license. This checkout currently has no LICENSE file.
