'use strict';

function delay(milliseconds) {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

class RateLimiter {
    constructor({ maxConcurrent = 1, minIntervalMs = 0, lanes = ['default'], now = Date.now, sleep = delay } = {}) {
        this.maxConcurrent = maxConcurrent;
        this.minIntervalMs = minIntervalMs;
        this.lanes = lanes;
        this.now = now;
        this.sleep = sleep;
        this.queues = new Map(lanes.map((lane) => [lane, []]));
        this.active = 0;
        this.lastStartedAt = 0;
    }

    acquire(lane = this.lanes[0]) {
        let queuedLane = this.queues.has(lane) ? lane : this.lanes[0];
        let attempt;
        const promise = new Promise((resolve) => {
            attempt = async () => {
                const wait = Math.max(0, this.minIntervalMs - (this.now() - this.lastStartedAt));
                if (wait > 0) {
                    await this.sleep(wait);
                    return attempt();
                }
                if (this.active < this.maxConcurrent) {
                    this.active++;
                    this.lastStartedAt = this.now();
                    let released = false;
                    resolve(() => {
                        if (released) return;
                        released = true;
                        this._release();
                    });
                } else {
                    this.queues.get(queuedLane).push(attempt);
                }
            };
            attempt();
        });
        // A queued background image may become an urgent request before it starts.
        promise.promote = () => {
            const urgent = this.lanes[0];
            if (queuedLane === urgent) return;
            const queue = this.queues.get(queuedLane);
            const index = queue.indexOf(attempt);
            if (index !== -1) {
                queue.splice(index, 1);
                this.queues.get(urgent).push(attempt);
            }
            queuedLane = urgent;
        };
        return promise;
    }

    _release() {
        this.active = Math.max(0, this.active - 1);
        for (const lane of this.lanes) {
            const queue = this.queues.get(lane);
            if (queue && queue.length > 0) { queue.shift()(); return; }
        }
    }
}

module.exports = { RateLimiter };
