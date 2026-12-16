'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { SCHEMA_SQL } = require('../lib/schema');
const { BatchWriter } = require('../lib/batch-writer');
const { createManapoolLedgerOutbox } = require('../lib/manapool-ledger-outbox');
const { INSERT_SALE_SQL, createManapoolSaleBatchRun } = require('../lib/manapool-sale-batch');

function sale(id, version) {
    return { id: 'sale-' + id, scryfall_id: 'card-' + id, date: 123, price: version + 0.5,
        condition: 'NM', foil: 0, language: 'EN', quantity: 1, raw_data: '{"v":' + version + '}',
        source_date: '2026-12-15', ingested_at: 456 };
}

test('batched sales preserve insertion order, duplicate counts and outbox contents', () => {
    const a = new Database(':memory:'), b = new Database(':memory:');
    try {
        const rows = Array.from({ length: 160 }, (_, i) => sale(i % 93, i));
        function run(db, batch) {
            db.exec(SCHEMA_SQL);
            const outbox = createManapoolLedgerOutbox(db, {});
            const writer = new BatchWriter(db, INSERT_SALE_SQL, { size: 70,
                ...(batch ? { batchRun: createManapoolSaleBatchRun(db) } : {}),
                onBatchWritten: outbox.enqueue });
            for (const row of rows) writer.push(row);
            writer.flush();
            return { written: writer.written, skipped: writer.skipped,
                sales: db.prepare('SELECT * FROM manapool_sales ORDER BY id').all(),
                outbox: db.prepare('SELECT * FROM manapool_ledger_outbox ORDER BY rowid').all() };
        }
        const expected = run(a, false), actual = run(b, true);
        assert.equal(actual.written, 93);
        assert.equal(actual.skipped, 67);
        assert.deepEqual(actual, expected);
    } finally { a.close(); b.close(); }
});

test('larger sale statement groups preserve duplicate and outbox behavior within bind limits', () => {
    const databases = [new Database(':memory:'), new Database(':memory:')];
    const rows = Array.from({ length: 187 }, (_, i) => sale(i % 103, i));
    try {
        function run(db, groupSize) {
            db.exec(SCHEMA_SQL);
            const outbox = createManapoolLedgerOutbox(db, {});
            const writer = new BatchWriter(db, INSERT_SALE_SQL, { size: rows.length,
                batchRun: createManapoolSaleBatchRun(db, groupSize), onBatchWritten: outbox.enqueue });
            for (const row of rows) writer.push(row);
            writer.flush();
            return {
                written: writer.written,
                skipped: writer.skipped,
                sales: db.prepare('SELECT * FROM manapool_sales ORDER BY id').all(),
                outbox: db.prepare('SELECT * FROM manapool_ledger_outbox ORDER BY rowid').all(),
            };
        }
        const expected = run(databases[0], 64);
        const actual = run(databases[1], 80);
        assert.equal(actual.written, 103);
        assert.equal(actual.skipped, 84);
        assert.deepEqual(actual, expected);
        assert.throws(() => createManapoolSaleBatchRun(databases[0], 91), /bind limit/);
    } finally { for (const db of databases) db.close(); }
});

test('a failed sale batch rolls back sales and outbox together', () => {
    const db = new Database(':memory:');
    try {
        db.exec(SCHEMA_SQL);
        db.exec("CREATE TRIGGER reject_sale BEFORE INSERT ON manapool_sales WHEN new.id = 'sale-69' BEGIN SELECT RAISE(ABORT, 'bad sale'); END");
        const outbox = createManapoolLedgerOutbox(db, {});
        const writer = new BatchWriter(db, INSERT_SALE_SQL, { size: 70,
            batchRun: createManapoolSaleBatchRun(db), onBatchWritten: outbox.enqueue });
        for (let i = 0; i < 69; i++) writer.push(sale(i, 0));
        assert.throws(() => writer.push(sale(69, 0)), /bad sale/);
        assert.equal(db.prepare('SELECT count(*) n FROM manapool_sales').get().n, 0);
        assert.equal(db.prepare('SELECT count(*) n FROM manapool_ledger_outbox').get().n, 0);
        assert.equal(writer.written, 0);
    } finally { db.close(); }
});
