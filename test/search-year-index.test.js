'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { SCHEMA_SQL } = require('../lib/schema');
const { ScryfallQuery } = require('../lib/search-query');

test('year equality uses the release index and preserves prefix semantics', () => {
    const db = new Database(':memory:');
    try {
        db.exec(SCHEMA_SQL);
        const insert = db.prepare('INSERT INTO cards(scryfall_id,released_at) VALUES (?,?)');
        for (const [i, date] of [null, '', '2020', '2020-01-01', '2020abc', '2021-01-01', '9999-12-31', '0000-01-01'].entries()) insert.run('id-' + i, date);
        for (const year of ['2020', '9999', '0', 'bad', '2020extra']) {
            const query = new ScryfallQuery('year:' + year), where = query.where();
            const normalized = String(parseInt(year, 10)).padStart(4, '0');
            const actual = db.prepare('SELECT scryfall_id FROM cards WHERE ' + where.sql + ' ORDER BY scryfall_id').all(...where.params);
            const expected = db.prepare('SELECT scryfall_id FROM cards WHERE substr(released_at,1,4) = ? ORDER BY scryfall_id').all(normalized);
            assert.deepEqual(actual, expected, year);
            if (year === '2020') {
                const plan = db.prepare('EXPLAIN QUERY PLAN SELECT count(*) FROM cards WHERE ' + where.sql).all(...where.params).map(r => r.detail).join(' ');
                assert.match(plan, /SEARCH cards USING COVERING INDEX idx_cards_released/);
            }
        }
    } finally { db.close(); }
});
