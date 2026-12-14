'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { removeDatabaseSidecars } = require('../backend/database-files');

test('sidecar cleanup removes only WAL and shared-memory files', () => {
    const removed = [];
    assert.equal(removeDatabaseSidecars('/db/cards.sqlite', (file) => removed.push(file)), 2);
    assert.deepEqual(removed, ['/db/cards.sqlite-wal', '/db/cards.sqlite-shm']);
});

test('sidecar cleanup ignores files that do not exist', () => {
    let calls = 0;
    const unlink = () => { calls++; const error = new Error('missing'); error.code = 'ENOENT'; throw error; };
    assert.equal(removeDatabaseSidecars('/db/cards.sqlite', unlink), 0);
    assert.equal(calls, 2);
});

test('sidecar cleanup propagates permission and filesystem failures', () => {
    const unlink = () => { const error = new Error('denied'); error.code = 'EACCES'; throw error; };
    assert.throws(() => removeDatabaseSidecars('/db/cards.sqlite', unlink), /denied/);
});