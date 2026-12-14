#!/usr/bin/env python3
"""Read-only SQLite baseline for card, search, sales, and count queries."""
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


def measure(connection, sql, parameters, samples, result_kind='rows'):
    plan = connection.execute('EXPLAIN QUERY PLAN ' + sql, parameters).fetchall()
    elapsed_ms = []
    result = None
    for _ in range(samples):
        started = time.perf_counter_ns()
        rows = connection.execute(sql, parameters).fetchall()
        elapsed_ms.append((time.perf_counter_ns() - started) / 1_000_000)
        result = rows[0][0] if result_kind == 'count' and rows else len(rows)
    return {
        'result': result,
        'samples': samples,
        'p50_ms': round(statistics.median(elapsed_ms), 3),
        'p95_ms': round(percentile(elapsed_ms, 0.95), 3),
        'query_plan': plan,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--db', type=Path, default=Path('cache/cards.db'))
    parser.add_argument('--reads', type=int, default=500)
    parser.add_argument('--samples', type=int, default=7)
    args = parser.parse_args()
    db_path = args.db.resolve()
    if not db_path.is_file():
        parser.error(f'database not found: {db_path}')
    if args.reads < 1 or args.samples < 1:
        parser.error('--reads and --samples must be positive')

    connection = sqlite3.connect(str(db_path))
    connection.execute('PRAGMA query_only=ON')
    ids = [row[0] for row in connection.execute('SELECT scryfall_id FROM cards ORDER BY scryfall_id')]
    random.Random(1).shuffle(ids)
    ids = ids[:args.reads]

    point_sql = 'SELECT * FROM cards WHERE scryfall_id = ?'
    point_plan = connection.execute('EXPLAIN QUERY PLAN ' + point_sql, (ids[0],)).fetchall() if ids else []
    point_ms = []
    for card_id in ids:
        started = time.perf_counter_ns()
        connection.execute(point_sql, (card_id,)).fetchone()
        point_ms.append((time.perf_counter_ns() - started) / 1_000_000)

    counts = {}
    for table in ('cards', 'manapool_sales', 'image_cache'):
        started = time.perf_counter()
        counts[table] = {
            'rows': connection.execute(f'SELECT COUNT(*) FROM {table}').fetchone()[0],
            'elapsed_ms': round((time.perf_counter() - started) * 1000, 3),
        }
    started = time.perf_counter()
    counts['cards_missing_scryfall'] = {
        'rows': connection.execute('SELECT COUNT(*) FROM cards WHERE scryfall_synced_at IS NULL').fetchone()[0],
        'elapsed_ms': round((time.perf_counter() - started) * 1000, 3),
    }

    fts_query = '{name}: lightning* OR {type_line oracle_text flavor_text}: lightning*'
    search_where = 'rowid IN (SELECT rowid FROM cards_fts WHERE cards_fts MATCH ?)'
    search_page_sql = (
        'SELECT scryfall_id, oracle_id, illustration_id, name, set_code, set_name, '
        'collector_number, rarity, type_line, mana_cost, cmc, colors, color_identity, power, '
        'toughness, loyalty, oracle_text, price_usd, price_usd_foil, price_eur, released_at, '
        'artist, layout, keywords, foil FROM cards WHERE ' + search_where + ' '
        'ORDER BY CASE WHEN name = ? COLLATE NOCASE THEN 0 '
        'WHEN name LIKE ? COLLATE NOCASE THEN 1 WHEN name LIKE ? COLLATE NOCASE THEN 2 '
        'ELSE 3 END ASC, name COLLATE NOCASE ASC LIMIT 175 OFFSET 0'
    )
    search_page_params = (fts_query, 'lightning', 'lightning%', '%lightning%')
    sample_card = connection.execute(
        'SELECT scryfall_id FROM cards WHERE name = ? COLLATE NOCASE ORDER BY released_at DESC LIMIT 1',
        ('Lightning Bolt',),
    ).fetchone()
    sample_id = sample_card[0] if sample_card else (ids[0] if ids else '')
    sales_sql = (
        'SELECT date, price, condition, foil, language, quantity, source_date '
        'FROM manapool_sales WHERE scryfall_id = ? ORDER BY date DESC LIMIT 500'
    )

    query_benchmarks = {
        'exact_name_count': measure(connection, 'SELECT COUNT(*) FROM cards WHERE name = ? COLLATE NOCASE', ('Lightning Bolt',), args.samples, 'count'),
        'name_contains_count': measure(connection, 'SELECT COUNT(*) FROM cards WHERE name LIKE ? COLLATE NOCASE', ('%Lightning Bolt%',), args.samples, 'count'),
        'free_text_count': measure(connection, 'SELECT COUNT(*) FROM cards WHERE ' + search_where, (fts_query,), args.samples, 'count'),
        'free_text_search_page': measure(connection, search_page_sql, search_page_params, args.samples),
        'card_sales_detail': measure(connection, sales_sql, (sample_id,), args.samples),
    }

    result = {
        'database': str(db_path),
        'size_bytes': db_path.stat().st_size,
        'page_count': connection.execute('PRAGMA page_count').fetchone()[0],
        'freelist_count': connection.execute('PRAGMA freelist_count').fetchone()[0],
        'point_reads': {
            'samples': len(point_ms),
            'p50_ms': round(statistics.median(point_ms), 4) if point_ms else None,
            'p95_ms': round(percentile(point_ms, 0.95), 4) if point_ms else None,
            'max_ms': round(max(point_ms), 4) if point_ms else None,
            'query_plan': point_plan,
        },
        'counts': counts,
        'query_benchmarks': query_benchmarks,
    }
    print(json.dumps(result, indent=2, default=str))
    connection.close()


if __name__ == '__main__':
    main()
