'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { removeDatabaseSidecars, preserveDatabaseFiles, installDatabaseFile } = require('../backend/database-files');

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
test('preservation moves the database and sidecars without overwriting existing files', () => {
    const files = new Map([['cards.db', 'main'], ['cards.db-wal', 'wal'], ['cards.db-shm', 'shm']]);
    const fs = {
        existsSync: (file) => files.has(file),
        renameSync(from, to) { files.set(to, files.get(from)); files.delete(from); },
    };
    assert.equal(preserveDatabaseFiles('cards.db', 123, fs), 'cards.db.corrupt.123');
    assert.deepEqual([...files], [
        ['cards.db.corrupt.123', 'main'], ['cards.db.corrupt.123-wal', 'wal'], ['cards.db.corrupt.123-shm', 'shm'],
    ]);
    files.set('cards.db', 'new');
    assert.throws(() => preserveDatabaseFiles('cards.db', 123, fs), /already exists/);
    assert.equal(files.get('cards.db'), 'new');
    assert.equal(files.get('cards.db.corrupt.123'), 'main');
});

test('a failed snapshot promotion restores the previous database and WAL', () => {
    const files = new Map([['cards.db', 'old'], ['cards.db-wal', 'wal'], ['staged', 'new']]);
    const fs = {
        existsSync: (file) => files.has(file),
        renameSync(from, to) {
            if (from === 'staged') throw new Error('promotion denied');
            files.set(to, files.get(from)); files.delete(from);
        },
        unlinkSync: (file) => files.delete(file),
    };
    assert.throws(() => installDatabaseFile('staged', 'cards.db', 123, fs), /promotion denied/);
    assert.deepEqual([...files].sort(), [['cards.db', 'old'], ['cards.db-wal', 'wal'], ['staged', 'new']]);
});
