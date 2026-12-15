'use strict';

function delay(milliseconds) {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

class RateLimiter {
    constructor({ maxConcurrent = 1, minIntervalMs = 0, lanes = ['default'], now = Date.now, sleep = delay } = {}) {
        this.maxConcurrent = Math.max(1, Math.trunc(maxConcurrent) || 1);
        this.minIntervalMs = Math.max(0, minIntervalMs);
        this.lanes = lanes.length ? lanes : ['default'];
        this.now = now;
        this.sleep = sleep;
        this.queues = new Map(this.lanes.map((lane) => [lane, []]));
        this.active = 0;
        this.lastStartedAt = -Infinity;
        this.waiting = false;
    }

    acquire(lane = this.lanes[0]) {
        const entry = { lane: this.queues.has(lane) ? lane : this.lanes[0], started: false };
        const promise = new Promise((resolve, reject) => {
            entry.resolve = resolve;
            entry.reject = reject;
            this.queues.get(entry.lane).push(entry);
            this._drain();
        });
        // Promotion also works while the shared start-interval timer is waiting.
        promise.promote = () => {
            const urgent = this.lanes[0];
            if (entry.started || entry.lane === urgent) return;
            const queue = this.queues.get(entry.lane);
            const index = queue.indexOf(entry);
            if (index === -1) return;
            queue.splice(index, 1);
            entry.lane = urgent;
            this.queues.get(urgent).push(entry);
            this._drain();
        };
        return promise;
    }

    _drain() {
        while (this.active < this.maxConcurrent) {
            const queue = this.lanes.map((lane) => this.queues.get(lane)).find((items) => items.length);
            if (!queue) return;
            const wait = this.minIntervalMs > 0 ? this.minIntervalMs - (this.now() - this.lastStartedAt) : 0;
            if (wait > 0) {
                if (!this.waiting) {
                    this.waiting = true;
                    let sleep;
                    try { sleep = this.sleep(wait); } catch (error) { this._failQueued(error); return; }
                    Promise.resolve(sleep).then(() => {
                        this.waiting = false;
                        this._drain();
                    }, (error) => this._failQueued(error));
                }
                return;
            }
            const entry = queue.shift();
            entry.started = true;
            this.active++;
            this.lastStartedAt = this.now();
            let released = false;
            entry.resolve(() => {
                if (released) return;
                released = true;
                this.active--;
                this._drain();
            });
        }
    }

    _failQueued(error) {
        this.waiting = false;
        for (const queue of this.queues.values()) {
            for (const entry of queue.splice(0)) entry.reject(error);
        }
    }
}

module.exports = { RateLimiter };
