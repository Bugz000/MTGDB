'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createSqliteSearchPool } = require('../backend/sqlite-search-pool');

test('repair worker removes orphaned records, malformed cards and stale image rows', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-repair-worker-'));
    const dbPath = path.join(root, 'cards.db');
    const db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.exec(`
        CREATE TABLE cards (scryfall_id TEXT PRIMARY KEY);
        CREATE TABLE manapool_sales (scryfall_id TEXT);
        CREATE TABLE card_tags (scryfall_id TEXT);
        CREATE TABLE rulings (scryfall_id TEXT);
        CREATE TABLE image_cache (scryfall_id TEXT, type TEXT, face TEXT, rel_path TEXT, cached_at INTEGER);
    `);
    const valid = '550e8400-e29b-41d4-a716-446655440000';
    db.prepare('INSERT INTO cards VALUES (?)').run(valid);
    db.prepare('INSERT INTO cards VALUES (?)').run('bad');
    db.prepare('INSERT INTO manapool_sales VALUES (?)').run('orphan');
    db.prepare('INSERT INTO card_tags VALUES (?)').run('orphan');
    db.prepare('INSERT INTO rulings VALUES (?)').run('orphan');
    fs.writeFileSync(path.join(root, 'good.jpg'), 'image');
    const image = db.prepare('INSERT INTO image_cache (scryfall_id, type, face, rel_path) VALUES (?, ?, ?, ?)');
    image.run(valid, 'normal', 'front', 'good.jpg');
    image.run(valid, 'small', 'front', 'missing.jpg');
    const pool = createSqliteSearchPool({
        workerPath: path.join(__dirname, '..', 'backend', 'sqlite-repair-worker.js'),
        dbPath, size: 1, maxPending: 1,
    });
    t.after(async () => {
        await pool.close();
        db.close();
        assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
        assert.ok(path.basename(root).startsWith('mtgdb-repair-worker-'));
        fs.rmSync(root, { recursive: true, force: true });
    });
    const result = await pool.query({ imageCacheDir: root });
    assert.equal(result.actions, 5);
    assert.equal(result.messages.length, 5);
    assert.deepEqual(db.prepare('SELECT scryfall_id FROM cards').all(), [{ scryfall_id: valid }]);
    for (const table of ['manapool_sales', 'card_tags', 'rulings']) {
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n, 0);
    }
    assert.deepEqual(db.prepare('SELECT rel_path FROM image_cache').all(), [{ rel_path: 'good.jpg' }]);
    assert.deepEqual(await pool.query({ imageCacheDir: root }), { actions: 0, messages: [] });
});
