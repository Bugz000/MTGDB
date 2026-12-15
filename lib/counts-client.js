'use strict';

const { Worker } = require('node:worker_threads');

function createCountsClient({ workerPath, dbPath, refreshIntervalMs = 900_000, onCounts, onError, WorkerClass = Worker, now = Date.now }) {
    let worker = null;
    let inFlight = false;
    let closed = false;
    let lastStartedAt = -Infinity;
    let nextId = 0;
    let activeId = 0;

    function start() {
        if (worker || closed) return;
        let current;
        try {
            current = new WorkerClass(workerPath, { workerData: { dbPath } });
        } catch (error) {
            onError?.(error);
            return;
        }
        worker = current;
        current.on('message', (message) => {
            if (worker !== current || message.id !== activeId) return;
            inFlight = false;
            if (message.error) {
                onError?.(new Error(message.error));
                return;
            }
            try { onCounts?.(message.counts); } catch (error) { onError?.(error); }
        });
        current.on('error', (error) => {
            if (worker !== current) return;
            inFlight = false;
            worker = null;
            onError?.(error);
            current.terminate().catch(() => {});
        });
        current.on('exit', (code) => {
            if (worker !== current) return;
            worker = null;
            inFlight = false;
            if (code !== 0 && !closed) onError?.(new Error(`Counts worker exited with code ${code}`));
        });
        current.unref?.();
    }

    function request({ force = false } = {}) {
        if (closed || inFlight || (!force && now() - lastStartedAt < refreshIntervalMs)) return false;
        start();
        if (!worker) return false;
        activeId = ++nextId;
        inFlight = true;
        lastStartedAt = now();
        const current = worker;
        try {
            current.postMessage({ id: activeId });
            return true;
        } catch (error) {
            inFlight = false;
            if (worker === current) worker = null;
            onError?.(error);
            current.terminate?.().catch(() => {});
            return false;
        }
    }

    async function reset() {
        inFlight = false;
        const current = worker;
        worker = null;
        if (current) {
            try { await current.terminate(); } catch { /* the connection is already unusable */ }
        }
    }

    async function close() {
        closed = true;
        await reset();
    }

    return { request, reset, close };
}

module.exports = { createCountsClient };
