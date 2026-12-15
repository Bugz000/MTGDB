'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const Database = require('better-sqlite3');
const { readImageAuditSnapshot } = require('./image-audit-read');

const db = new Database(workerData.dbPath, { readonly: true, fileMustExist: true });
db.pragma('query_only = ON');
db.pragma('busy_timeout = 5000');
const read = db.transaction((options) => readImageAuditSnapshot(db, options));

parentPort.postMessage({ type: 'ready' });
parentPort.on('message', ({ id, budget, targetFraction, remaining, cancelFlag }) => {
    const flag = cancelFlag && new Int32Array(cancelFlag);
    try {
        if (flag && Atomics.load(flag, 0)) return parentPort.postMessage({ id, cancelled: true });
        const result = read({ budget, targetFraction, remaining });
        parentPort.postMessage({ id, result });
    } catch (error) {
        parentPort.postMessage({ id, error: error.message });
    }
});
