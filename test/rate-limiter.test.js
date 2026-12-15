'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { RateLimiter } = require('../backend/rate-limiter');

test('rate limiter never exceeds its concurrent slot count and release is idempotent', async () => {
    const limiter = new RateLimiter({ maxConcurrent: 2 });
    const releaseFirst = await limiter.acquire();
    const releaseSecond = await limiter.acquire();
    let thirdReady = false;
    const thirdPromise = limiter.acquire().then((release) => { thirdReady = true; return release; });

    assert.equal(limiter.active, 2);
    assert.equal(thirdReady, false);
    releaseFirst();
    const releaseThird = await thirdPromise;
    assert.equal(limiter.active, 2);
    releaseFirst();
    assert.equal(limiter.active, 2);

    releaseSecond();
    releaseThird();
    assert.equal(limiter.active, 0);
});

test('rate limiter enforces the minimum start interval', async () => {
    let now = 1000;
    const waits = [];
    let finishWait;
    const limiter = new RateLimiter({
        maxConcurrent: 1,
        minIntervalMs: 100,
        now: () => now,
        sleep(milliseconds) {
            waits.push(milliseconds);
            return new Promise((resolve) => { finishWait = resolve; });
        },
    });
    const releaseFirst = await limiter.acquire();
    now = 1010;
    const secondPromise = limiter.acquire();

    releaseFirst();
    assert.deepEqual(waits, [90]);
    now = 1100;
    finishWait();
    const releaseSecond = await secondPromise;
    assert.equal(limiter.lastStartedAt, 1100);
    releaseSecond();
});

test('priority lanes release urgent work before queued background work', async () => {
    const limiter = new RateLimiter({ maxConcurrent: 1, lanes: ['urgent', 'background'] });
    const releaseActive = await limiter.acquire('background');
    let backgroundReady = false;
    const backgroundPromise = limiter.acquire('background').then((release) => { backgroundReady = true; return release; });
    const urgentPromise = limiter.acquire('urgent');

    releaseActive();
    const releaseUrgent = await urgentPromise;
    assert.equal(backgroundReady, false);
    releaseUrgent();
    const releaseBackground = await backgroundPromise;
    assert.equal(backgroundReady, true);
    releaseBackground();
    assert.equal(limiter.active, 0);
});

test('unknown lane names safely fall back to the default queue', async () => {
    const limiter = new RateLimiter({ maxConcurrent: 1, lanes: ['urgent', 'background'] });
    const releaseActive = await limiter.acquire('urgent');
    const waiting = limiter.acquire('unknown');
    releaseActive();
    const releaseWaiting = await waiting;
    releaseWaiting();
    assert.equal(limiter.active, 0);
});

test('promoting a queued background request moves it ahead of other background work', async () => {
    const limiter = new RateLimiter({ maxConcurrent: 1, lanes: ['urgent', 'background'] });
    const active = await limiter.acquire('urgent');
    const background = limiter.acquire('background');
    const promoted = limiter.acquire('background');
    const urgent = limiter.acquire('urgent');
    promoted.promote();
    active();
    const releaseUrgent = await urgent;
    releaseUrgent();
    const releasePromoted = await promoted;
    releasePromoted();
    const releaseBackground = await background;
    releaseBackground();
    assert.equal(limiter.active, 0);
});

test('concurrent timer wakes still respect the minimum start interval', async () => {
    let now = 1000;
    const waits = [];
    const limiter = new RateLimiter({
        maxConcurrent: 3, minIntervalMs: 100, now: () => now,
        sleep: () => new Promise((resolve) => waits.push(resolve)),
    });
    const first = await limiter.acquire();
    const second = limiter.acquire();
    const third = limiter.acquire();
    assert.equal(waits.length, 1);
    now = 1100;
    waits.shift()();
    const releaseSecond = await second;
    assert.equal(waits.length, 1);
    now = 1200;
    waits.shift()();
    const releaseThird = await third;
    assert.equal(limiter.lastStartedAt, 1200);
    first(); releaseSecond(); releaseThird();
});

test('urgent and promoted work win while the start timer is waiting', async () => {
    let now = 1000;
    const waits = [];
    const limiter = new RateLimiter({
        maxConcurrent: 3, minIntervalMs: 100, lanes: ['urgent', 'background'], now: () => now,
        sleep: () => new Promise((resolve) => waits.push(resolve)),
    });
    const first = await limiter.acquire('background');
    const background = limiter.acquire('background');
    const promoted = limiter.acquire('background');
    const urgent = limiter.acquire('urgent');
    promoted.promote();
    assert.equal(waits.length, 1);
    now = 1100; waits.shift()();
    const releaseUrgent = await urgent;
    releaseUrgent();
    assert.equal(waits.length, 1);
    now = 1200; waits.shift()();
    const releasePromoted = await promoted;
    now = 1300; waits.shift()();
    const releaseBackground = await background;
    first(); releasePromoted(); releaseBackground();
    assert.equal(limiter.active, 0);
});

test('a failed interval timer rejects queued requests', async () => {
    const limiter = new RateLimiter({
        maxConcurrent: 2, minIntervalMs: 100, now: () => 1000,
        sleep: async () => { throw new Error('timer failed'); },
    });
    const first = await limiter.acquire();
    await assert.rejects(limiter.acquire(), /timer failed/);
    first();
    assert.equal(limiter.active, 0);
});
