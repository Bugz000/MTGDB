'use strict';

/**
 * FIFO lock for bulk write pipelines. SQLite allows one writer at a time;
 * serializing imports avoids competing transactions and busy waits while WAL
 * readers continue to serve HTTP queries. Source downloads happen before the
 * lock is acquired.
 */
class AsyncMutex {
    constructor(onChange = null) {
        this._queue = Promise.resolve();
        this._depth = 0;
        this.onChange = onChange;
    }
    /** Waiters currently queued behind the holder. */
    get queueDepth() { return Math.max(0, this._depth - 1); }
    _changed() { if (this.onChange) { try { this.onChange(this.queueDepth); } catch (e) { /* observer must never break the lock */ } } }
    acquire() {
        let releaseFn;
        const nextTurn = new Promise((resolve) => { releaseFn = resolve; });
        const waitFor = this._queue;
        this._depth++;
        this._changed();
        this._queue = this._queue.then(() => nextTurn);
        return waitFor.then(() => {
            let released = false;
            return () => {
                if (released) return;
                released = true;
                this._depth = Math.max(0, this._depth - 1);
                this._changed();
                releaseFn();
            };
        });
    }
}

module.exports = { AsyncMutex };
