'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { SCHEMA_SQL, FTS_TRIGGERS_SQL } = require('../lib/schema');
const { ScryfallQuery } = require('../lib/search-query');

test('unique searches apply the filter once before choosing the latest printing', () => {
    const db = new Database(':memory:');
    try {
        db.exec(SCHEMA_SQL);
        db.exec("CREATE VIRTUAL TABLE cards_fts USING fts5(name,type_line,oracle_text,flavor_text,content='cards',content_rowid='rowid')");
        db.exec(FTS_TRIGGERS_SQL);
        db.exec("INSERT INTO cards(scryfall_id,name,oracle_id,illustration_id,released_at,oracle_text) VALUES " +
            "('a','Alpha','o1','i1','2020-01-01','flying'),('b','Alpha','o1','i2','2022-01-01','haste')," +
            "('c','Beta','o2','i1','2020-01-01','flying'),('d','Delta',NULL,NULL,NULL,'flying')," +
            "('e','Echo','o2',NULL,'2020-01-01','flying')");
        db.exec("INSERT INTO card_tags(scryfall_id,tag) VALUES ('a','keyword:flying'),('c','keyword:flying'),('b','keyword:haste')");
        for (const text of ['unique:cards', 'unique:art', 'tag:flying unique:cards', 'tag:flying unique:art',
            '-tag:haste unique:cards', 'flying unique:cards', 'flying unique:art', '(tag:flying or tag:haste) unique:cards']) {
            const q = new ScryfallQuery(text), unique = q.uniqueClause(), next = q.where();
            const legacy = { sql: '(' + q.whereSql + ') AND (' + unique.sql + ')', params: [...q.params, ...unique.params] };
            const read = w => db.prepare('SELECT scryfall_id FROM cards WHERE ' + w.sql + ' ORDER BY scryfall_id').all(...w.params);
            assert.deepEqual(read(next), read(legacy), text);
            assert.equal(next.params.length, unique.params.length);
        }
        const q = new ScryfallQuery('tag:flying unique:cards'), w = q.where();
        assert.deepEqual(db.prepare('SELECT scryfall_id FROM cards WHERE ' + w.sql + ' ORDER BY scryfall_id').all(...w.params),
            [{ scryfall_id: 'a' }, { scryfall_id: 'c' }]);
    } finally { db.close(); }
});

test('unique searches can read partition order from covering indexes', () => {
    const db = new Database(':memory:');
    try {
        db.exec(SCHEMA_SQL);
        for (const [text, index] of [['unique:cards','idx_cards_unique_oracle'], ['unique:art','idx_cards_unique_art']]) {
            const where = new ScryfallQuery(text).where();
            const plan = db.prepare('EXPLAIN QUERY PLAN SELECT count(*) FROM cards WHERE ' + where.sql).all(...where.params);
            assert.ok(plan.some(row => row.detail.includes(index)), text);
        }
    } finally { db.close(); }
});
