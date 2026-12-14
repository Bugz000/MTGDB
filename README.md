# MTGDB

> **A self-hosted Magic: The Gathering data aggregator, card search API, price-history store, and image cache.** Run npm start; the HTTP service starts while archived source data is imported in the background.

---

## Real Talk
Yes this is AI slop, i am putting very little actual effort into it (yet)- though it is formed by merging 3 seperate projects i was making by hand - as they all solved basically the same thing
I do not collaborate well, so collaborating with an AI is a solution for me, because i'm just one guy - i can't make the whole world, and databases are one of my weakest fields in computing
HOWEVER this does not mean you cannot contribute, i welcome all contributions, just know i am well aware this is AI, there is many things wrong with it, use at your own risk, don't expect miracles, blahblah honestly if i have to explain this much to you, this project isn't for you :)
i WILL however be slowly migrating this to a hand maintained copy in good time - once all my desired core features are in place, i only put it on github once i have been running it myself for a few days and it's been working quite well 

lots of things to fix, lots of things to implement, but at least things can be tracked here

Ease of use remains the goal: install the declared dependencies, run one command, and get a self-hosted MTG API. The backend is organized into focused configuration, storage, route, importer, and worker modules; `server.js` wires the services together. The existing frontend remains as-is.
Ease of use is my number one policy.
The HTTP service starts before aggregation. Import parsing, database writes, audits, and enrichment run in a separate worker thread so large syncs do not stall HTTP requests.

As of uploading the repository - it IS WORKING, though specific api endpoints and usage may change over time 
it is NOT intended for public facing, this is special, just for you <3 

though WORKING, i am also still WORKING ON IT - it has many issues, it is in a USABLE state, but it is by no means set-and-forget quite yet
i'd check for updates at least once a week, ideally once every day or two

feel free to fork this project, do what you want with it, i dont care
though centralisation and collaboration into a single effort would be beneficial, in my opinion

There is a TUI that shows some stats, a functional webUI akin to scryfalls own to serve primary as a data inspector and a quick lookup tool, and ofcourse, an API accessible over http get/post requests, 

