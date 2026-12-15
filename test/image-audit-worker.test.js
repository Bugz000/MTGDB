'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { IMAGE_AUDIT_BATCH, readImageAuditSnapshot } = require('../backend/image-audit-read');
const { createSqliteSearchPool } = require('../backend/sqlite-search-pool');

test('image audit worker returns bounded, ordered snapshots and respects the budget', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-image-audit-'));
    const dbPath = path.join(root, 'cards.db');
    const db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.exec('CREATE TABLE image_cache (scryfall_id TEXT, type TEXT, face TEXT, rel_path TEXT, bytes INTEGER, hit_count INTEGER, last_hit_at INTEGER, cached_at INTEGER)');
    const insert = db.prepare('INSERT INTO image_cache VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    db.transaction(() => {
        for (let i = 0; i < IMAGE_AUDIT_BATCH + 5; i++) insert.run(String(i), 'normal', 'front', i + '.jpg', 10, i % 3, null, i);
    })();
    const pool = createSqliteSearchPool({
        workerPath: path.join(__dirname, '..', 'backend', 'sqlite-image-audit-worker.js'),
        dbPath, size: 1, maxPending: 1,
    });
    t.after(async () => {
        await pool.close();
        db.close();
        assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
        assert.ok(path.basename(root).startsWith('mtgdb-image-audit-'));
        fs.rmSync(root, { recursive: true, force: true });
    });
    const options = { budget: 0, targetFraction: 0.8 };
    const expected = readImageAuditSnapshot(db, options);
    const result = await pool.query(options);
    assert.deepEqual(result, expected);
    assert.equal(result.candidates.length, IMAGE_AUDIT_BATCH);
    assert.equal(result.candidates[0].scryfall_id, '0');
    assert.deepEqual(await pool.query({ budget: 1000000, targetFraction: 0.8 }), { total: (IMAGE_AUDIT_BATCH + 5) * 10, candidates: [] });
    assert.equal((await pool.query({ remaining: 15 })).candidates.length, 2);
    await pool.reset();
    assert.equal((await pool.query({ remaining: 1 })).candidates.length, 1);
});

test('worker backed eviction removes files and metadata together', async (t) => {
    const { createDiskAuditor } = require('../backend/disk-audit');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-image-eviction-'));
    const dbPath = path.join(root, 'cards.db');
    const db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.exec('CREATE TABLE image_cache (scryfall_id TEXT, type TEXT, face TEXT, rel_path TEXT, bytes INTEGER, hit_count INTEGER, last_hit_at INTEGER, cached_at INTEGER)');
    const insert = db.prepare('INSERT INTO image_cache VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    for (let i = 0; i < 4; i++) {
        insert.run(String(i), 'normal', 'front', i + '.jpg', 10, i, null, i);
        fs.writeFileSync(path.join(root, i + '.jpg'), '0123456789');
    }
    const pool = createSqliteSearchPool({
        workerPath: path.join(__dirname, '..', 'backend', 'sqlite-image-audit-worker.js'),
        dbPath, size: 1, maxPending: 1,
    });
    const writer = createSqliteSearchPool({
        workerPath: path.join(__dirname, '..', 'backend', 'sqlite-image-writer-worker.js'),
        dbPath, size: 1, maxPending: 2,
    });
    t.after(async () => {
        await writer.close();
        await pool.close();
        db.close();
        assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
        assert.ok(path.basename(root).startsWith('mtgdb-image-eviction-'));
        fs.rmSync(root, { recursive: true, force: true });
    });
    const auditor = createDiskAuditor({
        getDb: () => db, withWriteLock: (fn) => fn(), readImageAudit: (options) => pool.query(options),
        deleteImageRows: (rows) => writer.query({ operation: 'delete', rows }),
        imageCacheDir: root, cacheBudgetBytes: 20, targetFraction: 0.8, stats: {}, formatBytes: String,
    });
    assert.deepEqual(await auditor.auditImageCacheBudget(), { culled: 3, freedBytes: 30 });
    assert.deepEqual(db.prepare('SELECT scryfall_id FROM image_cache ORDER BY scryfall_id').all(), [{ scryfall_id: '3' }]);
    assert.equal(fs.existsSync(path.join(root, '0.jpg')), false);
    assert.equal(fs.existsSync(path.join(root, '3.jpg')), true);
});
