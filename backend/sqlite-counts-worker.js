'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const Database = require('better-sqlite3');

const db = new Database(workerData.dbPath, { readonly: true, fileMustExist: true });
db.pragma('busy_timeout = 5000');
db.pragma('query_only = ON');

parentPort.on('message', ({ id }) => {
    try {
        const count = (table) => db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
        const snapshotAt = Date.now();
        const counts = db.transaction(() => ({
            cardCount: count('cards'),
            salesCount: count('manapool_sales'),
            cachedImages: count('image_cache'),
            cardsMissingScryfallData: db.prepare('SELECT COUNT(*) AS count FROM cards WHERE scryfall_synced_at IS NULL').get().count,
            snapshotAt,
        }))();
        parentPort.postMessage({ id, counts });
    } catch (error) {
        parentPort.postMessage({ id, error: error.message });
    }
});

parentPort.on('close', () => db.close());
