'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { SCHEMA_SQL } = require('../lib/schema');
const { createCardTagUpserter } = require('../lib/card-tags');

test('batched tags preserve conflicts and handle multiple statement sizes', () => {
    const db = new Database(':memory:');
    try {
        db.exec(SCHEMA_SQL);
        const upsert = createCardTagUpserter({ getDb: () => db, log() {} });
        upsert('card-0', ['existing'], 'original');
        const entries = Array.from({ length: 100 }, (_, i) => ({
            row: { scryfall_id: 'card-' + i }, tags: ['a', 'b', 'c', 'existing'],
        }));
        upsert.batch(entries, 'metadata');
        assert.equal(db.prepare('SELECT count(*) n FROM card_tags').get().n, 400);
        assert.equal(db.prepare("SELECT source FROM card_tags WHERE scryfall_id='card-0' AND tag='existing'").get().source, 'original');
        upsert.batch(entries, 'other');
        assert.equal(db.prepare('SELECT count(*) n FROM card_tags').get().n, 400);
    } finally { db.close(); }
});

test('batched tags roll back with their parent transaction on failure', () => {
    const db = new Database(':memory:');
    try {
        db.exec(SCHEMA_SQL);
        db.exec("CREATE TRIGGER reject_tag BEFORE INSERT ON card_tags WHEN new.tag = 'bad' BEGIN SELECT RAISE(ABORT, 'bad tag'); END");
        const upsert = createCardTagUpserter({ getDb: () => db, log() {} });
        assert.throws(() => db.transaction(() => {
            db.exec("INSERT INTO cards(scryfall_id,name) VALUES ('a','A')");
            upsert.batch([{ row: { scryfall_id: 'a' }, tags: ['good', 'bad'] }], 'metadata');
        })(), /bad tag/);
        assert.equal(db.prepare('SELECT count(*) n FROM cards').get().n, 0);
        assert.equal(db.prepare('SELECT count(*) n FROM card_tags').get().n, 0);
        assert.throws(() => upsert.batch([{ row: { scryfall_id: 'a' }, tags: ['good', 'bad'] }], 'metadata'), /bad tag/);
        assert.equal(db.prepare('SELECT count(*) n FROM card_tags').get().n, 0);
    } finally { db.close(); }
});
