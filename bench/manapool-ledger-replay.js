'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { JsonlLedger } = require('../backend/jsonl-ledger');
const { createManapoolImportService } = require('../backend/manapool-import');
const { SCHEMA_SQL, DB_PRAGMAS } = require('../backend/schema');

const batchSize = Math.max(1, Number(process.argv[3]) || 25_000);
const sourcePath = process.argv[2] && path.resolve(process.argv[2]);
if (!sourcePath) {
    console.error('Usage: node bench/manapool-ledger-replay.js <ledger.jsonl> [batch-size]');
    process.exit(2);
}

const sourceStat = fs.statSync(sourcePath);
if (!sourceStat.isFile() || sourceStat.size === 0) throw new Error('Ledger must be a non-empty file.');
const modulePath = process.env.MTG_BENCH_SQLITE_MODULE;
const Database = modulePath ? require(path.resolve(modulePath)) : require('better-sqlite3');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-ledger-replay-'));
const dbPath = path.join(tempDir, 'cards.db');
let db;

async function main() {
    const metrics = { transactionMs: 0, indexBuildMs: 0, indexDropMs: 0, walCheckpointMs: 0, batches: 0 };
    const started = performance.now();
    let progressRows = 0;

    class ProgressLedger extends JsonlLedger {
        replay(onRow) {
            const replayStarted = performance.now();
            return super.replay((row) => {
                onRow(row);
                progressRows++;
                if (progressRows % 5_000_000 === 0) {
                    const elapsedSeconds = (performance.now() - replayStarted) / 1000;
                    console.log(JSON.stringify({
                        progressRows,
                        elapsedSeconds: Number(elapsedSeconds.toFixed(1)),
                        rowsPerSecond: Math.round(progressRows / elapsedSeconds),
                        heapUsedMiB: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
                    }));
                }
            });
        }
    }

    try {
        db = new Database(dbPath);
        for (const pragma of DB_PRAGMAS) db.pragma(pragma);
        db.exec(SCHEMA_SQL);

        const measuredDb = new Proxy(db, {
            get(target, key) {
                if (key === 'exec') return (sql) => {
                    const before = performance.now();
                    try { return target.exec(sql); }
                    finally {
                        const elapsed = performance.now() - before;
                        if (/CREATE\s+(?:UNIQUE\s+)?INDEX/i.test(sql)) metrics.indexBuildMs += elapsed;
                        if (/DROP\s+INDEX/i.test(sql)) metrics.indexDropMs += elapsed;
                    }
                };
                if (key === 'transaction') return (...args) => {
                    const transaction = target.transaction(...args);
                    return (...params) => {
                        const before = performance.now();
                        try { return transaction(...params); }
                        finally {
                            metrics.transactionMs += performance.now() - before;
                            metrics.batches++;
                        }
                    };
                };
                if (key === 'pragma') return (...args) => {
                    const before = performance.now();
                    try { return target.pragma(...args); }
                    finally { if (/wal_checkpoint/i.test(String(args[0]))) metrics.walCheckpointMs += performance.now() - before; }
                };
                if (key === 'prepare') return (...args) => target.prepare(...args);
                const value = Reflect.get(target, key, target);
                return typeof value === 'function' ? value.bind(target) : value;
            },
        });

        const ledger = new ProgressLedger(sourcePath);
        const importer = createManapoolImportService({
            getDb: () => measuredDb,
            getLedger: () => ledger,
            withImportLock: (_tag, operation) => operation(),
            updateCounts: () => {},
            log: () => {},
            batchSize,
        });
        const replay = await importer.restoreFromLedger();
        const elapsedMs = performance.now() - started;
        const databaseRows = db.prepare('SELECT COUNT(*) AS count FROM manapool_sales').get().count;
        const sqliteVersion = db.prepare('SELECT sqlite_version() AS version').get().version;
        db.close();
        db = null;

        const dbBytes = fs.statSync(dbPath).size;
        const overheadMs = Math.max(0, elapsedMs - metrics.transactionMs - metrics.indexDropMs - metrics.indexBuildMs - metrics.walCheckpointMs);
        console.log(JSON.stringify({
            sourcePath,
            sourceBytes: sourceStat.size,
            sourceGiB: Number((sourceStat.size / 1024 ** 3).toFixed(3)),
            batchSize,
            sqliteVersion,
            rowsRestored: replay.restored,
            malformedJsonlLines: replay.malformed,
            databaseRows,
            batches: metrics.batches,
            elapsedSeconds: Number((elapsedMs / 1000).toFixed(2)),
            rowsPerSecond: Math.round(replay.restored / (elapsedMs / 1000)),
            sourceMiBPerSecond: Number((sourceStat.size / 1024 ** 2 / (elapsedMs / 1000)).toFixed(2)),
            phaseMs: {
                parseReadAndQueueResidual: Math.round(overheadMs),
                sqliteBatchTransactions: Math.round(metrics.transactionMs),
                dropExistingSalesIndexes: Math.round(metrics.indexDropMs),
                buildSalesIndexes: Math.round(metrics.indexBuildMs),
                walCheckpoint: Math.round(metrics.walCheckpointMs),
            },
            temporaryDatabaseBytes: dbBytes,
            note: 'Replays normalized sales rows through the production JSONL reader and batch writer into a disposable SQLite database. It does not include raw ManaPool catalog parsing or row mapping.',
        }));
    } finally {
        if (db) db.close();
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
}

main().catch((error) => {
    console.error(error.stack || error.message);
    process.exitCode = 1;
});
