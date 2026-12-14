# MTGDB project override

This file overrides conflicting instructions in Prompt.md for MTGDB.

- Preserve the current frontend in public/index.html; ignore the frontend redesign and one-file rules in Prompt.md.
- Rebuild the backend for fast startup, responsive HTTP service, and reliable long-running ingestion. Keep existing APIs and data features as close to 1:1 as practical.
- The project may use multiple modules and generic helpers. Use workers where they improve measured throughput or responsiveness.
- Benchmark storage choices before replacing SQLite. The existing database is disposable; keep source archives and the permanent ManaPool ledger unless a change is needed and explicitly documented.
- Preserve MTGJSON, ManaPool sales history, Scryfall card/ruling/tag imports, per-card enrichment, image caching/proxy, Scryfall-style search, health/stats/logging, admin triggers, and self-healing behavior unless tests or benchmarks show a safe reason to change one.
- Maintain TODO.md, COMPLETED.md, a regression/unit test suite, and repeatable performance benchmarks.
- Commit and push reviewable progress to GitHub frequently.
- Prefer Node.js CommonJS and existing dependencies unless implementation evidence justifies another choice.
