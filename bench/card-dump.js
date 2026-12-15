'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const Database = require('better-sqlite3');
const { readCardDump } = require('../backend/card-dump');
const { createSalesIndexReadGuard } = require('../backend/sales-indexes');
const { createSqliteSearchPool } = require('../backend/sqlite-search-pool');

const count = Number(process.argv[2] || 100000);
if (!Number.isSafeInteger(count) || count < 1 || count > 1000000) throw new Error('Choose 1 to 1000000 sales.');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-dump-bench-'));
let db;
let pool;
async function measure(read) {
    const started = performance.now();
    const heartbeat = new Promise((resolve) => setTimeout(() => resolve(performance.now() - started), 0));
    const bytes = await read();
    const elapsedMs = performance.now() - started;
    const heartbeatMs = await heartbeat;
    return { elapsedMs: +elapsedMs.toFixed(2), heartbeatMs: +heartbeatMs.toFixed(2), bytes: bytes.byteLength };
}
async function main() {
    const dbPath = path.join(root, 'cards.db');
    db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.exec(`
        CREATE TABLE cards (scryfall_id TEXT PRIMARY KEY, oracle_id TEXT, illustration_id TEXT, mtgjson_data TEXT, scryfall_data TEXT, legalities TEXT);
        CREATE TABLE manapool_sales (id TEXT PRIMARY KEY, scryfall_id TEXT, date INTEGER, price REAL, raw_data TEXT);
        CREATE INDEX sales_card_date ON manapool_sales(scryfall_id, date);
        CREATE TABLE image_cache (scryfall_id TEXT);
        CREATE TABLE card_tags (scryfall_id TEXT);
        CREATE TABLE oracle_tags (oracle_id TEXT);
        CREATE TABLE illustration_tags (illustration_id TEXT);
        CREATE TABLE rulings (oracle_id TEXT, published_at TEXT);
        CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
        INSERT INTO cards VALUES ('card', NULL, NULL, '{}', '{}', '{}');
    `);
    const insert = db.prepare('INSERT INTO manapool_sales VALUES (?, ?, ?, ?, ?)');
    const raw = JSON.stringify({ example: 'x'.repeat(100) });
    db.transaction(() => { for (let i = 0; i < count; i++) insert.run(String(i), 'card', i, 1.25, raw); })();
    pool = createSqliteSearchPool({ workerPath: path.join(__dirname, '..', 'backend', 'sqlite-card-dump-worker.js'), dbPath, size: 1, maxPending: 2 });
    const warmStart = performance.now();
    await pool.warm();
    const workerStartupMs = +(performance.now() - warmStart).toFixed(2);
    const guard = createSalesIndexReadGuard();
    const directRead = db.transaction(() => readCardDump(db, 'card', { withSalesIndexes: guard }));
    const direct = await measure(() => Buffer.from(JSON.stringify(directRead().body)));
    const worker = await measure(async () => (await pool.query({ cardId: 'card' })).bytes);
    if (direct.bytes !== worker.bytes) throw new Error('Dump sizes differ.');
    const controller = new AbortController();
    const cancellable = await measure(async () => (await pool.query({ cardId: 'card' }, { signal: controller.signal })).bytes);
    if (direct.bytes !== cancellable.bytes) throw new Error('Cancellable dump size differs.');
    const aborter = new AbortController();
    const started = performance.now();
    const timer = setTimeout(() => aborter.abort(), 5);
    let cancelled = false;
    try { await pool.query({ cardId: 'card' }, { signal: aborter.signal }); }
    catch (error) { if (error.name !== 'AbortError') throw error; cancelled = true; }
    finally { clearTimeout(timer); }
    const cancelMs = +(performance.now() - started).toFixed(2);
    console.log(JSON.stringify({ sales: count, workerStartupMs, direct, worker, cancellable, cancelled, cancelMs }, null, 2));
}
main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(async () => {
    await pool?.close();
    db?.close();
    if (path.dirname(path.resolve(root)) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('mtgdb-dump-bench-')) {
        throw new Error('Unexpected temporary directory');
    }
    fs.rmSync(root, { recursive: true, force: true });
});
