'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const Database = require('better-sqlite3');
const { readCardDump } = require('./card-dump');
const { createSalesIndexReadGuard } = require('./sales-indexes');
const { createCardDocumentReader } = require('./card-document-store');

const db = new Database(workerData.dbPath, { readonly: true, fileMustExist: true });
db.pragma('query_only = ON');
db.pragma('busy_timeout = 5000');
const withSalesIndexes = createSalesIndexReadGuard();
const documents = createCardDocumentReader({ dbPath: workerData.dbPath, onError: (error) => console.error('Card document store:', error.message) });
const read = db.transaction((id, isCancelled) => readCardDump(db, id, { readCard: documents.read, withSalesIndexes, isCancelled }));
const encoder = new TextEncoder();

parentPort.postMessage({ type: 'ready' });
parentPort.on('message', ({ id, cardId, cancelFlag }) => {
    const flag = cancelFlag && new Int32Array(cancelFlag);
    const cancelled = () => flag && Atomics.load(flag, 0) !== 0;
    try {
        if (cancelled()) return parentPort.postMessage({ id, cancelled: true });
        const result = read(cardId, flag ? cancelled : undefined);
        if (cancelled()) return parentPort.postMessage({ id, cancelled: true });
        if (result.status !== 200) return parentPort.postMessage({ id, result });
        // Encode here so large dumps do not block the HTTP event loop.
        const bytes = encoder.encode(JSON.stringify(result.body));
        if (cancelled()) return parentPort.postMessage({ id, cancelled: true });
        parentPort.postMessage({ id, result: { status: 200, bytes } }, [bytes.buffer]);
    } catch (error) {
        parentPort.postMessage({ id, error: error.message });
    }
});
