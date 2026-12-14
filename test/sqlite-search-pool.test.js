'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createSqliteSearchPool } = require('../backend/sqlite-search-pool');

class FakeWorker extends EventEmitter {
    static instances = [];
    constructor() {
        super();
        this.messages = [];
        FakeWorker.instances.push(this);
        queueMicrotask(() => this.emit('message', { type: 'ready' }));
    }
    postMessage(message) { this.messages.push(message); }
    respond(index, result) { this.emit('message', { id: this.messages[index].id, result }); }
    terminate() { return Promise.resolve(0); }
}

function setup(options = {}) {
    FakeWorker.instances = [];
    return createSqliteSearchPool({ workerPath: 'worker.js', dbPath: 'cards.db', WorkerClass: FakeWorker, ...options });
}

function tick() { return new Promise((resolve) => setImmediate(resolve)); }

const search = { countSql: 'SELECT COUNT(*) AS cnt FROM cards', pageSql: 'SELECT name FROM cards', countParams: [], pageParams: [] };

test('search pool starts workers lazily and sends requests to the least-pending worker', async () => {
    const pool = setup({ size: 2 });
    const first = pool.query(search);
    await tick();
    const second = pool.query(search);
    const third = pool.query(search);
    await tick();

    assert.equal(FakeWorker.instances.length, 2);
    assert.equal(FakeWorker.instances[0].messages.length, 2);
    assert.equal(FakeWorker.instances[1].messages.length, 1);
    FakeWorker.instances[0].respond(0, { totalCards: 1, rows: [] });
    FakeWorker.instances[1].respond(0, { totalCards: 2, rows: [] });
    FakeWorker.instances[0].respond(1, { totalCards: 3, rows: [] });
    assert.deepEqual(await Promise.all([first, second, third]), [
        { totalCards: 1, rows: [] }, { totalCards: 2, rows: [] }, { totalCards: 3, rows: [] },
    ]);
    await pool.close();
});

test('search pool bounds queued work with a retryable busy error', async () => {
    const pool = setup({ size: 1, maxPending: 1 });
    const pending = pool.query(search);
    await tick();
    await assert.rejects(pool.query(search), { code: 'SEARCH_BUSY' });
    FakeWorker.instances[0].respond(0, { totalCards: 0, rows: [] });
    await pending;
    await pool.close();
});

test('search pool rejects work on worker failure and starts a replacement for the next request', async () => {
    const pool = setup({ size: 1 });
    const pending = pool.query(search);
    await tick();
    FakeWorker.instances[0].emit('error', new Error('worker crashed'));
    await assert.rejects(pending, /worker crashed/);

    const recovered = pool.query(search);
    await tick();
    assert.equal(FakeWorker.instances.length, 2);
    FakeWorker.instances[1].respond(0, { totalCards: 7, rows: [] });
    assert.deepEqual(await recovered, { totalCards: 7, rows: [] });
    await pool.close();
});

test('search pool reset terminates current connections and reopens them on demand', async () => {
    const pool = setup({ size: 1 });
    const first = pool.query(search);
    await tick();
    FakeWorker.instances[0].respond(0, { totalCards: 1, rows: [] });
    await first;
    await pool.reset();

    const second = pool.query(search);
    await tick();
    assert.equal(FakeWorker.instances.length, 2);
    FakeWorker.instances[1].respond(0, { totalCards: 2, rows: [] });
    assert.deepEqual(await second, { totalCards: 2, rows: [] });
    await pool.close();
});
