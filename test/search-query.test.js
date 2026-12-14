'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ScryfallQuery } = require('../backend/search-query');

test('bare phrases compile to scoped FTS and name relevance ordering', () => {
    const query = new ScryfallQuery('lightning bolt');
    assert.equal(query.ok, true);
    assert.match(query.whereSql, /cards_fts MATCH/);
    assert.deepEqual(query.params, [
        '{name}: lightning* bolt* OR {type_line oracle_text flavor_text}: lightning* bolt*',
    ]);
    assert.deepEqual(query.orderParams, ['lightning bolt', 'lightning bolt%', '%lightning bolt%']);
    assert.match(query.orderSql, /WHEN name = \? COLLATE NOCASE THEN 0/);
});

test('quoted exact names use a case-insensitive equality clause', () => {
    const query = new ScryfallQuery('!"Black Lotus"');
    assert.equal(query.ok, true);
    assert.match(query.whereSql, /name = \? COLLATE NOCASE/);
    assert.deepEqual(query.params, ['Black Lotus']);
    assert.equal(query.orderParams.length, 0);
});

test('color, type, and numeric filters compose with ordered parameters', () => {
    const query = new ScryfallQuery('c:ur t:creature mv<=3');
    assert.equal(query.ok, true);
    assert.match(query.whereSql, /color_mask/);
    assert.match(query.whereSql, /type_line LIKE/);
    assert.match(query.whereSql, /cmc <= \?/);
    assert.deepEqual(query.params, [10, 10, '%creature%', 3]);
});

test('mana and format filters preserve their SQLite function and JSON clauses', () => {
    const mana = new ScryfallQuery('m:uu');
    assert.match(mana.whereSql, /MANA_MATCH\(mana_cost, \?, \?\)/);
    assert.deepEqual(mana.params, ['uu', '>=']);

    const format = new ScryfallQuery('format:commander');
    assert.match(format.whereSql, /json_extract\(legalities/);
    assert.deepEqual(format.params, ['commander']);
});

test('unique cards keeps the latest-printing window filter and its parameters', () => {
    const query = new ScryfallQuery('unique:cards c:red');
    const where = query.where();
    assert.match(where.sql, /ROW_NUMBER\(\) OVER/);
    assert.match(where.sql, /PARTITION BY COALESCE\(oracle_id, scryfall_id\)/);
    assert.deepEqual(where.params, [8, 8, 8, 8]);
});

test('order modifiers select a safe known SQL order and direction', () => {
    const query = new ScryfallQuery('lightning bolt order:released direction:desc');
    assert.equal(query.orderSql, 'released_at DESC');
    assert.deepEqual(query.orderParams, []);
});
