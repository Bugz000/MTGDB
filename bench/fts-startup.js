'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const Database = require('better-sqlite3');
const { createDatabaseMigrations } = require('../backend/migrations');
const { createFtsRebuilder } = require('../backend/fts-rebuilder');

function median(values) {
    const ordered = values.slice().sort((a, b) => a - b);
    return ordered[Math.floor(ordered.length / 2)];
}

function createCardsDatabase(dbPath, rows) {
    const db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.exec(`CREATE TABLE cards (
        scryfall_id TEXT PRIMARY KEY,
        name TEXT,
        type_line TEXT,
        oracle_text TEXT,
        flavor_text TEXT
    )`);
    const insert = db.prepare('INSERT INTO cards VALUES (?, ?, ?, ?, ?)');
    const batch = db.transaction((start, end) => {
        for (let i = start; i < end; i++) {
            insert.run('synthetic-' + i, 'Synthetic Card ' + i, 'Creature — Test',
                i % 10 === 0 ? 'Swift flight grants flying and vigilance.' : 'A steady companion walks the forest.',
                'Synthetic flavor text.');
        }
    });
    for (let start = 0; start < rows; start += 2000) batch(start, Math.min(rows, start + 2000));
    return db;
}

async function measureWithTimerLag(task) {
    let maxTimerLagMs = 0;
    let lastTick = performance.now();
    const timer = setInterval(() => {
        const now = performance.now();
        maxTimerLagMs = Math.max(maxTimerLagMs, now - lastTick - 1);
        lastTick = now;
    }, 1);
    await new Promise((resolve) => setTimeout(resolve, 8));
    maxTimerLagMs = 0;
    lastTick = performance.now();
    const startedAt = performance.now();
    const result = await task();
    const wallMs = Number((performance.now() - startedAt).toFixed(2));
    await new Promise((resolve) => setTimeout(resolve, 4));
    clearInterval(timer);
    return { wallMs, maxTimerLagMs: Number(maxTimerLagMs.toFixed(2)), result };
}

async function runMode({ dbPath, rows, workerPath, useWorker }) {
    let db = createCardsDatabase(dbPath, rows);
    const migrations = createDatabaseMigrations({ getDb: () => db, log: () => {}, auditLog: () => {} });
    assert.equal(migrations.ensureFtsIndex({ rebuild: false }), true);
    let measured;
    let ftsWorkerMs = null;
    let rebuilder = null;

    try {
        if (useWorker) {
            db.close();
            db = null;
            rebuilder = createFtsRebuilder({ workerPath, dbPath });
            measured = await measureWithTimerLag(() => rebuilder.rebuild());
            ftsWorkerMs = measured.result.elapsedMs;
            db = new Database(dbPath, { readonly: true, fileMustExist: true });
        } else {
            measured = await measureWithTimerLag(() => db.prepare(`
                INSERT INTO cards_fts(rowid, name, type_line, oracle_text, flavor_text)
                SELECT rowid, name, type_line, oracle_text, flavor_text FROM cards
            `).run());
        }

        const indexedDocuments = db.prepare('SELECT COUNT(*) AS count FROM cards_fts_docsize').get().count;
        const matches = db.prepare('SELECT COUNT(*) AS count FROM cards_fts WHERE cards_fts MATCH ?').get('swift*').count;
        return { ...measured, ftsWorkerMs, indexedDocuments, matches };
    } finally {
        if (rebuilder) await rebuilder.close();
        if (db && db.open) db.close();
    }
}

async function main() {
    const rows = Math.max(1000, Number(process.argv[2]) || 120000);
    const samples = Math.max(1, Number(process.argv[3]) || 3);
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-fts-startup-'));
    const workerPath = path.join(__dirname, '..', 'backend', 'fts-rebuild-worker.js');
    const synchronous = [];
    const worker = [];

    try {
        for (let sample = 0; sample < samples; sample++) {
            synchronous.push(await runMode({
                dbPath: path.join(tempDir, `sync-${sample}.db`), rows, workerPath, useWorker: false,
            }));
            worker.push(await runMode({
                dbPath: path.join(tempDir, `worker-${sample}.db`), rows, workerPath, useWorker: true,
            }));
        }

        for (let sample = 0; sample < samples; sample++) {
            assert.equal(synchronous[sample].indexedDocuments, rows);
            assert.equal(worker[sample].indexedDocuments, rows);
            assert.equal(worker[sample].matches, synchronous[sample].matches);
        }

        const report = (runs) => ({
            medianWallMs: median(runs.map((run) => run.wallMs)),
            medianMaxTimerLagMs: median(runs.map((run) => run.maxTimerLagMs)),
        });
        process.stdout.write(JSON.stringify({
            node: process.version,
            sqliteVersion: DatabaseSqliteVersion(),
            rows,
            samples,
            synchronous: report(synchronous),
            worker: {
                ...report(worker),
                medianSqlWorkMs: median(worker.map((run) => run.ftsWorkerMs)),
            },
            matches: synchronous[0].matches,
            note: 'Temporary local SQLite databases; timings exclude card-row import and measure FTS backfill only.',
        }) + '\n');
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
}

function DatabaseSqliteVersion() {
    const db = new Database(':memory:');
    const version = db.prepare('SELECT sqlite_version() AS version').get().version;
    db.close();
    return version;
}

main().catch((error) => {
    process.stderr.write(String(error.stack || error) + '\n');
    process.exitCode = 1;
});
