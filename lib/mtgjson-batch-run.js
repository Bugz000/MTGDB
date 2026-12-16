'use strict';

const { GUARDED_UPSERT_FROM_MTGJSON_SQL, UPSERT_FROM_MTGJSON_SQL } = require('./card-mapping');

// Guard indexed fields as in the single-row statement. RETURNING identifies
// rows needing the full update without reading card data back into JavaScript.
function createMtgjsonBatchRun(db, groupSize = 32) {
    const sql = GUARDED_UPSERT_FROM_MTGJSON_SQL;
    const match = /VALUES\s*\(([^)]*)\)/.exec(sql);
    if (!match) throw new Error('Invalid MTGJSON insert SQL');
    const columns = [...match[1].matchAll(/@(\w+)/g)].map(value => value[1]);
    const maxGroupSize = Math.floor(999 / columns.length);
    if (!Number.isSafeInteger(groupSize) || groupSize < 1 || groupSize > maxGroupSize) {
        throw new RangeError("MTGJSON batch row count exceeds SQLite's portable bind limit");
    }
    const tuple = '(' + columns.map(() => '?').join(',') + ')';
    const statements = new Map();
    const guarded = db.prepare(sql);
    const full = db.prepare(UPSERT_FROM_MTGJSON_SQL);

    function statement(count) {
        let stmt = statements.get(count);
        if (!stmt) {
            stmt = db.prepare(sql.slice(0, match.index) + 'VALUES ' + Array(count).fill(tuple).join(',') +
                sql.slice(match.index + match[0].length) + ' RETURNING scryfall_id');
            statements.set(count, stmt);
        }
        return stmt;
    }

    return function run(rows) {
        let fallbacks = 0;
        for (let start = 0; start < rows.length; start += groupSize) {
            const group = rows.slice(start, start + groupSize);
            const ids = new Set(group.map(row => row.scryfall_id));
            // Repeated IDs must retain their original update order.
            if (ids.size !== group.length) {
                for (const row of group) {
                    if (!guarded.run(row).changes) { full.run(row); fallbacks++; }
                }
                continue;
            }
            const values = [];
            for (const row of group) for (const column of columns) values.push(row[column]);
            const accepted = statement(group.length).all(values);
            if (accepted.length !== group.length) {
                const written = new Set(accepted.map(row => row.scryfall_id));
                for (const row of group) {
                    if (!written.has(row.scryfall_id)) { full.run(row); fallbacks++; }
                }
            }
        }
        return fallbacks;
    };
}

module.exports = { createMtgjsonBatchRun };
