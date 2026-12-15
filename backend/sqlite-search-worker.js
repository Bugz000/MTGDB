'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const Database = require('better-sqlite3');
const { registerManaMatchFunction } = require('./schema');
const { createStatementCache } = require('./statement-cache');

const db = new Database(workerData.dbPath, { readonly: true, fileMustExist: true });
db.pragma('query_only = ON');
db.pragma('busy_timeout = 5000');
registerManaMatchFunction(db);
const statementFor = createStatementCache({ maxEntries: 128 });

parentPort.postMessage({ type: 'ready' });
parentPort.on('message', ({ id, countSql, pageSql, countParams, pageParams, cancelFlag }) => {
    if (cancelFlag && Atomics.load(new Int32Array(cancelFlag), 0)) {
        parentPort.postMessage({ id, cancelled: true });
        return;
    }
    try {
        const totalCards = statementFor(db, countSql).get(...countParams).cnt;
        const rows = statementFor(db, pageSql).all(...pageParams);
        parentPort.postMessage({ id, result: { totalCards, rows } });
    } catch (error) {
        parentPort.postMessage({ id, error: error.message });
    }
});
