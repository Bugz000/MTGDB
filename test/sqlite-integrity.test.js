'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createSqliteSearchPool } = require('../backend/sqlite-search-pool');

test('repair worker detects a corrupt SQLite freelist without changing rows', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtg-integrity-'));
    const file = path.join(dir, 'cards.db');
    const db = new Database(file);
    db.exec("CREATE TABLE cards(scryfall_id TEXT PRIMARY KEY); INSERT INTO cards VALUES ('fixture')");
    db.close();
    const pool = createSqliteSearchPool({ workerPath: require.resolve('../backend/sqlite-repair-worker'), dbPath: file, size: 1 });
    try {
        assert.equal(await pool.query({ operation: 'integrity' }), 'ok');
        await pool.reset();
        // SQLite header bytes 36-39 contain the number of freelist pages.
        const bytes = fs.readFileSync(file);
        bytes.writeUInt32BE(1, 36);
        fs.writeFileSync(file, bytes);
        assert.notEqual(await pool.query({ operation: 'integrity' }), 'ok');
        await pool.reset();
        const check = new Database(file, { readonly: true });
        try { assert.equal(check.prepare('SELECT scryfall_id FROM cards').get().scryfall_id, 'fixture'); }
        finally { check.close(); }
    } finally {
        await pool.close();
        assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
        assert.ok(path.basename(dir).startsWith('mtg-integrity-'));
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});
