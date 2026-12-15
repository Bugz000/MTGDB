'use strict';

// Image hits are advisory cache metadata. Batch them to avoid a write per HTTP request.
function createImageHitBuffer({ getDb, withWriteLock, writeHits, log, now = Date.now,
    setTimer = setTimeout, clearTimer = clearTimeout, intervalMs = 250, maxKeys = 2048 }) {
    const pending = new Map();
    let timer = null, inFlight = null, epoch = 0, closed = false;

    function schedule() {
        if (timer || closed || !pending.size) return;
        timer = setTimer(() => { timer = null; void flush(); }, intervalMs);
        timer.unref?.();
    }

    function record(id, type, face) {
        if (closed || !getDb()) return;
        const key = id + ':' + type + ':' + face;
        let row = pending.get(key);
        if (!row) {
            if (pending.size >= maxKeys) { void flush(); if (pending.size >= maxKeys) return; }
            row = { id, type, face, count: 0, at: 0 };
            pending.set(key, row);
        }
        row.count++;
        row.at = now();
        schedule();
    }

    function flush() {
        if (inFlight) return inFlight;
        if (timer) { clearTimer(timer); timer = null; }
        if (!pending.size) return Promise.resolve();
        const rows = [...pending.values()];
        pending.clear();
        const db = getDb(), currentEpoch = epoch;
        inFlight = Promise.resolve().then(() => withWriteLock(async () => {
            if (db && getDb() === db && epoch === currentEpoch) await writeHits(rows);
        })).catch((error) => {
            log('CACHE_ERR', 'Failed to record image hits: ' + error.message);
        }).finally(() => { inFlight = null; schedule(); });
        return inFlight;
    }

    function reset() {
        epoch++;
        pending.clear();
        if (timer) { clearTimer(timer); timer = null; }
    }

    async function close() {
        closed = true;
        if (timer) { clearTimer(timer); timer = null; }
        if (inFlight) await inFlight;
        await flush();
    }

    return { record, flush, reset, close };
}

module.exports = { createImageHitBuffer };
