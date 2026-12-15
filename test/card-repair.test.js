'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCardRepairService } = require('../backend/card-repair');

function createDb({ orphanCounts = {}, cards = [], images = [] } = {}) {
    const deletes = [];
    let transactions = 0;
    return {
        deletes,
        get transactions() { return transactions; },
        prepare(sql) {
            return {
                get() {
                    const table = sql.match(/FROM (manapool_sales|card_tags|rulings) /)?.[1];
                    return { cnt: orphanCounts[table] || 0 };
                },
                all(...args) {
                    if (!sql.includes('FROM image_cache')) return [];
                    const cursor = sql.includes('WHERE rowid >') ? args[0] : -Infinity;
                    return images.map((row, i) => ({ row_id: i + 1, cached_at: null, ...row })).filter((row) => row.row_id > cursor).slice(0, args.at(-1));
                },
                iterate() {
                    if (sql.includes('FROM cards')) return cards[Symbol.iterator]();
                    if (sql.includes('FROM image_cache')) return images[Symbol.iterator]();
                    return [][Symbol.iterator]();
                },
                run(...params) { deletes.push({ sql, params }); return { changes: 1 }; },
            };
        },
        transaction(fn) {
            const run = (rows) => { transactions++; return fn(rows); };
            run.immediate = run;
            return run;
        },
    };
}

function serviceFor(db, options = {}) {
    const events = [];
    return {
        events,
        service: createCardRepairService({
            getDb: () => db,
            imageCacheDir: '/images',
            uuidRegex: /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
            log: (...event) => events.push(event),
            join: (...parts) => parts.join('/'),
            statFile: async () => ({ size: 32, isFile: () => true }),
            ...options,
        }),
    };
}

test('orphan sweep deletes only tables with matching rows and logs action counts', () => {
    const db = createDb({ orphanCounts: { manapool_sales: 2, rulings: 1 } });
    const { service, events } = serviceFor(db);
    assert.equal(service.purgeOrphans(), 2);
    assert.equal(db.deletes.length, 2);
    assert.equal(db.deletes[0].sql.includes('DELETE FROM manapool_sales'), true);
    assert.equal(db.deletes[1].sql.includes('DELETE FROM rulings'), true);
    assert.equal(events.length, 2);
});

test('malformed card sweep deletes invalid ids transactionally and skips clean databases', () => {
    const db = createDb({ cards: [
        { scryfall_id: '550e8400-e29b-41d4-a716-446655440000' },
        { scryfall_id: 'broken' },
        { scryfall_id: null },
    ] });
    const { service } = serviceFor(db);
    assert.equal(service.purgeMalformedCards(), 1);
    assert.deepEqual(db.deletes.map((entry) => entry.params[0]), ['broken', null]);
    assert.equal(db.transactions, 1);
    assert.equal(serviceFor(createDb({ cards: [{ scryfall_id: '550e8400-e29b-41d4-a716-446655440000' }] })).service.purgeMalformedCards(), 0);
});

test('image cache sweep removes missing and empty files but retains rows on storage errors', async () => {
    const db = createDb({ images: [
        { scryfall_id: 'keep', type: 'normal', face: 'front', rel_path: 'keep.jpg' },
        { scryfall_id: 'missing', type: 'normal', face: 'front', rel_path: 'missing.jpg' },
        { scryfall_id: 'empty', type: 'normal', face: 'front', rel_path: 'empty.jpg' },
        { scryfall_id: 'unreadable', type: 'normal', face: 'back', rel_path: 'bad.jpg' },
    ] });
    const { service, events } = serviceFor(db, {
        statFile: async (file) => {
            if (file.endsWith('missing.jpg')) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
            if (file.endsWith('bad.jpg')) throw Object.assign(new Error('access denied'), { code: 'EACCES' });
            return { size: file.endsWith('empty.jpg') ? 0 : 32, isFile: () => true };
        },
    });
    assert.equal(await service.reconcileImageCacheRows(), 1);
    assert.deepEqual(db.deletes.map((entry) => entry.params[0]), [2, 3]);
    assert.equal(db.transactions, 1);
    assert.ok(events.some(([tag]) => tag === 'HEAL_WARN'));
});

test('image cache sweep reports no repairs when all rows are valid', async () => {
    const db = createDb({ images: [{ scryfall_id: 'keep', type: 'normal', face: 'front', rel_path: 'keep.jpg' }] });
    const { service } = serviceFor(db);
    assert.equal(await service.reconcileImageCacheRows(), 0);
    assert.equal(db.transactions, 0);
    assert.equal(db.deletes.length, 0);
});