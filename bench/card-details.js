'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const Database = require('better-sqlite3');
const { SCHEMA_SQL } = require('../backend/schema');
const { readCardDetails } = require('../backend/card-details');
const { createSalesIndexReadGuard } = require('../backend/sales-indexes');
const { createSqliteSearchPool } = require('../backend/sqlite-search-pool');

const sales = Number(process.argv[2] || 500);
const rounds = Number(process.argv[3] || 5);
if (!Number.isSafeInteger(sales) || sales < 1 || sales > 500 ||
    !Number.isSafeInteger(rounds) || rounds < 1 || rounds > 20) throw new Error('Choose 1 to 500 sales and 1 to 20 rounds.');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-detail-bench-'));
const ids = Array.from({ length: 32 }, (_, i) => 'card-' + i);
let db, pool;

async function measure(read) {
    const start = performance.now();
    const heartbeat = new Promise((resolve) => setTimeout(() => resolve(performance.now() - start), 0));
    const bytes = (await Promise.all(ids.map(read))).reduce((sum, item) => sum + item.byteLength, 0);
    const elapsedMs = performance.now() - start;
    return { elapsedMs, heartbeatMs: await heartbeat, bytes };
}
function median(values) {
    const sorted = values.slice().sort((a, b) => a - b);
    return +sorted[Math.floor(sorted.length / 2)].toFixed(2);
}
async function main() {
    const dbPath = path.join(root, 'cards.db');
    db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.exec(SCHEMA_SQL);
    const card = db.prepare('INSERT INTO cards(scryfall_id, name, mtgjson_data, scryfall_data, legalities) VALUES (?, ?, ?, ?, ?)');
    const sale = db.prepare('INSERT INTO manapool_sales(id, scryfall_id, date, price, condition, language, quantity) VALUES (?, ?, ?, ?, ?, ?, ?)');
    db.transaction(() => {
        for (const id of ids) {
            card.run(id, id, '{"example":"card"}', '{}', '{}');
            for (let i = 0; i < sales; i++) sale.run(id + '-' + i, id, i, 1.25, 'NM', 'en', 1);
        }
    })();
    pool = createSqliteSearchPool({
        workerPath: path.join(__dirname, '..', 'backend', 'sqlite-card-details-worker.js'),
        dbPath, size: 2, maxPending: 64,
    });
    const start = performance.now();
    await pool.warm();
    const workerStartupMs = +(performance.now() - start).toFixed(2);
    const guard = createSalesIndexReadGuard();
    const read = db.transaction((id) => readCardDetails(db, id, { withSalesIndexes: guard }));
    const direct = (id) => Buffer.from(JSON.stringify(read(id).body));
    const worker = async (id) => (await pool.query({ cardId: id })).bytes;
    if (!direct(ids[0]).equals(Buffer.from(await worker(ids[0])))) throw new Error('Detail responses differ.');
    const samples = { direct: [], worker: [] };
    for (let i = 0; i < rounds; i++) {
        for (const name of i % 2 ? ['worker', 'direct'] : ['direct', 'worker']) {
            samples[name].push(await measure(name === 'direct' ? direct : worker));
        }
    }
    const summarize = (rows) => ({
        elapsedMs: median(rows.map((r) => r.elapsedMs)),
        heartbeatMs: median(rows.map((r) => r.heartbeatMs)), bytes: rows[0].bytes,
    });
    console.log(JSON.stringify({ benchmark: 'card details', node: process.version, salesPerCard: sales,
        burst: ids.length, rounds, workerStartupMs, direct: summarize(samples.direct), worker: summarize(samples.worker) }, null, 2));
}
main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(async () => {
    await pool?.close();
    db?.close();
    if (path.dirname(path.resolve(root)) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('mtgdb-detail-bench-')) {
        throw new Error('Unexpected temporary directory');
    }
    fs.rmSync(root, { recursive: true, force: true });
});
