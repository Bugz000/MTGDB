'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { BatchWriter } = require('../backend/batch-writer');

function fakeDatabase(run) {
    return {
        prepare() { return { run }; },
        transaction(callback) { return callback; },
    };
}

test('batch writer flushes at its size and tracks inserts, skips, and callbacks', () => {
    const writes = [];
    const writtenRows = [];
    const flushes = [];
    const writer = new BatchWriter(fakeDatabase((row) => {
        writes.push(row);
        return { changes: row.id === 'duplicate' ? 0 : 1 };
    }), 'INSERT', {
        size: 2,
        params: (row) => ({ id: row.id }),
        onRowWritten: (row) => writtenRows.push(row.id),
        onFlush: (result) => flushes.push(result),
    });
    const first = { id: 'first', extra: 'metadata' };
    const duplicate = { id: 'duplicate' };
    const last = { id: 'last' };

    assert.equal(writer.push(first), null);
    assert.deepEqual(writer.push(duplicate), { accepted: [first], skipped: 1 });
    assert.equal(writer.pending, 0);
    writer.push(last);
    assert.deepEqual(writer.flush(), { accepted: [last], skipped: 0 });
    assert.deepEqual(writes, [{ id: 'first' }, { id: 'duplicate' }, { id: 'last' }]);
    assert.deepEqual(writtenRows, ['first', 'last']);
    assert.equal(writer.written, 2);
    assert.equal(writer.skipped, 1);
    assert.deepEqual(flushes, [
        { accepted: [first], skipped: 1 },
        { accepted: [last], skipped: 0 },
    ]);
});

test('batch writer filters rows and can skip malformed archive rows', () => {
    const writer = new BatchWriter(fakeDatabase((row) => {
        if (row.id === 'bad') throw new Error('bad row');
        return { changes: 1 };
    }), 'INSERT', {
        size: 4,
        filter: (row) => row.id !== 'filtered',
        skipRowErrors: true,
    });
    writer.push({ id: 'good' });
    writer.push({ id: 'filtered' });
    writer.push({ id: 'bad' });

    assert.deepEqual(writer.flush(), { accepted: [{ id: 'good' }], skipped: 1 });
    assert.equal(writer.errors, 1);
    assert.equal(writer.written, 1);
});

test('stream resumes on the next tick even when a batch write fails', async () => {
    const events = [];
    const stream = {
        pause() { events.push('pause'); },
        resume() { events.push('resume'); },
    };
    const writer = new BatchWriter(fakeDatabase(() => {
        events.push('write');
        throw new Error('transaction failed');
    }), 'INSERT', { size: 1 });

    assert.throws(() => writer.push({ id: 'bad' }, stream), /transaction failed/);
    assert.deepEqual(events, ['pause', 'write']);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(events, ['pause', 'write', 'resume']);
});
