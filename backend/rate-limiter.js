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
        return new Promise((resolve) => {
            const attempt = async () => {
                const wait = Math.max(0, this.minIntervalMs - (this.now() - this.lastStartedAt));
                if (wait > 0) await this.sleep(wait);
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
                    (this.queues.get(lane) || this.queues.get(this.lanes[0])).push(attempt);
                }
            };
            attempt();
        });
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
