'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const Database = require('better-sqlite3');
const { createCardRepairService } = require('./card-repair');
const { UUID_RE } = require('./card-utils');

const db = new Database(workerData.dbPath, { fileMustExist: true });
db.pragma('busy_timeout = 15000');
parentPort.postMessage({ type: 'ready' });
parentPort.on('message', async ({ id, imageCacheDir, operation }) => {
    if (operation === 'integrity') {
        try { parentPort.postMessage({ id, result: db.pragma('quick_check(1)', { simple: true }) }); }
        catch (error) { parentPort.postMessage({ id, error: error.message }); }
        return;
    }
    const messages = [];
    try {
        const repair = createCardRepairService({
            getDb: () => db, imageCacheDir, uuidRegex: UUID_RE,
            log: (tag, message) => messages.push([tag, message]),
        });
        const actions = repair.purgeOrphans() + repair.purgeMalformedCards() + await repair.reconcileImageCacheRows();
        parentPort.postMessage({ id, result: { actions, messages } });
    } catch (error) {
        parentPort.postMessage({ id, error: error.message });
    }
});
