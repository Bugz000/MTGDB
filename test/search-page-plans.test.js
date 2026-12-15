'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { SCHEMA_SQL, FTS_TRIGGERS_SQL } = require('../lib/schema');
const { ensureSearchRevision } = require('../lib/search-revision');
const { createSearchExecutor } = require('../lib/search-execution');
const { ScryfallQuery } = require('../lib/search-query');
const { buildSearchCountSql, buildSearchPageSql } = require('../lib/routes/search');

test('card cardinality migrates and tracks inserts, deletes and rollbacks', () => {
    const db = new Database(':memory:');
    try {
        db.exec(SCHEMA_SQL);
        db.exec("INSERT INTO cards(scryfall_id,name) VALUES ('a','A'),('b','B');" +
            'CREATE TABLE search_revision(id INTEGER PRIMARY KEY, revision INTEGER NOT NULL);' +
            'INSERT INTO search_revision VALUES (1, 7);' +
            'CREATE TRIGGER search_cards_insert AFTER INSERT ON cards BEGIN UPDATE search_revision SET revision=revision+1; END;' +
            'CREATE TRIGGER search_cards_delete AFTER DELETE ON cards BEGIN UPDATE search_revision SET revision=revision+1; END;');
        ensureSearchRevision(db);
        const state = () => db.prepare('SELECT revision,card_count FROM search_revision WHERE id=1').get();
        assert.deepEqual(state(), { revision: 7, card_count: 2 });
        db.exec("INSERT INTO cards(scryfall_id,name) VALUES ('c','C'); DELETE FROM cards WHERE scryfall_id='a'");
        assert.deepEqual(state(), { revision: 9, card_count: 2 });
        assert.throws(db.transaction(() => { db.exec("DELETE FROM cards"); throw Error('rollback'); }));
        assert.deepEqual(state(), { revision: 9, card_count: 2 });
        ensureSearchRevision(db);
        assert.deepEqual(state(), { revision: 9, card_count: 2 });
    } finally { db.close(); }
});

test('broad FTS pages use stable name ordering and fall back when the index is unavailable', () => {
    const db = new Database(':memory:');
    try {
        db.exec(SCHEMA_SQL);
        db.exec("CREATE VIRTUAL TABLE cards_fts USING fts5(name, type_line, oracle_text, flavor_text, content='cards', content_rowid='rowid')");
        db.exec(FTS_TRIGGERS_SQL);
        ensureSearchRevision(db);
        const insert = db.prepare('INSERT INTO cards(scryfall_id,name,oracle_text) VALUES (?,?,?)');
        db.transaction(() => {
            for (let i = 0; i < 2500; i++) insert.run('id-' + i, 'Same ' + (i % 10), 'flying');
        })();
        const compiled = new ScryfallQuery('o:flying');
        const where = compiled.where(), page = buildSearchPageSql(compiled, where);
        for (const text of ['o:flying', 'flying', 'o:flying t:creature', '-o:flying', 'o:flying unique:cards', 'o:flying o:haste']) {
            const c = new ScryfallQuery(text), w = c.where();
            const sql = buildSearchCountSql(c, w);
            const expected = db.prepare('SELECT count(*) cnt FROM cards WHERE ' + w.sql).get(...w.params).cnt;
            assert.equal(db.prepare(sql).get(...w.params).cnt, expected, text);
            assert.equal(sql.startsWith('SELECT COUNT(*) AS cnt FROM cards_fts'), ['o:flying', 'flying'].includes(text), text);
        }
        const params = [...where.params, ...compiled.orderParams, 175, 175];
        assert.ok(page.indexedPageSql);
        assert.deepEqual(db.prepare(page.pageSql).all(...params), db.prepare(page.indexedPageSql).all(...params));
        const query = { ...page, countSql: 'SELECT count(*) cnt FROM cards WHERE ' + where.sql,
            countParams: where.params, pageParams: params };
        const execute = createSearchExecutor(db);
        assert.deepEqual(execute(query).result.rows, db.prepare(page.pageSql).all(...params));
        const probe = { ...query, pageSql: "SELECT 'direct' AS mode WHERE ? IS NOT NULL AND ? IS NOT NULL AND ? IS NOT NULL", indexedPageSql: "SELECT 'indexed' AS mode WHERE ? IS NOT NULL AND ? IS NOT NULL AND ? IS NOT NULL" };
        assert.equal(execute(probe).result.rows[0].mode, 'indexed');
        db.exec('DROP INDEX idx_cards_name');
        assert.equal(execute(probe).result.rows[0].mode, 'direct');
        for (const text of ['name:same', 'o:flying unique:cards', 'o:flying order:name direction:desc']) {
            const c = new ScryfallQuery(text);
            assert.equal(buildSearchPageSql(c, c.where()).indexedPageSql, null, text);
        }
    } finally { db.close(); }
});
