'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const Database = require('better-sqlite3');
const { readImageAuditSnapshot } = require('../backend/image-audit-read');
const { createSqliteSearchPool } = require('../backend/sqlite-search-pool');

const rows = Number(process.argv[2] || 100000);
const rounds = Number(process.argv[3] || 3);
if (!Number.isSafeInteger(rows) || rows < 1 || rows > 1000000 ||
    !Number.isSafeInteger(rounds) || rounds < 1 || rounds > 20) throw new Error('Choose 1 to 1000000 rows and 1 to 20 rounds.');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-image-audit-bench-'));
let db, pool;
async function measure(read) {
    const start = performance.now();
    const heartbeat = new Promise((resolve) => setTimeout(() => resolve(performance.now() - start), 0));
    const result = await read();
    const elapsedMs = performance.now() - start;
    return { result, elapsedMs, heartbeatMs: await heartbeat };
}
function median(values) {
    return +values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)].toFixed(2);
}
async function main() {
    const dbPath = path.join(root, 'cards.db');
    db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.exec('CREATE TABLE image_cache (scryfall_id TEXT, type TEXT, face TEXT, rel_path TEXT, bytes INTEGER, hit_count INTEGER, last_hit_at INTEGER, cached_at INTEGER)');
    const insert = db.prepare('INSERT INTO image_cache VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    db.transaction(() => {
        for (let i = 0; i < rows; i++) insert.run(String(i), 'normal', 'front', i + '.jpg', 1024, i % 10, null, i);
    })();
    pool = createSqliteSearchPool({
        workerPath: path.join(__dirname, '..', 'backend', 'sqlite-image-audit-worker.js'),
        dbPath, size: 1, maxPending: 1,
    });
    const start = performance.now();
    await pool.warm();
    const workerStartupMs = +(performance.now() - start).toFixed(2);
    const options = { budget: Math.floor(rows * 1024 * 0.9), targetFraction: 0.8 };
    const read = db.transaction(() => readImageAuditSnapshot(db, options));
    const expected = read();
    const actual = await pool.query(options);
    require('node:assert/strict').deepEqual(actual, expected);
    const samples = { direct: [], worker: [] };
    for (let i = 0; i < rounds; i++) {
        for (const name of i % 2 ? ['worker', 'direct'] : ['direct', 'worker']) {
            samples[name].push(await measure(name === 'direct' ? read : () => pool.query(options)));
        }
    }
    const summary = (values) => ({
        elapsedMs: median(values.map((v) => v.elapsedMs)), heartbeatMs: median(values.map((v) => v.heartbeatMs)),
    });
    console.log(JSON.stringify({ benchmark: 'image audit read', node: process.version, rows, rounds,
        candidates: expected.candidates.length, workerStartupMs, direct: summary(samples.direct), worker: summary(samples.worker) }, null, 2));
}
main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(async () => {
    await pool?.close();
    db?.close();
    if (path.dirname(path.resolve(root)) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('mtgdb-image-audit-bench-')) {
        throw new Error('Unexpected temporary directory');
    }
    fs.rmSync(root, { recursive: true, force: true });
});
