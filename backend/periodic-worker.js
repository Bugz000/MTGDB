'use strict';

function createPeriodicWorker({ isStopping, sleep, log }) {
    return async function runForever(label, task, { intervalMs, leading = false, retryDelayMs = null, onSleep = null }) {
        log(label + '_WORKER', label + ' background worker initialized.');
        while (!isStopping()) {
            if (!leading) {
                await sleep(intervalMs);
                if (isStopping()) break;
            }
            try {
                await task();
                if (leading) {
                    if (onSleep) onSleep();
                    await sleep(intervalMs);
                }
            } catch (error) {
                log(label + '_ERR', 'Worker iteration failed: ' + error.message);
                await sleep(retryDelayMs || intervalMs);
            }
        }
    };
}

module.exports = { createPeriodicWorker };