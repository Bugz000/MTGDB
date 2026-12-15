'use strict';

/**
 * Cooperative-yield helper for any stream/readline interface supporting
 * pause()/resume(). Call it at a batch boundary inside a synchronous
 * 'data'/'line' handler: it pauses the source, runs `flushFn`, then resumes
 * on the NEXT event-loop tick. That one-tick gap is enough for pending
 * timers (a 1s UI redraw, a heartbeat ping) and in-flight HTTP requests to
 * run, instead of a several-hundred-thousand-row ingest monopolising the
 * loop and making the process *look* hung while it is working correctly.
 */
function pauseFlushResume(stream, flushFn) {
    try { stream.pause(); } catch (e) { /* some stream-likes can't pause; proceed anyway */ }
    try {
        flushFn();
    } finally {
        setImmediate(() => { try { stream.resume(); } catch (e) { /* noop */ } });
    }
}

/**
 * Accumulates rows and writes them to SQLite in transactions of `size`.
 *
 * Replaces nine copies of the same eight-line dance (`let batch = []` +
 * a db.transaction closure + a length check at the push site + a final
 * leftover flush). A class rather than a function because push/flush share
 * the pending array, the prepared statement, the transaction and the
 * running totals — exactly house rule (b).
 *
 *  - `filter` runs INSIDE the transaction, preserving the semantics of the
 *    rehydration patchers (which check "does this row already exist?" at
 *    flush time, not push time).
 *  - `push(row, stream)` passing a stream routes the flush through
 *    pauseFlushResume so a big ingest stays cooperative.
 *  - `written` counts rows SQLite actually changed, so an
 *    `ON CONFLICT DO NOTHING` insert reports genuinely-new rows — which is
 *    what the ManaPool ledger needs to stay append-only and truthful.
 *  - `skipRowErrors` decides what a single bad row does. FALSE (default)
 *    lets it throw, aborting the transaction so the enclosing
 *    withImportLock rolls the whole ingest back — correct when we just
 *    verified the payload and a failure means something is genuinely wrong.
 *    TRUE counts and skips it — correct when opportunistically salvaging
 *    rows from a possibly-damaged local archive, where losing one record is
 *    much better than losing the whole recovery pass. Both behaviours
 *    existed before; neither is a default that suits every caller.
 *  - `params` maps a queued item to the object actually bound to the
 *    statement, so a caller can queue a richer item than the row itself.
 *    Needed because better-sqlite3 rejects an object carrying keys that
 *    don't match a named parameter — you cannot just staple extra fields
 *    onto the row and hope.
 *  - `onBatchWritten` runs inside the transaction after all accepted rows, so
 *    related batch state rolls back together with the rows on failure.
 *  - `onRowWritten` runs INSIDE the transaction immediately after a row is
 *    written, which is how dependent child rows (a card's tags) get
 *    committed atomically with their parent instead of in a second pass
 *    that a crash could leave half-done.
 */
class BatchWriter {
    constructor(dbHandle, sql, { size = 1000, filter = null, params = null, onRowWritten = null, onBatchWritten = null, onFlush = null, skipRowErrors = false, fallbackSql = null, batchRun = null } = {}) {
        if (batchRun && (filter || params || onRowWritten || skipRowErrors || fallbackSql)) {
            throw new Error('Batch execution cannot be combined with per-row options');
        }
        this.stmt = batchRun ? null : dbHandle.prepare(sql);
        this.fallbackStmt = fallbackSql ? dbHandle.prepare(fallbackSql) : null;
        this.size = size;
        this.filter = filter;
        this.params = params;
        this.onRowWritten = onRowWritten;
        this.onBatchWritten = onBatchWritten;
        this.onFlush = onFlush;
        this.skipRowErrors = skipRowErrors;
        this.rows = [];
        this.written = 0;
        this.skipped = 0;
        this.errors = 0;
        this.tx = dbHandle.transaction((pending) => {
            if (batchRun) {
                const result = batchRun(pending);
                const accepted = result && Array.isArray(result.accepted) ? result.accepted : pending;
                if (accepted.length && this.onBatchWritten) this.onBatchWritten(accepted);
                return { accepted, skipped: pending.length - accepted.length };
            }
            const accepted = [];
            let skipped = 0;
            for (const item of pending) {
                try {
                    if (this.filter && !this.filter(item)) { skipped++; continue; }
                    const params = this.params ? this.params(item) : item;
                    let changes = this.stmt.run(params).changes;
                    if (!changes && this.fallbackStmt) changes = this.fallbackStmt.run(params).changes;
                    if (changes > 0) {
                        accepted.push(item);
                        if (this.onRowWritten) this.onRowWritten(item);
                    } else {
                        skipped++;
                    }
                } catch (err) {
                    if (!this.skipRowErrors) throw err;
                    this.errors++;
                }
            }
            if (accepted.length && this.onBatchWritten) this.onBatchWritten(accepted);
            return { accepted, skipped };
        });
    }
    get pending() { return this.rows.length; }
    /** Queues a row; flushes automatically once `size` is reached. */
    push(row, stream = null) {
        this.rows.push(row);
        if (this.rows.length < this.size) return null;
        return this.flush(stream);
    }
    /** Writes whatever is queued. Returns { accepted, skipped } or null. */
    flush(stream = null) {
        if (this.rows.length === 0) return null;
        const pending = this.rows;
        this.rows = [];
        let result = null;
        const run = () => {
            result = this.tx(pending);
            this.written += result.accepted.length;
            this.skipped += result.skipped;
        };
        if (stream) pauseFlushResume(stream, run); else run();
        if (result && this.onFlush) this.onFlush(result);
        return result;
    }
}


module.exports = { BatchWriter };
