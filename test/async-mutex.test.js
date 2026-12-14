'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { AsyncMutex } = require('../backend/async-mutex');

test('mutex grants locks in FIFO order and reports queued waiters', async () => {
    const mutex = new AsyncMutex();
    const order = [];
    const releaseFirst = await mutex.acquire();
    const second = mutex.acquire().then((release) => { order.push('second'); return release; });
    const third = mutex.acquire().then((release) => { order.push('third'); return release; });

    assert.equal(mutex.queueDepth, 2);
    releaseFirst();
    releaseFirst();
    const releaseSecond = await second;
    assert.deepEqual(order, ['second']);
    assert.equal(mutex.queueDepth, 1);

    releaseSecond();
    const releaseThird = await third;
    assert.deepEqual(order, ['second', 'third']);
    assert.equal(mutex.queueDepth, 0);
    releaseThird();
});

test('observer failures and repeated release do not break the lock', async () => {
    const mutex = new AsyncMutex(() => { throw new Error('observer failed'); });
    const release = await mutex.acquire();
    assert.equal(mutex.queueDepth, 0);
    release();
    release();
    assert.equal(mutex.queueDepth, 0);
});
