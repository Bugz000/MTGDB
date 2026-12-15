'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { performance } = require('node:perf_hooks');
const Database = require('better-sqlite3');
const { rebuildFtsIndex } = require('./fts-recovery');

let db;
try {
    const startedAt = performance.now();
    db = new Database(workerData.dbPath, { fileMustExist: true });
    db.pragma('busy_timeout = 15000');
    rebuildFtsIndex(db);
    db.close();
    parentPort.postMessage({ elapsedMs: Number((performance.now() - startedAt).toFixed(2)) });
} catch (error) {
    try { if (db && db.open) db.close(); } catch { /* preserve the rebuild error */ }
    parentPort.postMessage({ error: error.message });
}
