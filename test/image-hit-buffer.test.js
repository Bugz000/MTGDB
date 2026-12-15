'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createImageHitBuffer } = require('../backend/image-hit-buffer');

test('image hits coalesce and close flushes the last batch', async () => {
    const writes = [], timers = [];
    let now = 10;
    const buffer = createImageHitBuffer({
        getDb: () => db, withWriteLock: (fn) => fn(), writeHits: async (rows) => writes.push(rows),
        log: () => {}, now: () => now++, setTimer: (fn) => { timers.push(fn); return 1; }, clearTimer: () => {},
    });
    const db = {};
    for (let i = 0; i < 1000; i++) buffer.record('card', 'normal', 'front');
    assert.equal(timers.length, 1);
    await buffer.flush();
    assert.deepEqual(writes[0], [{ id: 'card', type: 'normal', face: 'front', count: 1000, at: 1009 }]);
    buffer.record('other', 'small', 'front');
    await buffer.close();
    buffer.record('ignored', 'small', 'front');
    assert.equal(writes.length, 2);
    assert.equal(writes[1][0].id, 'other');
});

test('reset drops a flush waiting for the write lock', async () => {
    let release, writes = 0;
    const gate = new Promise((resolve) => { release = resolve; });
    const db = {};
    const buffer = createImageHitBuffer({
        getDb: () => db, withWriteLock: async (fn) => { await gate; return fn(); },
        writeHits: async () => { writes++; }, log: () => {}, setTimer: () => 1, clearTimer: () => {},
    });
    buffer.record('card', 'normal', 'front');
    const flushing = buffer.flush();
    buffer.reset();
    release();
    await flushing;
    assert.equal(writes, 0);
    await buffer.close();
});

test('hits arriving during a flush are preserved for the next batch', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const writes = [], db = {};
    const buffer = createImageHitBuffer({
        getDb: () => db, withWriteLock: (fn) => fn(),
        writeHits: async (rows) => { writes.push(rows); if (writes.length === 1) await gate; },
        log: () => {}, setTimer: () => 1, clearTimer: () => {},
    });
    buffer.record('card', 'normal', 'front');
    const flushing = buffer.flush();
    await new Promise((resolve) => setImmediate(resolve));
    buffer.record('card', 'normal', 'front');
    release();
    await flushing;
    await buffer.close();
    assert.deepEqual(writes.map((rows) => rows[0].count), [1, 1]);
});
