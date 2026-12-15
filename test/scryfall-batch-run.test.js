'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { SCHEMA_SQL } = require('../lib/schema');
const { BatchWriter } = require('../lib/batch-writer');
const { createScryfallBatchRun } = require('../lib/scryfall-batch-run');
const { UPSERT_FROM_SCRYFALL_SQL, mapScryfallCardToRow } = require('../lib/card-mapping');

test('multi-row card upserts match individual writes including conflicts and remainders', () => {
    const a = new Database(':memory:'), b = new Database(':memory:');
    try {
        a.exec(SCHEMA_SQL);
        b.exec(SCHEMA_SQL);
        const single = a.prepare(UPSERT_FROM_SCRYFALL_SQL);
        const batch = createScryfallBatchRun(b);
        const items = Array.from({ length: 37 }, (_, i) => {
            const row = mapScryfallCardToRow({ id: 'id-' + (i % 11), name: 'Card ' + i, set: 'abc' }, 'test');
            row.updated_at = row.scryfall_synced_at = 123;
            return { row, tags: [] };
        });
        a.transaction(() => { for (const item of items) single.run(item.row); })();
        const writer = new BatchWriter(b, null, { size: 37, batchRun: batch });
        for (const item of items) writer.push(item);
        writer.flush();
        assert.equal(writer.written, 37);
        assert.deepEqual(b.prepare('SELECT * FROM cards ORDER BY scryfall_id').all(),
            a.prepare('SELECT * FROM cards ORDER BY scryfall_id').all());
    } finally { a.close(); b.close(); }
});

test('failed multi-row writes roll back the entire card batch', () => {
    const db = new Database(':memory:');
    try {
        db.exec(SCHEMA_SQL);
        db.exec("CREATE TRIGGER reject_card BEFORE INSERT ON cards WHEN new.name = 'bad' BEGIN SELECT RAISE(ABORT, 'bad card'); END");
        const writer = new BatchWriter(db, null, { size: 17, batchRun: createScryfallBatchRun(db) });
        for (let i = 0; i < 16; i++) writer.push({ row: mapScryfallCardToRow({ id: 'id-' + i, name: 'good' }, 'test') });
        assert.throws(() => writer.push({ row: mapScryfallCardToRow({ id: 'bad', name: 'bad' }, 'test') }), /bad card/);
        assert.equal(db.prepare('SELECT count(*) n FROM cards').get().n, 0);
        assert.equal(writer.written, 0);
    } finally { db.close(); }
});

test('rejects invalid Scryfall statement group sizes', () => {
    const db = new Database(':memory:');
    try {
        assert.doesNotThrow(() => createScryfallBatchRun(db, 18));
        for (const size of [0, -1, 1.5, 19, 1000, NaN]) {
            assert.throws(() => createScryfallBatchRun(db, size), RangeError);
        }
    } finally { db.close(); }
});
