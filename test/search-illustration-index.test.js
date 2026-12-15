'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { SCHEMA_SQL } = require('../lib/schema');
const { ScryfallQuery } = require('../lib/search-query');

test('art searches use the partial illustration index and preserve cards without art', () => {
    const db = new Database(':memory:');
    try {
        db.exec(SCHEMA_SQL);
        db.exec("INSERT INTO cards(scryfall_id,name,illustration_id) VALUES ('a','A','art-1'),('b','B','art-1'),('c','C',NULL)");
        db.exec("INSERT INTO illustration_tags(tag_id,slug,illustration_id) VALUES ('t','dragon','art-1')");
        for (const [text, expected] of [['art:dragon',['a','b']], ['-art:dragon',['c']], ['art:missing',[]]]) {
            const w = new ScryfallQuery(text).where();
            const sql = 'SELECT scryfall_id FROM cards WHERE ' + w.sql + ' ORDER BY scryfall_id';
            assert.deepEqual(db.prepare(sql).all(...w.params).map(r => r.scryfall_id), expected);
            if (text === 'art:dragon') {
                const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...w.params).map(r => r.detail).join(' ');
                assert.match(plan, /idx_cards_illustration_id/);
            }
        }
    } finally { db.close(); }
});
