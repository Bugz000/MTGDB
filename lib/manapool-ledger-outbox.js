'use strict';

/**
 * Stores each accepted sales batch in the same SQLite transaction as the sales.
 * A crash after append but before deletion can repeat ledger lines; replay is
 * idempotent on sale ID.
 */
function createManapoolLedgerOutbox(db, ledger) {
    const insert = db.prepare('INSERT INTO manapool_ledger_outbox (id, rows_json) VALUES (?, ?)');
    const list = db.prepare('SELECT id FROM manapool_ledger_outbox ORDER BY rowid');
    const read = db.prepare('SELECT rows_json FROM manapool_ledger_outbox WHERE id = ?');
    const remove = db.prepare('DELETE FROM manapool_ledger_outbox WHERE id = ?');

    function enqueue(rows) {
        if (rows.length) insert.run(rows[0].id, JSON.stringify(rows));
    }

    async function flush(rows) {
        if (!rows.length) return;
        let appendError = null;
        await ledger.append(rows, (error) => { if (error) appendError = error; });
        if (appendError) throw appendError;
        remove.run(rows[0].id);
    }

    async function recover() {
        for (const { id } of list.all()) {
            const record = read.get(id);
            if (!record) continue;
            const rows = JSON.parse(record.rows_json);
            if (!Array.isArray(rows) || !rows.length || rows[0].id !== id) {
                throw new Error('Invalid ManaPool ledger outbox batch: ' + id);
            }
            await flush(rows);
        }
    }

    return { enqueue, flush, recover };
}

module.exports = { createManapoolLedgerOutbox };
