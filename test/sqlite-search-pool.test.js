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

test('abandoned queued searches are marked for skipping until workers acknowledge them', async () => {
    const pool = setup({ size: 1, maxPending: 2 });
    const first = pool.query(search);
    const controller = new AbortController();
    const second = pool.query(search, { signal: controller.signal });
    await tick();
    const worker = FakeWorker.instances[0];
    const flag = new Int32Array(worker.messages[1].cancelFlag);
    assert.equal(Atomics.load(flag, 0), 0);
    controller.abort();
    assert.equal(Atomics.load(flag, 0), 1);
    await assert.rejects(pool.query(search), { code: 'SEARCH_BUSY' });
    worker.respond(0, { totalCards: 1, rows: [] });
    worker.emit('message', { id: worker.messages[1].id, cancelled: true });
    await first;
    await assert.rejects(second, { name: 'AbortError' });
    await pool.close();
});

test('a search aborted before workers are ready is never dispatched', async () => {
    const pool = setup({ size: 1 });
    const controller = new AbortController();
    const pending = pool.query(search, { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(FakeWorker.instances[0].messages.length, 0);
    await pool.close();
});

test('a real SQLite worker skips a cancelled query queued behind running work', async (t) => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const Database = require('better-sqlite3');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-search-cancel-'));
    const dbPath = path.join(directory, 'cards.db');
    const db = new Database(dbPath);
    db.exec('CREATE TABLE cards (id INTEGER PRIMARY KEY)');
    db.close();
    const pool = createSqliteSearchPool({
        workerPath: path.resolve(__dirname, '../backend/sqlite-search-worker.js'),
        dbPath,
        size: 1,
    });
    t.after(async () => {
        await pool.close();
        fs.rmSync(dbPath, { force: true });
        fs.rmdirSync(directory);
    });
    await pool.warm();
    const running = pool.query({
        countSql: 'WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<2000000) SELECT sum(x) AS cnt FROM n',
        pageSql: 'SELECT 1 AS value',
        countParams: [],
        pageParams: [],
    });
    const controller = new AbortController();
    const queued = pool.query({ ...search, countSql: 'SELECT * FROM missing_table' }, { signal: controller.signal });
    await tick();
    controller.abort();
    await assert.rejects(queued, { name: 'AbortError' });
    assert.equal((await running).totalCards, 2000001000000);
});

test('a stalled worker rejects queued requests and is replaced on demand', async () => {
    const pool = setup({ size: 1, maxPending: 4, stallTimeoutMs: 40 });
    const first = pool.query(search);
    const second = pool.query(search);
    const outcomes = await Promise.allSettled([first, second]);
    assert.ok(outcomes.every((item) => item.status === 'rejected' && item.reason.code === 'SEARCH_BUSY'));
    const recovered = pool.query(search);
    await tick();
    assert.equal(FakeWorker.instances.length, 2);
    FakeWorker.instances[1].respond(0, { totalCards: 1 });
    assert.deepEqual(await recovered, { totalCards: 1 });
    await pool.close();
});

test('a worker that never becomes ready times out', async () => {
    class NeverReady extends EventEmitter { terminate() { return Promise.resolve(0); } }
    const pool = createSqliteSearchPool({ workerPath: 'unused', dbPath: 'unused', size: 1, stallTimeoutMs: 40, WorkerClass: NeverReady });
    await assert.rejects(pool.query(search), { code: 'SEARCH_BUSY' });
    await pool.close();
});
