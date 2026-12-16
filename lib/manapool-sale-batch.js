'use strict';

const SALE_COLUMNS = ['id', 'scryfall_id', 'date', 'price', 'condition', 'foil', 'language',
    'quantity', 'raw_data', 'source_date', 'ingested_at'];
const INSERT_SALE_SQL = 'INSERT INTO manapool_sales (' + SALE_COLUMNS.join(',') + ') VALUES (' +
    SALE_COLUMNS.map(column => '@' + column).join(',') + ') ON CONFLICT(id) DO NOTHING';

// RETURNING identifies newly inserted sales so the ledger contains only those
// rows, in input order, even when a batch includes duplicate IDs.
function createManapoolSaleBatchRun(db, groupSize = 64) {
    const maxGroupSize = Math.floor(999 / SALE_COLUMNS.length);
    if (!Number.isSafeInteger(groupSize) || groupSize < 1 || groupSize > maxGroupSize) {
        throw new RangeError('ManaPool batch row count exceeds SQLite bind limit');
    }
    const tuple = '(' + SALE_COLUMNS.map(() => '?').join(',') + ')';
    const statements = new Map();
    function statement(count) {
        let stmt = statements.get(count);
        if (!stmt) {
            stmt = db.prepare('INSERT INTO manapool_sales (' + SALE_COLUMNS.join(',') + ') VALUES ' +
                Array(count).fill(tuple).join(',') + ' ON CONFLICT(id) DO NOTHING RETURNING id');
            statements.set(count, stmt);
        }
        return stmt;
    }

    return function run(rows) {
        const accepted = [];
        for (let start = 0; start < rows.length; start += groupSize) {
            const group = rows.slice(start, start + groupSize), values = [];
            for (const row of group) for (const column of SALE_COLUMNS) values.push(row[column]);
            const inserted = statement(group.length).all(values);
            if (inserted.length === group.length) {
                accepted.push(...group);
            } else {
                const ids = new Set(inserted.map(row => row.id));
                for (const row of group) if (ids.delete(row.id)) accepted.push(row);
            }
        }
        return { accepted, skipped: rows.length - accepted.length };
    };
}

module.exports = { INSERT_SALE_SQL, createManapoolSaleBatchRun };
