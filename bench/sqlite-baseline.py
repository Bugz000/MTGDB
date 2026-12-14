#!/usr/bin/env python3
"""Read-only SQLite baseline for point reads and table scans."""
import argparse
import json
import random
import sqlite3
import statistics
import time
from pathlib import Path


def percentile(values, fraction):
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, int((len(ordered) - 1) * fraction))]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--db", type=Path, default=Path("cache/cards.db"))
    parser.add_argument("--reads", type=int, default=500)
    args = parser.parse_args()
    db_path = args.db.resolve()
    if not db_path.is_file():
        parser.error(f"database not found: {db_path}")

    connection = sqlite3.connect(str(db_path))
    connection.execute("PRAGMA query_only=ON")
    ids = [row[0] for row in connection.execute("SELECT scryfall_id FROM cards ORDER BY scryfall_id")]
    random.Random(1).shuffle(ids)
    ids = ids[:args.reads]

    query = "SELECT * FROM cards WHERE scryfall_id = ?"
    plan = connection.execute("EXPLAIN QUERY PLAN " + query, (ids[0],)).fetchall() if ids else []
    read_ms = []
    for card_id in ids:
        started = time.perf_counter_ns()
        connection.execute(query, (card_id,)).fetchone()
        read_ms.append((time.perf_counter_ns() - started) / 1_000_000)

    counts = {}
    for table in ("cards", "manapool_sales", "image_cache"):
        started = time.perf_counter()
        counts[table] = {
            "rows": connection.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0],
            "elapsed_ms": round((time.perf_counter() - started) * 1000, 3),
        }
    started = time.perf_counter()
    counts["cards_missing_scryfall"] = {
        "rows": connection.execute("SELECT COUNT(*) FROM cards WHERE scryfall_synced_at IS NULL").fetchone()[0],
        "elapsed_ms": round((time.perf_counter() - started) * 1000, 3),
    }

    result = {
        "database": str(db_path),
        "size_bytes": db_path.stat().st_size,
        "page_count": connection.execute("PRAGMA page_count").fetchone()[0],
        "freelist_count": connection.execute("PRAGMA freelist_count").fetchone()[0],
        "point_reads": {
            "samples": len(read_ms),
            "p50_ms": round(statistics.median(read_ms), 4) if read_ms else None,
            "p95_ms": round(percentile(read_ms, 0.95), 4) if read_ms else None,
            "max_ms": round(max(read_ms), 4) if read_ms else None,
            "query_plan": plan,
        },
        "counts": counts,
    }
    print(json.dumps(result, indent=2, default=str))
    connection.close()


if __name__ == "__main__":
    main()
