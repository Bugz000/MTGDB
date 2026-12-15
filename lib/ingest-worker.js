'use strict';

const { parentPort } = require('node:worker_threads');

process.env.MTG_SUPERVISED = '1';
process.env.MTG_HEADLESS = '1';

const service = require('../server.js');

parentPort.on('message', (message) => {
    if (message.type === 'shutdown') {
        service.requestWorkerShutdown();
        return;
    }
    if (message.type !== 'action') return;
    try {
        const accepted = service.triggerBackgroundAction(message.action);
        parentPort.postMessage({ type: 'action-result', action: message.action, accepted });
    } catch (error) {
        parentPort.postMessage({ type: 'log', tag: 'IMPORT_WORKER_ERR', message: error.message });
    }
});

service.runImportWorker().catch((error) => {
    parentPort.postMessage({ type: 'fatal', error: error.stack || error.message });
    setImmediate(() => process.exit(1));
});
