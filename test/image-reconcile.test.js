'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createCardRepairService } = require('../backend/card-repair');
const { UUID_RE } = require('../backend/card-utils');

function setup(t, statFile) {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE image_cache (scryfall_id TEXT, type TEXT, face TEXT, rel_path TEXT, cached_at INTEGER)');
    t.after(() => db.close());
    const service = createCardRepairService({
        getDb: () => db, imageCacheDir: '/images', uuidRegex: UUID_RE, log: () => {}, statFile,
    });
    return { db, service };
}

test('image reconciliation pages rows and bounds concurrent filesystem checks', async (t) => {
    let active = 0, peak = 0;
    const { db, service } = setup(t, async (file) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise(setImmediate);
        active--;
        if (file.endsWith('missing.jpg')) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return { size: 1, isFile: () => true };
    });
    const insert = db.prepare('INSERT INTO image_cache VALUES (?, ?, ?, ?, ?)');
    db.transaction(() => {
        for (let i = 0; i < 1100; i++) insert.run(String(i), 'normal', 'front', i === 600 ? 'missing.jpg' : 'good.jpg', 1);
    })();
    assert.equal(await service.reconcileImageCacheRows(), 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM image_cache').get().n, 1099);
    assert.ok(peak > 1 && peak <= 32);
});

test('image reconciliation keeps a row changed while its file check was pending', async (t) => {
    let db;
    const state = setup(t, async () => {
        db.prepare('UPDATE image_cache SET cached_at = 2').run();
        return { size: 0, isFile: () => true };
    });
    db = state.db;
    db.prepare('INSERT INTO image_cache VALUES (?, ?, ?, ?, ?)').run('card', 'normal', 'front', 'same.jpg', 1);
    assert.equal(await state.service.reconcileImageCacheRows(), 0);
    assert.equal(db.prepare('SELECT cached_at FROM image_cache').get().cached_at, 2);
});
