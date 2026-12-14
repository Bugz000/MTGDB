'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { addHistoryEntry, mergeWorkerStats } = require('../backend/worker-state');

test('import worker stats do not replace the HTTP write-lock state', () => {
    const stats = { dbLockActive: 'api-write', dbLockQueueDepth: 2 };
    mergeWorkerStats(stats, { importLockActive: 'manapool', importLockQueueDepth: 1 });
    assert.deepEqual(stats, {
        dbLockActive: 'api-write',
        dbLockQueueDepth: 2,
        importLockActive: 'manapool',
        importLockQueueDepth: 1,
    });
});

test('HTTP and importer history entries merge newest-first within the limit', () => {
    const history = [{ name: 'HTTP cache' }];
    addHistoryEntry(history, { name: 'imported file' }, 3);
    addHistoryEntry(history, { name: 'latest HTTP request' }, 3);
    addHistoryEntry(history, { name: 'old entry' }, 3);
    assert.deepEqual(history.map((item) => item.name), [
        'old entry', 'latest HTTP request', 'imported file',
    ]);
});
