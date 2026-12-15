'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { performance } = require('node:perf_hooks');
const Database = require('better-sqlite3');
const { createSqliteSearchPool } = require('../backend/sqlite-search-pool');

if (!isMainThread) {
    const db = new Database(workerData.dbPath);
    db.pragma('busy_timeout = 15000');
    db.exec('BEGIN IMMEDIATE');
    parentPort.postMessage('locked');
    setTimeout(() => { db.exec('COMMIT'); db.close(); parentPort.close(); }, workerData.holdMs);
} else {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-write-contention-'));
    const dbPath = path.join(root, 'cards.db');
    let db, pool;
    async function measure(write) {
        const holder = new Worker(__filename, { workerData: { dbPath, holdMs: 250 } });
        const exited = new Promise((resolve, reject) => { holder.once('exit', resolve); holder.once('error', reject); });
        await new Promise((resolve, reject) => { holder.once('message', resolve); holder.once('error', reject); });
        const start = performance.now();
        const heartbeat = new Promise((resolve) => setTimeout(() => resolve(performance.now() - start), 0));
        await write();
        const elapsedMs = performance.now() - start;
        const heartbeatMs = await heartbeat;
        await exited;
        return { elapsedMs: +elapsedMs.toFixed(2), heartbeatMs: +heartbeatMs.toFixed(2) };
    }
    async function main() {
        db = new Database(dbPath);
        db.pragma('journal_mode = WAL');
        db.pragma('busy_timeout = 15000');
        db.exec(`CREATE TABLE image_cache (
            scryfall_id TEXT, type TEXT, face TEXT, rel_path TEXT, bytes INTEGER, sha256 TEXT,
            cached_at INTEGER, hit_count INTEGER NOT NULL DEFAULT 0, last_hit_at INTEGER,
            PRIMARY KEY (scryfall_id, type, face)
        ); INSERT INTO image_cache(scryfall_id, type, face) VALUES ('card', 'normal', 'front');`);
        const direct = db.prepare('UPDATE image_cache SET hit_count = hit_count + 1 WHERE scryfall_id = ?');
        pool = createSqliteSearchPool({
            workerPath: path.join(__dirname, '..', 'backend', 'sqlite-image-writer-worker.js'), dbPath, size: 1, maxPending: 2,
        });
        await pool.warm();
        const results = { direct: await measure(() => direct.run('card')),
            worker: await measure(() => pool.query({ operation: 'hits', rows: [{ id: 'card', type: 'normal', face: 'front', count: 1, at: 1 }] })) };
        console.log(JSON.stringify({ benchmark: 'image write contention', node: process.version, heldMs: 250, ...results }, null, 2));
    }
    main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(async () => {
        await pool?.close();
        db?.close();
        if (path.dirname(path.resolve(root)) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('mtgdb-write-contention-')) {
            throw new Error('Unexpected temporary directory');
        }
        fs.rmSync(root, { recursive: true, force: true });
    });
}
