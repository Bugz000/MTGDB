'use strict';

function abortError() {
    const error = new Error('Search request was cancelled');
    error.name = 'AbortError';
    return error;
}

/** Share identical in-flight searches; cancel the worker when the last client leaves. */
function createCoalescedSearch(query, { maxEntries = 128 } = {}) {
    const pending = new Map();
    const limit = Math.max(1, Math.trunc(maxEntries) || 128);

    return function readSearch(search, { signal } = {}) {
        if (signal?.aborted) return Promise.reject(abortError());
        const key = JSON.stringify(search);
        let entry = pending.get(key);
        if (!entry) {
            if (pending.size >= limit) return query(search, { signal });
            const controller = new AbortController();
            entry = { controller, clients: 0, settled: false };
            entry.promise = Promise.resolve().then(() => query(search, { signal: controller.signal }));
            pending.set(key, entry);
            const settle = () => {
                entry.settled = true;
                if (pending.get(key) === entry) pending.delete(key);
            };
            entry.promise.then(settle, settle);
        }

        entry.clients++;
        return new Promise((resolve, reject) => {
            let finished = false;
            const finish = (callback, value) => {
                if (finished) return;
                finished = true;
                signal?.removeEventListener('abort', onAbort);
                if (--entry.clients === 0 && !entry.settled) {
                    if (pending.get(key) === entry) pending.delete(key);
                    entry.controller.abort();
                }
                callback(value);
            };
            const onAbort = () => finish(reject, abortError());
            signal?.addEventListener('abort', onAbort, { once: true });
            entry.promise.then((value) => finish(resolve, value), (error) => finish(reject, error));
            if (signal?.aborted) onAbort();
        });
    };
}

module.exports = { createCoalescedSearch };
