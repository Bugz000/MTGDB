'use strict';

const { SCRYFALL_POSITIONAL_SQL, SCRYFALL_BIND_COLUMNS } = require('./card-mapping');

// Group rows per SQLite call while keeping parameters under 999.
function createScryfallBatchRun(db, groupSize = 18) {
    if (!Number.isSafeInteger(groupSize) || groupSize < 1 || groupSize * SCRYFALL_BIND_COLUMNS.length > 999) {
        throw new RangeError('Invalid Scryfall insert group size');
    }
    const sql = SCRYFALL_POSITIONAL_SQL;
    const start = sql.indexOf('VALUES (') + 'VALUES '.length;
    const end = sql.indexOf(')', start) + 1;
    if (start < 'VALUES '.length || end <= start) throw new Error('Invalid Scryfall insert SQL');
    const rowSql = '(' + Array(SCRYFALL_BIND_COLUMNS.length).fill('?').join(',') + ')';
    const statements = new Map();

    function insert(values, count) {
        let statement = statements.get(count);
        if (!statement) {
            statement = db.prepare(sql.slice(0, start) + Array(count).fill(rowSql).join(',') + sql.slice(end));
            statements.set(count, statement);
        }
        if (statement.run(values).changes !== count) throw new Error('Incomplete Scryfall batch write');
    }

    return function run(items) {
        let values = [], count = 0;
        for (const item of items) {
            for (const column of SCRYFALL_BIND_COLUMNS) values.push(item.row[column]);
            if (++count === groupSize) { insert(values, count); values = []; count = 0; }
        }
        if (count) insert(values, count);
    };
}

module.exports = { createScryfallBatchRun };
