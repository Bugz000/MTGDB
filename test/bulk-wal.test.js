'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { deferBulkWalCheckpoints } = require('../lib/bulk-wal');

test('bulk WAL policy is restored and checkpointed once', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-bulk-wal-'));
    const db = new Database(path.join(dir, 'cards.db'));
    try {
        db.pragma('page_size = 16384');
        db.pragma('journal_mode = WAL');
        db.pragma('busy_timeout = 1234');
        db.pragma('wal_autocheckpoint = 1000');
        db.exec('CREATE TABLE items (value TEXT); INSERT INTO items VALUES (\'one\');');
        const finish = deferBulkWalCheckpoints(db);
        assert.equal(db.pragma('wal_autocheckpoint', { simple: true }), 16384);
        db.exec("INSERT INTO items VALUES ('two')");
        finish();
        finish();
        assert.equal(db.pragma('wal_autocheckpoint', { simple: true }), 1000);
        assert.equal(db.pragma('busy_timeout', { simple: true }), 1234);
        assert.equal(db.prepare('SELECT count(*) n FROM items').get().n, 2);
    } finally {
        db.close();
        assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});

test('a pinned reader does not cause a blocking truncate', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-bulk-wal-'));
    const file = path.join(dir, 'cards.db');
    const db = new Database(file);
    let reader;
    try {
        db.pragma('journal_mode = WAL');
        db.exec('CREATE TABLE items (value TEXT); INSERT INTO items VALUES (\'one\');');
        reader = new Database(file);
        reader.exec('BEGIN');
        reader.prepare('SELECT * FROM items').all();
        const finish = deferBulkWalCheckpoints(db);
        db.exec("INSERT INTO items VALUES ('two')");
        finish();
        assert.equal(db.pragma('wal_autocheckpoint', { simple: true }), 1000);
        assert.equal(reader.prepare('SELECT count(*) n FROM items').get().n, 1);
        reader.exec('COMMIT');
        assert.equal(db.prepare('SELECT count(*) n FROM items').get().n, 2);
    } finally {
        if (reader) reader.close();
        db.close();
        assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});

test('non-WAL databases and unavailable pragmas leave imports usable', () => {
    const db = new Database(':memory:');
    try { deferBulkWalCheckpoints(db)(); } finally { db.close(); }
    const errors = [];
    deferBulkWalCheckpoints({ pragma() { throw Error('unavailable'); } }, error => errors.push(error))();
    assert.match(errors[0], /unavailable/);
    deferBulkWalCheckpoints({})();
});
