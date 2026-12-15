'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { performance } = require('node:perf_hooks');
const Database = require('better-sqlite3');
const { maintainCardIndexes } = require('./card-index-maintenance');

let db;
try {
    const start = performance.now();
    db = new Database(workerData.dbPath, { fileMustExist: true });
    db.pragma('busy_timeout = 15000');
    maintainCardIndexes(db);
    db.close();
    parentPort.postMessage({ elapsedMs: +(performance.now() - start).toFixed(2) });
} catch (error) {
    try { if (db && db.open) db.close(); } catch { /* preserve the build error */ }
    parentPort.postMessage({ error: error.message });
}
