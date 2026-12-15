'use strict';

// Defer frequent automatic checkpoints during large imports. The WAL remains
// durable. Long-lived readers can delay WAL reuse beyond the target threshold.
function deferBulkWalCheckpoints(db, onError = () => {}) {
    if (typeof db.pragma !== 'function') return () => {};
    let previous;
    try {
        if (db.pragma('journal_mode', { simple: true }) !== 'wal') return () => {};
        const pageSize = Number(db.pragma('page_size', { simple: true }));
        previous = Number(db.pragma('wal_autocheckpoint', { simple: true }));
        if (!Number.isSafeInteger(pageSize) || pageSize <= 0 || !Number.isSafeInteger(previous) || previous <= 0) return () => {};
        const target = Math.floor(256 * 1024 * 1024 / pageSize);
        if (previous >= target) return () => {};
        db.pragma('wal_autocheckpoint = ' + target);
    } catch (error) {
        onError('Could not defer WAL checkpoints: ' + error.message);
        return () => {};
    }

    let finished = false;
    return function finish() {
        if (finished) return;
        finished = true;
        try { db.pragma('wal_autocheckpoint = ' + previous); }
        catch (error) { onError('Could not restore WAL checkpoint policy: ' + error.message); return; }
        try {
            const checkpoint = db.pragma('wal_checkpoint(PASSIVE)')?.[0];
            if (!checkpoint || checkpoint.busy !== 0 || checkpoint.log !== checkpoint.checkpointed) return;
            // Do not wait for readers or writers that arrived after the passive checkpoint.
            const timeout = Number(db.pragma('busy_timeout', { simple: true }));
            try {
                db.pragma('busy_timeout = 0');
                db.pragma('wal_checkpoint(TRUNCATE)');
            } finally {
                if (Number.isSafeInteger(timeout) && timeout >= 0) db.pragma('busy_timeout = ' + timeout);
            }
        } catch (error) { onError('Could not finish the bulk WAL checkpoint: ' + error.message); }
    };
}

module.exports = { deferBulkWalCheckpoints };
