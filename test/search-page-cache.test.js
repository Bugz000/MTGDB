'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { SCHEMA_SQL } = require('../lib/schema');
const { ensureSearchRevision } = require('../lib/search-revision');
const { createSearchExecutor } = require('../lib/search-execution');
const { ScryfallQuery } = require('../lib/search-query');
const { buildSearchPageSql } = require('../lib/routes/search');

test('cached search pages refresh prices and invalidate on searchable changes', () => {
    const db = new Database(':memory:');
    try {
        db.exec(SCHEMA_SQL);
        ensureSearchRevision(db);
        db.exec("INSERT INTO cards(scryfall_id,name,price_usd) VALUES ('a','Alpha',1),('b','Beta',2)");
        let reads = 0;
        db.function('page_probe', () => ++reads);
        const execute = createSearchExecutor(db, { minPageMs: 0, maxPageEntries: 1 });
        const query = id => ({
            countSql: 'SELECT count(*) cnt FROM cards WHERE scryfall_id = ?',
            pageSql: 'SELECT scryfall_id,name,price_usd,price_usd_foil,price_eur,page_probe() probe FROM cards WHERE scryfall_id = ?',
            countParams: [id], pageParams: [id], cachePage: true,
        });
        const first = execute(query('a')).result.rows[0];
        first.name = 'mutated by caller';
        db.exec("UPDATE cards SET price_usd=9,price_usd_foil=4 WHERE scryfall_id='a'");
        const cached = execute(query('a')).result.rows[0];
        assert.equal(reads, 1);
        assert.equal(cached.name, 'Alpha');
        assert.equal(cached.price_usd, 9);
        assert.equal(cached.price_usd_foil, 4);
        db.exec("UPDATE cards SET name='Changed' WHERE scryfall_id='a'");
        assert.equal(execute(query('a')).result.rows[0].name, 'Changed');
        assert.equal(reads, 2);
        execute(query('b'));
        execute(query('a'));
        assert.equal(reads, 4, 'the least recently used page was evicted');
        execute({ ...query('a'), cachePage: false });
        assert.equal(reads, 5, 'ineligible pages always run');
    } finally { db.close(); }
});

test('search page caching excludes price-dependent ordering', () => {
    for (const [text, expected] of [['tag:flying', true], ['tag:flying order:usd', false], ['tag:flying order:eur', false]]) {
        const query = new ScryfallQuery(text);
        assert.equal(buildSearchPageSql(query, query.where()).cachePage, expected, text);
    }
});

test('oversized pages are never retained', () => {
    const db = new Database(':memory:');
    try {
        db.exec(SCHEMA_SQL);
        ensureSearchRevision(db);
        db.exec("INSERT INTO cards(scryfall_id,name) VALUES ('a','Alpha')");
        let reads = 0;
        db.function('page_probe', () => ++reads);
        const execute = createSearchExecutor(db, { minPageMs: 0, maxPageBytes: 1 });
        const query = {
            countSql: 'SELECT count(*) cnt FROM cards',
            pageSql: 'SELECT scryfall_id,name,page_probe() probe FROM cards',
            countParams: [], pageParams: [], cachePage: true,
        };
        execute(query);
        execute(query);
        assert.equal(reads, 2);
    } finally { db.close(); }
});
