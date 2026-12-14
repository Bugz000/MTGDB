# todo

└── backend rewrite // keep the current frontend
    ├── baseline
    │   ├── map current startup, API, ingest, recovery, and storage paths
    │   ├── measure startup and point/search query latency on a disposable DB
    │   └── add fixtures for the current API and import shapes
    ├── architecture
    │   ├── split HTTP, database, search, and import code into small modules
    │   ├── keep HTTP live while database setup and aggregation run in workers
    │   ├── replace repeated full-table stats counts with incremental counts
    │   └── remove per-import full-database copies from the hot path
    ├── compatibility
    │   ├── preserve frontend routes and response shapes
    │   ├── keep MTGJSON, ManaPool ledger, Scryfall, tags, rulings, and enrichment
    │   ├── keep card image caching, TUI/logs, and admin sync controls
    │   └── document any deliberate behavior changes
    ├── verification
    │   ├── build unit and regression tests using Node's built-in test runner
    │   ├── add repeatable startup, search, point-read, and ingest benchmarks
    │   └── verify recovery and clean shutdown without touching source archives
    └── delivery
        ├── update README for the multi-file backend
        ├── update this roadmap and COMPLETED.md as work lands
        └── commit and push each coherent milestone
