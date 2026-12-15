'use strict';

const fs = require('node:fs');
const Database = require('better-sqlite3');
const { parentPort, workerData } = require('node:worker_threads');

let db;
try {
    fs.copyFileSync(workerData.snapshotPath, workerData.dbPath);
    db = new Database(workerData.dbPath, { readonly: true, fileMustExist: true });
    const result = db.prepare('PRAGMA integrity_check(1)').get();
    const integrity = { ok: !!result && Object.values(result)[0] === 'ok', result };
    db.close();
    db = null;
    if (!integrity.ok) throw new Error(`Restored snapshot failed integrity_check: ${JSON.stringify(integrity.result)}`);
    parentPort.postMessage({ integrity });
} catch (error) {
    try { if (db && db.open) db.close(); } catch { /* preserve the restore error */ }
    parentPort.postMessage({ error: error.message });
}