> **UPCOMING features**
- full scryfall style searching (Extended beyond scryfall's own search)
- per-field indexing, so you can either dump all card info, or target a VERY specific field for faster lookups, though it should be instant in all cases
- user tables, so you can import manabox lists, scryfall lists, the rest, you can have a WANTED list, a HAVEs list, whatever you need, infinite decks, whole collection, whatever; the database will store it all 
- further afield? TBD ~ ~ 

---

## 🌟 Overview & Philosophy

Managing local Magic: The Gathering data historically requires brittle scripts, multi-service stacks, or manual database management. **MTGDB** is an open-source Node.js service backed by SQLite, featuring:
- **Zero-Touch Resilience:** A bulletproof supervisor/worker split that automatically detects hangs or crashes and restarts with exponential backoff.
- **Atomic Pipelines:** Every download uses `.part` temporary files, content-length checks, and SHA256 verification before atomic renaming.
- **Replayable Imports:** Each database batch commits atomically. If an import fails, the archived source can be replayed without copying the whole database before each run. Imports run in a dedicated worker thread.
- **Advanced Search API:** Full Scryfall query syntax support with custom SQLite scalar functions (`MANA_MATCH`), FTS5 prefix search, and smart relevance ranking.
- **Interactive TUI Dashboard:** A real-time Blessed TUI tracking system stats, CPU load, active stream progress, and live HTTP request rates.
- **Double-Faced Card & Image Caching:** Disk caching keyed by `(scryfall_id, type, face)` with background preloading for all sizes and faces.
- **Optimized Storage Allocation:** Pre-configured to manage up to **40GB** of total local disk space, intelligently split between **80% cache** (for database and image caches) and **20% database backups** (for raw archives and hot snapshots).

### Why SQLite

SQLite remains the storage engine because measurements did not show a need to replace it. On the existing 6.4 GB database, a primary-key card read measured 1.37 ms p50 and a card-sales detail query measured 0.30 ms p50. The measured 11.8-second exact sales count runs off the HTTP process in a read-only worker. See [bench/results.md](bench/results.md) for reproducible results and their limits.

---

## 📺 Demo

[![MTGDB Demo Preview](https://i.postimg.cc/wjtmT7Yb/demo.png)](https://youtu.be/Hc5C4GahXds)

> 🎥 **[Watch it in Action](https://youtu.be/Hc5C4GahXds)**

---

## 📦 Data Sources

The daemon aggregates and cross-references data from four primary canonical sources:
1. **MTGJSON (`AllPrintings.json`)**: Canonical multi-source card sets, basic metadata, and paper pricing history (TCGPlayer / Card Kingdom).
2. **ManaPool (`singles.json.gz`)**: Rolling recent-sales transaction history and live vendor listing data. Archived uncompressed daily before parsing.
3. **Scryfall Bulk Data (`default-cards.jsonl.gz`)**: Comprehensive oracle text, rulings, legalities, color identities, mana costs, and artwork identifiers.
4. **Scryfall Tagger (`oracle_tags` & `art_tags`)**: Official tagger datasets joined at query time by `oracle_id` and `illustration_id`.

---

## 🛡️ Resilience Architecture

```
┌─────────────────────────────────────────────────────────┐
│               SUPERVISOR PROCESS (PID 1)                │
│    - Heartbeat Watchdog (60s timeout / Boot Grace)      │
│    - Exponential Backoff Auto-Restart & IPC Monitor     │
└────────────────────────────┬────────────────────────────┘
                             │ forks
┌────────────────────────────▼────────────────────────────┐
│                WORKER DAEMON (server.js)                │
│  ┌─────────────────────┐   ┌────────────────────────┐  │
│  │ Express REST API    │   │ Blessed TUI           │  │
│  └──────────┬──────────┘   └────────────────────────┘  │
│             │                                            │
│  ┌──────────▼──────────┐   ┌────────────────────────┐  │
│  │ SQLite + FTS5       │◄──│ Import worker thread   │  │
│  └──────────┬──────────┘   └────────────────────────┘  │
│             ├── read-only counts worker                 │
│             └── read-only search worker pool            │
└─────────────────────────────────────────────────────────┘
```

1. **Supervisor / Worker Split:** The supervisor process monitors worker heartbeats every 10 seconds. If the worker freezes or crashes, it force-kills and restarts with backoff.
2. **Stream Exception Shielding:** Every stream chunk/line callback is wrapped in try/catch to prevent malformed remote records from killing internal stream read loops.
3. **Database Guardrails:** Batch writes use SQLite transactions. Bulk jobs run outside the HTTP event loop, and archived source data is the recovery path; dashboard counts and concurrent card searches run on read-only workers. If an existing card database has an empty FTS index, a worker rebuilds it after the HTTP listener starts; text searches return a retry response until the index is ready.
4. **Import Completeness Audits:** Post-ingest row counts are validated against raw archive files to detect partial drops or silent parser aborts, triggering automatic archive re-parsing when necessary.

---

## 🚀 Quick Start

### Prerequisites
- **Node.js** v22+
- **npm**

### Installation & Execution
```bash
# Clone the repository
git clone https://github.com/Bugz000/MTGDB.git
cd MTGDB

# Install the locked dependencies
npm ci

# Start the daemon (HTTP and TUI on port 3000; first sync runs in a worker thread)
npm start

# Run the regression suite
npm test

# Run the isolated SQLite startup and recovery smoke test
npm run smoke:sqlite

# Start the real HTTP server with temporary storage and verify frontend/health routes
npm run smoke:http
```

> **Headless Mode:** To run without the interactive TUI (e.g., inside Docker or systemd), set `MTG_HEADLESS=1`:
> ```bash
> MTG_HEADLESS=1 node server.js
> ```

> **Separate data volume:** Set `MTG_STORAGE_DIR=/path/to/mtgdb-data` to keep the SQLite database, image cache, and source archives outside the application directory. The frontend continues to load from the project’s `public/` folder.

---

## ⌨️ TUI Keyboard Shortcuts

When running in interactive mode, use the following keys in your terminal:
- `q` or `Ctrl+C`: Gracefully shut down the daemon
- `s`: Trigger manual Scryfall bulk resync
- `r`: Trigger manual MTGJSON resync
- `m`: Trigger manual ManaPool resync
- `h`: Trigger manual database self-heal audit
- `e`: Trigger manual Scryfall enrichment trickle
- `b`: Restore database from the best available snapshot

---

## 🔌 REST API Endpoints

| Endpoint | Method | Description |
| :--- | :---: | :--- |
| `/api/search?q=...` | `GET` | Search cards using Scryfall-compatible syntax with relevance ranking & pagination |
| `/api/cards/:id` | `GET` | Retrieve complete unified card record (MTGJSON + Scryfall + ManaPool sales) |
| `/cache/:id/:type.jpg` | `GET` | Serve cached card image (supports `?face=back` for double-faced cards) |
| `/api/stats` | `GET` | Live daemon metrics, cache hit/miss ratios, and queue depths |

---

## 📁 Project Structure

```
├── server.js               # Supervisor and process composition root
├── cache/                  # Runtime database and disk caches (80% allocation / 32GB)
│   ├── cards.db            # SQLite database (WAL mode)
│   └── images/             # Cached card art JPEGs
├── backup/                 # Raw source archives and hot snapshots (20% allocation / 8GB)
│   ├── MTGJSON/
│   ├── ManaPool/
│   ├── Scryfall/
│   └── snapshots/          # Legacy restore snapshots, if present
├── backend/                # Config, storage, API routes, importers, and workers
├── test/                   # Node built-in regression tests
├── bench/                  # Repeatable SQLite and throughput benchmarks
├── scripts/                # Isolated startup and recovery smoke checks
├── TODO.md                 # Remaining backend work
├── COMPLETED.md            # Delivered backend changes and measurements
├── prompt_override.md      # Project-specific backend and frontend scope
└── public/                 # Existing frontend assets
```

---

## 📝 License

Distributed under the MIT License. See `LICENSE` for more information.
