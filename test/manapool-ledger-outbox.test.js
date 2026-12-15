'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { SCHEMA_SQL } = require('../backend/schema');
const { BatchWriter } = require('../backend/batch-writer');
const { createManapoolLedgerOutbox } = require('../backend/manapool-ledger-outbox');

test('sales and ledger outbox commit together and failed appends can be retried', async (t) => {
    const db = new Database(':memory:');
    t.after(() => db.close());
    db.exec(SCHEMA_SQL);

    let fail = true;
    const appended = [];
    const ledger = {
        append(rows, onError) {
            if (fail) onError(new Error('disk full'));
            else appended.push(...rows);
            return Promise.resolve();
        },
    };
    const outbox = createManapoolLedgerOutbox(db, ledger);
    const sql = 'INSERT INTO manapool_sales (id) VALUES (@id)';
    const count = (table) => db.prepare('SELECT COUNT(*) AS count FROM ' + table).get().count;

    const rolledBack = new BatchWriter(db, sql, {
        size: 1,
        onBatchWritten(rows) {
            outbox.enqueue(rows);
            throw new Error('abort transaction');
        },
    });
    assert.throws(() => rolledBack.push({ id: 'rolled-back' }), /abort transaction/);
    assert.equal(count('manapool_sales'), 0);
    assert.equal(count('manapool_ledger_outbox'), 0);

    const writer = new BatchWriter(db, sql, { size: 1, onBatchWritten: outbox.enqueue });
    writer.push({ id: 'sale' });
    assert.equal(count('manapool_sales'), 1);
    assert.equal(count('manapool_ledger_outbox'), 1);

    // A new outbox instance represents a restarted importer.
    const restarted = createManapoolLedgerOutbox(db, ledger);
    await assert.rejects(restarted.recover(), /disk full/);
    assert.equal(count('manapool_ledger_outbox'), 1);
    fail = false;
    await restarted.recover();
    assert.deepEqual(appended, [{ id: 'sale' }]);
    assert.equal(count('manapool_ledger_outbox'), 0);
});
