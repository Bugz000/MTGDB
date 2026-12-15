'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const Database = require('better-sqlite3');
const { applyImageChanges } = require('./image-writes');
const { applyAuditChanges } = require('./audit-log-writer');

const db = new Database(workerData.dbPath, { fileMustExist: true });
db.pragma('busy_timeout = 15000');
let syncStateWrite;
parentPort.postMessage({ type: 'ready' });
parentPort.on('message', (message) => {
    const { id, operation, values, rows } = message;
    try {
        let result;
        if (operation === 'sync-state') {
            syncStateWrite ||= db.prepare('INSERT INTO sync_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at');
            result = syncStateWrite.run(...values).changes;
        } else if (operation === 'audit-rows' || operation === 'audit-maintenance') {
            result = applyAuditChanges(db, { operation, rows, retention: message.retention });
        } else {
            result = applyImageChanges(db, { operation, values, rows });
        }
        parentPort.postMessage({ id, result });
    }
    catch (error) { parentPort.postMessage({ id, error: error.message }); }
});
