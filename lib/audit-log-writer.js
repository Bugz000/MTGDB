'use strict';

// Audit entries are durable when the writer is healthy; bound the queue during database outages.
function createAuditLogWriter({ getDb, withWriteLock, writeRows, log, maxPending = 4096, batchSize = 256 }) {
    let rows = [], owner = null, epoch = 0, inFlight = null, scheduled = null, closed = false, overflow = false;

    function schedule() {
        if (scheduled || closed || !rows.length || inFlight) return;
        scheduled = setImmediate(() => { scheduled = null; void flush(); });
        scheduled.unref?.();
    }

    function record(level, tag, message) {
        const db = getDb();
        if (closed || !db) return;
        if (owner && owner !== db) reset();
        owner = db;
        if (rows.length >= maxPending) {
            if (!overflow) log('AUDIT_LOG_ERR', 'Audit queue full; dropping entries until the writer catches up.');
            overflow = true;
            return;
        }
        rows.push([Date.now(), level, tag, String(message).substring(0, 4000)]);
        schedule();
    }

    function flush() {
        if (inFlight) return inFlight;
        if (scheduled) { clearImmediate(scheduled); scheduled = null; }
        if (!rows.length) return Promise.resolve();
        const batch = rows.splice(0, batchSize), db = owner, currentEpoch = epoch;
        if (rows.length < maxPending) overflow = false;
        inFlight = Promise.resolve().then(() => withWriteLock(async () => {
            if (db && getDb() === db && currentEpoch === epoch) await writeRows(batch);
        })).catch((error) => {
            log('AUDIT_LOG_ERR', 'Failed to persist audit entries: ' + error.message);
        }).finally(() => { inFlight = null; schedule(); });
        return inFlight;
    }

    async function drain() {
        while (inFlight || rows.length) await flush();
    }

    function reset() {
        epoch++;
        rows = [];
        owner = null;
        overflow = false;
        if (scheduled) { clearImmediate(scheduled); scheduled = null; }
    }

    async function close() {
        closed = true;
        if (scheduled) { clearImmediate(scheduled); scheduled = null; }
        await drain();
    }

    return { record, flush, drain, reset, close };
}

function applyAuditChanges(db, { operation, rows, retention }) {
    if (operation === 'audit-rows') {
        const insert = db.prepare('INSERT INTO audit_log (ts, level, tag, message) VALUES (?, ?, ?, ?)');
        db.transaction((entries) => { for (const row of entries) insert.run(...row); }).immediate(rows);
        return rows.length;
    }
    if (operation === 'audit-maintenance') {
        let checkpointError = null;
        try { db.pragma('wal_checkpoint(PASSIVE)'); }
        catch (error) { checkpointError = error.message; }
        const trim = db.transaction(() => {
            const count = db.prepare('SELECT COUNT(*) AS cnt FROM audit_log').get().cnt;
            const excess = Math.max(0, count - retention);
            if (excess) db.prepare('DELETE FROM audit_log WHERE id IN (SELECT id FROM audit_log ORDER BY id ASC LIMIT ?)').run(excess);
            return excess;
        });
        return { trimmed: trim.immediate(), checkpointError };
    }
    throw new Error('Unknown audit operation.');
}

module.exports = { createAuditLogWriter, applyAuditChanges };
