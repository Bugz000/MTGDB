'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAuditLogWriter } = require('../backend/audit-log-writer');

test('audit entries are batched in order and close drains the queue', async () => {
    const batches = [];
    const writer = createAuditLogWriter({
        getDb: () => db, withWriteLock: (fn) => fn(),
        writeRows: async (rows) => batches.push(rows), log: () => {}, batchSize: 2,
    });
    const db = {};
    for (let i = 0; i < 5; i++) writer.record('INFO', 'tag', String(i));
    await writer.close();
    writer.record('INFO', 'tag', 'ignored');
    assert.deepEqual(batches.map((batch) => batch.length), [2, 2, 1]);
    assert.deepEqual(batches.flat().map((row) => row[3]), ['0', '1', '2', '3', '4']);
});

test('reset drops writes queued for the old database and later writes use the new one', async () => {
    let db = {}, unlock;
    const lock = new Promise((resolve) => { unlock = resolve; });
    const writes = [];
    const writer = createAuditLogWriter({
        getDb: () => db, withWriteLock: async (fn) => { await lock; return fn(); },
        writeRows: async (rows) => writes.push(rows), log: () => {},
    });
    writer.record('INFO', 'old', 'old');
    const pending = writer.flush();
    writer.reset();
    db = {};
    writer.record('INFO', 'new', 'new');
    unlock();
    await pending;
    await writer.close();
    assert.deepEqual(writes.flat().map((row) => row[2]), ['new']);
});

test('audit queue is bounded and writer failures are contained', async () => {
    const logs = [];
    const writer = createAuditLogWriter({
        getDb: () => db, withWriteLock: (fn) => fn(), maxPending: 2,
        writeRows: async () => { throw new Error('offline'); }, log: (...args) => logs.push(args),
    });
    const db = {};
    writer.record('INFO', 'a', 'x'.repeat(5000));
    writer.record('INFO', 'b', 'b');
    writer.record('INFO', 'c', 'c');
    writer.record('INFO', 'd', 'd');
    await writer.close();
    assert.equal(logs.filter(([, msg]) => msg.includes('queue full')).length, 1);
    assert.ok(logs.some(([, msg]) => msg.includes('offline')));
});
