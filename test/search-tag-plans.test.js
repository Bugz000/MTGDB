'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { SCHEMA_SQL } = require('../lib/schema');
const { ScryfallQuery } = require('../lib/search-query');

test('set-based tag searches preserve correlated matches and negation', () => {
    const db = new Database(':memory:');
    try {
        db.exec(SCHEMA_SQL);
        db.exec("INSERT INTO cards(scryfall_id,name,oracle_id,illustration_id) VALUES ('a','A','o','i'),('b','B','o',NULL),('c','C',NULL,'j'),('d','D',NULL,NULL);");
        db.exec("INSERT INTO card_tags(scryfall_id,tag) VALUES ('a','keyword:flying'),('c','keyword:haste'),(NULL,'flying');");
        db.exec("INSERT INTO oracle_tags(tag_id,slug,oracle_id) VALUES ('t','flying','o'),('u','rare','o'),('v','flying',NULL);");
        db.exec("INSERT INTO illustration_tags(tag_id,slug,illustration_id) VALUES ('t','flying','i'),('u','forest','j'),('v','flying',NULL);");
        const tag = '(EXISTS (SELECT 1 FROM card_tags WHERE scryfall_id = cards.scryfall_id AND tag LIKE ?) OR ' +
            'EXISTS (SELECT 1 FROM oracle_tags WHERE oracle_id = cards.oracle_id AND slug LIKE ?) OR ' +
            'EXISTS (SELECT 1 FROM illustration_tags WHERE illustration_id = cards.illustration_id AND slug LIKE ?))';
        const art = 'EXISTS (SELECT 1 FROM illustration_tags WHERE illustration_id = cards.illustration_id AND slug LIKE ?)';
        for (const text of ['tag:flying', '-tag:flying', 'tag:rare', 'tag:missing', 'art:flying', '-art:forest', 'art:missing']) {
            const query = new ScryfallQuery(text), where = query.where();
            const legacy = (text.startsWith('-') ? 'NOT ' : '') + (text.includes('art:') ? art : tag);
            const select = 'SELECT scryfall_id FROM cards WHERE ';
            assert.deepEqual(db.prepare(select + where.sql + ' ORDER BY scryfall_id').all(...where.params),
                db.prepare(select + legacy + ' ORDER BY scryfall_id').all(...where.params), text);
        }
    } finally { db.close(); }
});

test('high-cardinality metadata and wildcard searches retain all tag matches', () => {
    const db = new Database(':memory:');
    try {
        db.exec(SCHEMA_SQL);
        db.exec("INSERT INTO cards(scryfall_id,name) VALUES ('a','A'),('b','B'),('c','C')");
        const insert = db.prepare('INSERT INTO card_tags(scryfall_id,tag) VALUES (?,?)');
        db.transaction(() => {
            for (let i = 0; i < 2100; i++) insert.run('a', 'tag-' + String(i).padStart(4, '0'));
            insert.run('b', 'ZZZ-Needle'); insert.run('c', 'keyword:flying'); insert.run('c', null);
        })();
        for (const [text, expected] of [['tag:needle',['b']], ['tag:FLYING',['c']], ['tag:missing',[]], ['tag:fl_ing',['c']], ['-tag:needle',['a','c']]]) {
            const where = new ScryfallQuery(text).where();
            const rows = db.prepare('SELECT scryfall_id FROM cards WHERE ' + where.sql + ' ORDER BY scryfall_id').all(...where.params);
            assert.deepEqual(rows.map(row => row.scryfall_id), expected, text);
        }
    } finally { db.close(); }
});
