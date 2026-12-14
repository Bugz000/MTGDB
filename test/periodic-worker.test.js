'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPeriodicWorker } = require('../backend/periodic-worker');

function makeWorker({ isStopping, sleep, logs = [] }) {
    return createPeriodicWorker({ isStopping, sleep, log: (...args) => logs.push(args) });
}

test('non-leading workers wait before the first run and between cycles', async () => {
    let stopping = false;
    let runs = 0;
    const waits = [];
    const runForever = makeWorker({
        isStopping: () => stopping,
        sleep: async (ms) => { waits.push(ms); if (waits.length === 2) stopping = true; },
    });

    await runForever('SYNC', async () => { runs++; }, { intervalMs: 25 });

    assert.equal(runs, 1);
    assert.deepEqual(waits, [25, 25]);
});

test('leading workers run immediately and report their normal sleep', async () => {
    let stopping = false;
    let runs = 0;
    const waits = [];
    const sleepLogs = [];
    const runForever = makeWorker({
        isStopping: () => stopping,
        sleep: async (ms) => { waits.push(ms); stopping = true; },
    });

    await runForever('LED', async () => { runs++; }, {
        intervalMs: 100,
        leading: true,
        onSleep: () => sleepLogs.push('slept next'),
    });

    assert.equal(runs, 1);
    assert.deepEqual(waits, [100]);
    assert.deepEqual(sleepLogs, ['slept next']);
});

test('failed iterations log and use the shorter retry delay', async () => {
    let stopping = false;
    const waits = [];
    const logs = [];
    const runForever = makeWorker({
        isStopping: () => stopping,
        sleep: async (ms) => { waits.push(ms); stopping = true; },
        logs,
    });

    await runForever('RETRY', async () => { throw new Error('temporary'); }, {
        intervalMs: 1000,
        leading: true,
        retryDelayMs: 30,
    });

    assert.deepEqual(waits, [30]);
    assert.deepEqual(logs, [
        ['RETRY_WORKER', 'RETRY background worker initialized.'],
        ['RETRY_ERR', 'Worker iteration failed: temporary'],
    ]);
});

test('the next iteration does not overlap an in-flight task', async () => {
    let resolveTask;
    let runs = 0;
    let sleeps = 0;
    let stopping = false;
    const runForever = makeWorker({
        isStopping: () => stopping,
        sleep: async () => { sleeps++; stopping = true; },
    });

    const loop = runForever('SERIAL', () => {
        runs++;
        return new Promise((resolve) => { resolveTask = resolve; });
    }, { intervalMs: 5, leading: true });

    assert.equal(runs, 1);
    assert.equal(sleeps, 0);
    resolveTask();
    await new Promise(setImmediate);
    assert.equal(sleeps, 1);
    await loop;
    assert.equal(runs, 1);
});