# Completed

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
