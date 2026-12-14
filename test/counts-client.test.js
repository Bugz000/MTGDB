'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createCountsClient } = require('../backend/counts-client');

function fakeWorkerFactory() {
    const workers = [];
    class FakeWorker extends EventEmitter {
        constructor(path, options) {
            super();
            this.path = path;
            this.options = options;
            this.messages = [];
            this.terminated = false;
            workers.push(this);
        }
        postMessage(message) { this.messages.push(message); }
        terminate() {
            this.terminated = true;
            this.emit('exit', 1);
            return Promise.resolve(1);
        }
        unref() {}
    }
    return { workers, WorkerClass: FakeWorker };
}

test('counts client sends only one refresh while a scan is running', () => {
    const { workers, WorkerClass } = fakeWorkerFactory();
    const client = createCountsClient({ workerPath: 'worker.js', dbPath: 'cards.db', WorkerClass });
    assert.equal(client.request(), true);
    assert.equal(client.request({ force: true }), false);
    assert.equal(workers.length, 1);
    assert.deepEqual(workers[0].messages, [{ id: 1 }]);
    client.close();
});

test('counts client throttles completed scans and applies results', () => {
    const { workers, WorkerClass } = fakeWorkerFactory();
    const applied = [];
    let clock = 1_000;
    const client = createCountsClient({
        workerPath: 'worker.js',
        dbPath: 'cards.db',
        WorkerClass,
        refreshIntervalMs: 100,
        now: () => clock,
        onCounts: (counts) => applied.push(counts),
    });

    assert.equal(client.request(), true);
    workers[0].emit('message', { id: 1, counts: { salesCount: 42 } });
    assert.deepEqual(applied, [{ salesCount: 42 }]);
    assert.equal(client.request(), false);
    clock += 100;
    assert.equal(client.request(), true);
    assert.deepEqual(workers[0].messages, [{ id: 1 }, { id: 2 }]);
    client.close();
});

test('counts client reports worker errors without getting stuck', () => {
    const { workers, WorkerClass } = fakeWorkerFactory();
    const errors = [];
    const client = createCountsClient({ workerPath: 'worker.js', dbPath: 'cards.db', WorkerClass, onError: (error) => errors.push(error.message) });
    client.request();
    workers[0].emit('message', { id: 1, error: 'database busy' });
    assert.deepEqual(errors, ['database busy']);
    assert.equal(client.request({ force: true }), true);
    client.close();
});

test('counts client replaces a worker that crashes', () => {
    const { workers, WorkerClass } = fakeWorkerFactory();
    const errors = [];
    const client = createCountsClient({ workerPath: 'worker.js', dbPath: 'cards.db', WorkerClass, onError: (error) => errors.push(error.message) });
    client.request();
    workers[0].emit('error', new Error('worker crashed'));
    assert.deepEqual(errors, ['worker crashed']);
    assert.equal(client.request({ force: true }), true);
    assert.equal(workers.length, 2);
    client.close();
});

test('counts client can stop its open reader before database recovery and restart later', async () => {
    const { workers, WorkerClass } = fakeWorkerFactory();
    const client = createCountsClient({ workerPath: 'worker.js', dbPath: 'cards.db', WorkerClass });
    client.request();
    await client.reset();
    assert.equal(workers[0].terminated, true);
    assert.equal(client.request({ force: true }), true);
    assert.equal(workers.length, 2);
    await client.close();
});
