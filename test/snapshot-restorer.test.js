'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createSnapshotRestorer } = require('../backend/snapshot-restorer');

class FakeWorker extends EventEmitter {
    static instances = [];

    constructor(file, options) {
        super();
        this.file = file;
        this.options = options;
        FakeWorker.instances.push(this);
    }

    terminate() {
        this.terminated = true;
        this.emit('exit', 1);
        return Promise.resolve(1);
    }
}

function makeRestorer() {
    FakeWorker.instances = [];
    return createSnapshotRestorer({ workerPath: '/worker.js', WorkerClass: FakeWorker });
}

test('snapshot restorer passes both paths to the worker and resolves validated integrity', async () => {
    const restorer = makeRestorer();
    const pending = restorer.restore('/backup/cards.db.bak', '/data/cards.db');
    const worker = FakeWorker.instances[0];
    assert.equal(worker.file, '/worker.js');
    assert.deepEqual(worker.options.workerData, { snapshotPath: '/backup/cards.db.bak', dbPath: '/data/cards.db' });

    worker.emit('message', { integrity: { ok: true, result: 'ok' } });
    worker.emit('exit', 0);
    assert.deepEqual(await pending, { ok: true, result: 'ok' });
    await restorer.close();
});

test('snapshot restorer rejects worker errors and nonzero exits', async () => {
    const restorer = makeRestorer();
    const pending = restorer.restore('/backup/cards.db.bak', '/data/cards.db');
    const failure = assert.rejects(pending, /disk failed/);
    FakeWorker.instances[0].emit('error', new Error('disk failed'));
    FakeWorker.instances[0].emit('exit', 1);
    await failure;
    await restorer.close();
});

test('snapshot restorer rejects a successful exit without integrity validation', async () => {
    const restorer = makeRestorer();
    const pending = restorer.restore('/backup/cards.db.bak', '/data/cards.db');
    const failure = assert.rejects(pending, /no integrity result/);
    FakeWorker.instances[0].emit('exit', 0);
    await failure;
    await restorer.close();
});

test('snapshot restorer terminates active workers during shutdown and refuses new work', async () => {
    const restorer = makeRestorer();
    const pending = restorer.restore('/backup/cards.db.bak', '/data/cards.db');
    const failure = assert.rejects(pending, /exited with code 1/);
    const worker = FakeWorker.instances[0];
    await restorer.close();
    await failure;
    assert.equal(worker.terminated, true);
    await assert.rejects(restorer.restore('/another.bak', '/data/cards.db'), /closed/);
});
