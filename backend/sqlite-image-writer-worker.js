'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const Database = require('better-sqlite3');
const { applyImageChanges } = require('./image-writes');

const db = new Database(workerData.dbPath, { fileMustExist: true });
db.pragma('busy_timeout = 15000');
parentPort.postMessage({ type: 'ready' });
parentPort.on('message', ({ id, operation, values, rows }) => {
    try { parentPort.postMessage({ id, result: applyImageChanges(db, { operation, values, rows }) }); }
    catch (error) { parentPort.postMessage({ id, error: error.message }); }
});
