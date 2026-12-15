'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createSqliteSearchPool } = require('../backend/sqlite-search-pool');

test('image write worker upserts metadata and applies hit batches atomically', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-image-writer-'));
    const dbPath = path.join(root, 'cards.db');
    const db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.exec(`CREATE TABLE image_cache (
        scryfall_id TEXT, type TEXT, face TEXT, rel_path TEXT, bytes INTEGER, sha256 TEXT,
        cached_at INTEGER, hit_count INTEGER NOT NULL DEFAULT 0, last_hit_at INTEGER,
        PRIMARY KEY (scryfall_id, type, face)
    )`);
    db.exec('CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER)');
    db.exec('CREATE TABLE audit_log (id INTEGER PRIMARY KEY, ts INTEGER, level TEXT, tag TEXT, message TEXT)');
    const pool = createSqliteSearchPool({
        workerPath: path.join(__dirname, '..', 'backend', 'sqlite-write-worker.js'),
        dbPath, size: 1, maxPending: 2,
    });
    t.after(async () => {
        await pool.close();
        db.close();
        assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
        assert.ok(path.basename(root).startsWith('mtgdb-image-writer-'));
        fs.rmSync(root, { recursive: true, force: true });
    });
    await pool.query({ operation: 'upsert', values: ['card', 'normal', 'front', 'card.jpg', 10, 'hash', 1] });
    await pool.query({ operation: 'hits', rows: [{ id: 'card', type: 'normal', face: 'front', count: 3, at: 5 }] });
    await pool.query({ operation: 'hits', rows: [{ id: 'card', type: 'normal', face: 'front', count: 2, at: 4 }] });
    assert.deepEqual(db.prepare('SELECT hit_count, last_hit_at FROM image_cache').get(), { hit_count: 5, last_hit_at: 5 });
    await pool.query({ operation: 'sync-state', values: ['stats', 'first', 1] });
    await pool.query({ operation: 'sync-state', values: ['stats', 'second', 2] });
    assert.deepEqual(db.prepare('SELECT value, updated_at FROM sync_state WHERE key = ?').get('stats'), { value: 'second', updated_at: 2 });
    await pool.query({ operation: 'audit-rows', rows: [[1, 'INFO', 'a', 'first'], [2, 'INFO', 'b', 'second'], [3, 'ERROR', 'c', 'third']] });
    assert.deepEqual(await pool.query({ operation: 'audit-maintenance', retention: 2 }), { trimmed: 1, checkpointError: null });
    assert.deepEqual(db.prepare('SELECT tag FROM audit_log ORDER BY id').all().map((row) => row.tag), ['b', 'c']);
    await pool.reset();
    await pool.query({ operation: 'upsert', values: ['card', 'normal', 'front', 'new.jpg', 20, 'hash2', 2] });
    assert.deepEqual(db.prepare('SELECT rel_path, hit_count FROM image_cache').get(), { rel_path: 'new.jpg', hit_count: 5 });
    const row = { scryfall_id: 'card', type: 'normal', face: 'front', rel_path: 'new.jpg',
        hit_count: 4, last_hit_at: 5, cached_at: 2, bytes: 20 };
    assert.deepEqual(await pool.query({ operation: 'delete', rows: [row] }), { culled: 0, freedBytes: 0 });
    row.hit_count = 5;
    assert.deepEqual(await pool.query({ operation: 'delete', rows: [row] }), { culled: 1, freedBytes: 20 });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM image_cache').get().n, 0);
});
