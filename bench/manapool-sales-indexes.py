#!/usr/bin/env python3
"""Synthetic, temporary-DB comparison of ManaPool sales index strategies.

This benchmark never reads the production database or ledger. Deferred runs
include CREATE INDEX time in the total, and all variants run the same lookup
probe after loading.
"""
import argparse
import json
import random
import sqlite3
import statistics
import tempfile
import time
from pathlib import Path

INDEX_SQL = {
    "idx_sales_scryfall": "CREATE INDEX idx_sales_scryfall ON manapool_sales(scryfall_id)",
    "idx_sales_date": "CREATE INDEX idx_sales_date ON manapool_sales(date)",
    "idx_sales_lookup": "CREATE INDEX idx_sales_lookup ON manapool_sales(scryfall_id, date, source_date)",
}
VARIANTS = {
    "three indexes during replay": (
        ("idx_sales_scryfall", "idx_sales_date", "idx_sales_lookup"), ()
    ),
    "two indexes during replay": (
        ("idx_sales_scryfall", "idx_sales_lookup"), ()
    ),
    "one index during replay": (
        ("idx_sales_lookup",), ()
    ),
    "three indexes after replay": (
        (), ("idx_sales_scryfall", "idx_sales_date", "idx_sales_lookup")
    ),
    "two indexes after replay": (
        (), ("idx_sales_scryfall", "idx_sales_lookup")
    ),
    "one index after replay": (
        (), ("idx_sales_lookup",)
    ),
}
CREATE_TABLE = """
CREATE TABLE manapool_sales (
    id TEXT PRIMARY KEY, scryfall_id TEXT, date INTEGER, price REAL,
    condition TEXT, foil INTEGER, language TEXT, quantity INTEGER,
    raw_data TEXT, source_date TEXT, ingested_at INTEGER
)
"""
CREATE_CARDS = "CREATE TABLE cards (scryfall_id TEXT PRIMARY KEY)"
ORPHAN_AUDIT = """
SELECT COUNT(*) FROM manapool_sales
WHERE NOT EXISTS (SELECT 1 FROM cards c WHERE c.scryfall_id = manapool_sales.scryfall_id)
"""
INSERT = """
INSERT INTO manapool_sales
(id,scryfall_id,date,price,condition,foil,language,quantity,raw_data,source_date,ingested_at)
VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING
"""
LOOKUP = """
SELECT date,price,condition,foil,language,quantity,source_date
FROM manapool_sales WHERE scryfall_id=? ORDER BY date DESC LIMIT 500
"""
PAYLOAD = '{"price":12.34,"condition":"NM","foil":false,"language":"en","vendor":"ManaPool"}'


def percentile(values, fraction):
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, int((len(ordered) - 1) * fraction))]


def run_once(path, name, rows, batch_size, card_ids, sample):
    during, after = VARIANTS[name]
    db = sqlite3.connect(str(path))
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("PRAGMA synchronous=NORMAL")
    db.execute("PRAGMA cache_size=-262144")
    db.execute(CREATE_TABLE)
    db.execute(CREATE_CARDS)
    db.executemany("INSERT INTO cards VALUES (?)", ((card_id,) for card_id in card_ids))
    for index in during:
        db.execute(INDEX_SQL[index])
    db.commit()

    started = time.perf_counter()
    for base in range(0, rows, batch_size):
        batch = []
        for row_id in range(base, min(rows, base + batch_size)):
            batch.append((
                f"tx-{sample:02d}-{row_id:09d}",
                card_ids[row_id % len(card_ids)],
                1_700_000_000 + row_id % 500_000,
                1 + (row_id % 5000) / 100,
                "NM", row_id % 2, "en", 1, PAYLOAD, "2026-12-14",
                1_765_000_000 + row_id,
            ))
        db.execute("BEGIN")
        db.executemany(INSERT, batch)
        db.commit()
    insert_seconds = time.perf_counter() - started

    started = time.perf_counter()
    if after:
        db.execute("BEGIN")
        for index in after:
            db.execute(INDEX_SQL[index])
        db.commit()
    index_seconds = time.perf_counter() - started

    probes = random.Random(sample).sample(card_ids, min(200, len(card_ids)))
    lookup_ms = []
    for card_id in probes:
        started = time.perf_counter_ns()
        db.execute(LOOKUP, (card_id,)).fetchall()
        lookup_ms.append((time.perf_counter_ns() - started) / 1_000_000)
    plan = db.execute("EXPLAIN QUERY PLAN " + LOOKUP, (probes[0],)).fetchall()
    audit_ms = []
    for _ in range(3):
        started = time.perf_counter_ns()
        db.execute(ORPHAN_AUDIT).fetchone()
        audit_ms.append((time.perf_counter_ns() - started) / 1_000_000)
    audit_plan = db.execute("EXPLAIN QUERY PLAN " + ORPHAN_AUDIT).fetchall()
    db.close()
    total_seconds = insert_seconds + index_seconds
    return {
        "insert": insert_seconds,
        "index": index_seconds,
        "total": total_seconds,
        "rows_per_second": rows / total_seconds,
        "p50": statistics.median(lookup_ms),
        "p95": percentile(lookup_ms, .95),
        "audit_p50": statistics.median(audit_ms),
        "plan": plan,
        "audit_plan": audit_plan,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rows", type=int, default=150_000)
    parser.add_argument("--samples", type=int, default=3)
    parser.add_argument("--batch-size", type=int, default=5_000)
    args = parser.parse_args()
    if min(args.rows, args.samples, args.batch_size) < 1:
        parser.error("--rows, --samples, and --batch-size must be positive")

    card_count = min(20_000, max(1, args.rows // 5))
    card_ids = [
        f"00000000-0000-4000-8000-{i:012x}" for i in range(card_count)
    ]
    results = {name: [] for name in VARIANTS}
    with tempfile.TemporaryDirectory(prefix="mtgdb-sales-index-bench-") as temp:
        for sample in range(args.samples):
            names = list(VARIANTS)
            random.Random(sample).shuffle(names)
            for name in names:
                safe_name = name.replace(" ", "_")
                path = Path(temp) / f"sales-{sample}-{safe_name}.db"
                results[name].append(
                    run_once(path, name, args.rows, args.batch_size, card_ids, sample)
                )

    output = {
        "rows_per_sample": args.rows,
        "samples": args.samples,
        "batch_size": args.batch_size,
        "sqlite_version": sqlite3.sqlite_version,
        "results": {},
    }
    for name, runs in results.items():
        output["results"][name] = {
            "median_insert_seconds": round(statistics.median(x["insert"] for x in runs), 3),
            "median_index_build_seconds": round(statistics.median(x["index"] for x in runs), 3),
            "median_total_seconds": round(statistics.median(x["total"] for x in runs), 3),
            "median_rows_per_second": round(statistics.median(x["rows_per_second"] for x in runs)),
            "lookup_p50_ms": round(statistics.median(x["p50"] for x in runs), 4),
            "lookup_p95_ms": round(statistics.median(x["p95"] for x in runs), 4),
            "orphan_audit_p50_ms": round(statistics.median(x["audit_p50"] for x in runs), 3),
            "query_plan": runs[0]["plan"],
            "orphan_audit_plan": runs[0]["audit_plan"],
        }
    print(json.dumps(output, indent=2))


if __name__ == "__main__":
    main()
