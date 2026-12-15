'use strict';

const { Worker } = require('node:worker_threads');

function cancelledSearch() {
    const error = new Error('Search request was cancelled');
    error.name = 'AbortError';
    return error;
}

function createSqliteSearchPool({ workerPath, dbPath, size = 4, maxPending, stallTimeoutMs = 0, WorkerClass = Worker }) {
    const workerCount = Math.max(1, Math.trunc(size) || 4);
    const pendingLimit = Math.max(workerCount, Math.trunc(maxPending) || workerCount * 128);
    const slots = Array(workerCount).fill(null);
    let nextId = 0;
    let active = 0;
    let closed = false;

    function stopSlot(slot, error) {
        if (slot.failed) return Promise.resolve();
        slot.failed = true;
        clearTimeout(slot.watchdog);
        if (!slot.readySettled) {
            slot.readySettled = true;
            slot.rejectReady(error);
        }
        for (const request of slot.pending.values()) request.reject(error);
        slot.pending.clear();
        if (slots[slot.index] === slot) slots[slot.index] = null;
        try { return Promise.resolve(slot.worker.terminate()).catch(() => {}); }
        catch { return Promise.resolve(); }
    }

    function watchProgress(slot) {
        clearTimeout(slot.watchdog);
        if (stallTimeoutMs > 0 && (!slot.readySettled || slot.pending.size)) {
            slot.watchdog = setTimeout(() => {
                const error = new Error('Database worker stopped responding. Please retry shortly.');
                error.code = 'SEARCH_BUSY';
                void stopSlot(slot, error);
            }, stallTimeoutMs);
        }
    }

    function startSlot(index) {
        const worker = new WorkerClass(workerPath, { workerData: { dbPath } });
        let resolveReady;
        let rejectReady;
        const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
        const slot = {
            index,
            worker,
            pending: new Map(),
            failed: false,
            watchdog: null,
            readySettled: false,
            ready,
            rejectReady,
        };
        slot.ready.catch(() => {});
        slots[index] = slot;
        watchProgress(slot);

        worker.on('message', (message) => {
            if (slot.failed) return;
            if (message.type === 'ready') {
                if (!slot.readySettled) {
                    slot.readySettled = true;
                    watchProgress(slot);
                    resolveReady();
                }
                return;
            }
            const request = slot.pending.get(message.id);
            if (!request) return;
            slot.pending.delete(message.id);
            watchProgress(slot);
            if (message.cancelled) request.reject(cancelledSearch());
            else if (message.indexing) {
                const error = new Error('Full-text search is being prepared. Please retry shortly.');
                error.code = 'SEARCH_INDEXING';
                request.reject(error);
            }
            else if (message.error) request.reject(new Error(message.error));
            else request.resolve(message.result);
            if (slot.pending.size === 0) worker.unref?.();
        });
        worker.on('error', (error) => { stopSlot(slot, error); });
        worker.on('exit', (code) => {
            if (!slot.failed && !closed) stopSlot(slot, new Error(`Search worker exited with code ${code}`));
        });
        worker.unref?.();
        return slot;
    }

    function slotAt(index) {
        return slots[index] || startSlot(index);
    }

    async function ensureReady() {
        const workers = slots.map((_slot, index) => slotAt(index));
        for (const slot of workers) slot.worker.ref?.();
        try {
            await Promise.all(workers.map((slot) => slot.ready));
            if (closed) throw new Error('Search worker pool is closed');
        } finally {
            for (const slot of workers) if (slot.pending.size === 0) slot.worker.unref?.();
        }
    }

    async function query(search, { signal } = {}) {
        if (closed) throw new Error('Search worker pool is closed');
        if (active >= pendingLimit) {
            const error = new Error('Search queue is full. Please retry shortly.');
            error.code = 'SEARCH_BUSY';
            throw error;
        }
        if (signal?.aborted) throw cancelledSearch();
        const cancelFlag = signal ? new Int32Array(new SharedArrayBuffer(4)) : null;
        const cancel = () => Atomics.store(cancelFlag, 0, 1);
        signal?.addEventListener('abort', cancel, { once: true });
        active++;
        try {
            await ensureReady();
            if (signal?.aborted) throw cancelledSearch();
            const slot = slots.reduce((leastBusy, candidate) =>
                candidate.pending.size < leastBusy.pending.size ? candidate : leastBusy);
            const id = ++nextId;
            const result = await new Promise((resolve, reject) => {
                slot.pending.set(id, { resolve, reject });
                if (slot.pending.size === 1) watchProgress(slot);
                slot.worker.ref?.();
                try { slot.worker.postMessage({ ...search, id, cancelFlag: cancelFlag?.buffer }); }
                catch (error) {
                    slot.pending.delete(id);
                    watchProgress(slot);
                    reject(error);
                }
            });
            if (signal?.aborted) throw cancelledSearch();
            return result;
        } finally {
            signal?.removeEventListener('abort', cancel);
            active--;
        }
    }

    function reset() {
        return Promise.allSettled(slots.filter(Boolean).map((slot) =>
            stopSlot(slot, new Error('Search workers reset after database recovery'))));
    }

    function close() {
        closed = true;
        return Promise.allSettled(slots.filter(Boolean).map((slot) =>
            stopSlot(slot, new Error('Search worker pool is closed'))));
    }

    return { query, warm: ensureReady, reset, close };
}

module.exports = { createSqliteSearchPool };
