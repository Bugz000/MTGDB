'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { SCHEMA_SQL, FTS_TRIGGERS_SQL } = require('../lib/schema');
const { ensureSearchRevision } = require('../lib/search-revision');
const { ScryfallQuery } = require('../lib/search-query');
const { buildSearchCountSql, buildSearchPageSql } = require('../lib/routes/search');
const { createSearchExecutor } = require('../lib/search-execution');

test('late relevance loading preserves ordered pages with duplicate names', () => {
    const db = new Database(':memory:');
    try {
        db.exec(SCHEMA_SQL);
        db.exec("CREATE VIRTUAL TABLE cards_fts USING fts5(name,type_line,oracle_text,flavor_text,content='cards',content_rowid='rowid')");
        db.exec(FTS_TRIGGERS_SQL); ensureSearchRevision(db);
        const insert = db.prepare('INSERT INTO cards(scryfall_id,name,oracle_text) VALUES (?,?,?)');
        db.transaction(() => { for (let i = 0; i < 2400; i++) insert.run('id-' + i, 'Same ' + (i % 12), 'flying'); })();
        const execute = createSearchExecutor(db);
        for (const text of ['flying', 'same', 'flying unique:cards', 'o:flying']) {
            const c = new ScryfallQuery(text), w = c.where(), page = buildSearchPageSql(c, w);
            if (text === 'flying' || text === 'same') assert.ok(page.latePageSql);
            else assert.equal(page.latePageSql, null);
            for (const offset of [0, 175, 2100, 3000]) {
                const params = [...w.params, ...c.orderParams, 175, offset];
                const lateParams = [...params, ...c.orderParams];
                const expected = db.prepare(page.pageSql).all(...params);
                if (page.latePageSql) assert.deepEqual(db.prepare(page.latePageSql).all(...lateParams), expected, text);
                const result = execute({ ...page, countSql: buildSearchCountSql(c, w), countParams: w.params,
                    pageParams: params, latePageParams: lateParams }).result;
                assert.deepEqual(result.rows, expected, text);
            }
        }
        const query = { countSql: 'SELECT count(*) cnt FROM cards', countParams: [],
            pageSql: "SELECT 'direct' mode", pageParams: [], latePageSql: "SELECT 'late' mode", latePageParams: [] };
        assert.equal(execute(query).result.rows[0].mode, 'late');
        db.exec("DELETE FROM cards WHERE scryfall_id <> 'id-0'");
        assert.equal(execute(query).result.rows[0].mode, 'direct');
    } finally { db.close(); }
});
