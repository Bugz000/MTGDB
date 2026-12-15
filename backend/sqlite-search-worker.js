'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const Database = require('better-sqlite3');
const { registerManaMatchFunction } = require('./schema');
const { createSearchExecutor } = require('./search-execution');


const db = new Database(workerData.dbPath, { readonly: true, fileMustExist: true });
db.pragma('query_only = ON');
db.pragma('busy_timeout = 5000');
registerManaMatchFunction(db);
const executeSearch = createSearchExecutor(db);

parentPort.postMessage({ type: 'ready' });
parentPort.on('message', (query) => {
    try {
        parentPort.postMessage({ id: query.id, ...executeSearch(query, query.cancelFlag) });
    } catch (error) {
        parentPort.postMessage({ id: query.id, error: error.message });
    }
});
