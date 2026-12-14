'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createFtsRebuilder } = require('../backend/fts-rebuilder');

class FakeWorker extends EventEmitter {
    static instances = [];
    constructor() {
        super();
        this.terminated = false;
        FakeWorker.instances.push(this);
    }
    terminate() { this.terminated = true; return Promise.resolve(0); }
}

function setup() {
    FakeWorker.instances = [];
    return createFtsRebuilder({ workerPath: 'fts-worker.js', dbPath: 'cards.db', WorkerClass: FakeWorker });
}

test('FTS rebuild requests share one worker and return its timing result', async () => {
    const rebuilder = setup();
    const first = rebuilder.rebuild();
    const second = rebuilder.rebuild();
    assert.strictEqual(first, second);
    assert.equal(FakeWorker.instances.length, 1);
    FakeWorker.instances[0].emit('message', { elapsedMs: 42 });
    assert.deepEqual(await first, { elapsedMs: 42 });
    assert.equal(FakeWorker.instances[0].terminated, true);
    await rebuilder.close();
});

test('FTS worker failures reject and later rebuild requests can retry', async () => {
    const rebuilder = setup();
    const first = rebuilder.rebuild();
    const rejected = assert.rejects(first, /disk full/);
    FakeWorker.instances[0].emit('message', { error: 'disk full' });
    await rejected;
    const second = rebuilder.rebuild();
    FakeWorker.instances[1].emit('message', { elapsedMs: 7 });
    assert.deepEqual(await second, { elapsedMs: 7 });
    await rebuilder.close();
});

test('FTS rebuild cancellation stops its connection and closed rebuilders reject new work', async () => {
    const rebuilder = setup();
    const pending = rebuilder.rebuild();
    const rejected = assert.rejects(pending, /cancelled/);
    await rebuilder.cancel();
    await rejected;
    await rebuilder.close();
    await assert.rejects(rebuilder.rebuild(), /closed/);
});
