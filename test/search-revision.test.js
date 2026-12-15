'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { SCHEMA_SQL } = require('../lib/schema');
const { ensureSearchRevision } = require('../lib/search-revision');
const { createSearchExecutor } = require('../lib/search-execution');

test('search counts survive unrelated commits and invalidate on cards and tags', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-search-revision-'));
    const file = path.join(dir, 'cards.db');
    const writer = new Database(file);
    writer.pragma('journal_mode = WAL');
    writer.exec(SCHEMA_SQL);
    ensureSearchRevision(writer);
    ensureSearchRevision(writer);
    writer.exec("INSERT INTO cards(scryfall_id,name) VALUES ('a','Alpha'),('b','Beta')");
    const reader = new Database(file, { readonly: true });
    let visits = 0;
    reader.function('count_probe', () => { visits++; return 1; });
    const execute = createSearchExecutor(reader);
    const query = {
        countSql: 'SELECT COUNT(*) cnt FROM cards WHERE count_probe() AND (name LIKE ? OR EXISTS ' +
            '(SELECT 1 FROM card_tags WHERE scryfall_id = cards.scryfall_id AND tag = ?))',
        pageSql: 'SELECT scryfall_id FROM cards WHERE name LIKE ? OR EXISTS ' +
            '(SELECT 1 FROM card_tags WHERE scryfall_id = cards.scryfall_id AND tag = ?) ORDER BY scryfall_id',
        countParams: ['Alpha', 'x'], pageParams: ['Alpha', 'x'],
    };
    const run = () => execute(query).result;
    try {
        assert.equal(run().totalCards, 1);
        const initialVisits = visits;
        writer.exec("INSERT INTO image_cache(scryfall_id,type,face) VALUES ('a','small','front');" +
            "INSERT INTO manapool_sales(id,scryfall_id,date) VALUES ('s','a',1);" +
            "UPDATE cards SET mtgjson_data = '{}', price_usd = 4, name = name WHERE scryfall_id = 'a'");
        assert.equal(run().totalCards, 1);
        assert.equal(visits, initialVisits, 'unrelated writes retain the cached count');
        writer.exec("INSERT INTO card_tags(scryfall_id,tag) VALUES ('b','x')");
        assert.equal(run().totalCards, 2);
        assert.ok(visits > initialVisits);
        writer.exec("DELETE FROM card_tags WHERE scryfall_id = 'b'; UPDATE cards SET name = 'Other' WHERE scryfall_id = 'a'");
        assert.equal(run().totalCards, 0);
        writer.exec("INSERT INTO cards(scryfall_id,name) VALUES ('c','Alpha')");
        assert.equal(run().totalCards, 1);
        writer.exec("DELETE FROM cards WHERE scryfall_id = 'c'");
        assert.equal(run().totalCards, 0);
        const revision = () => writer.prepare('SELECT revision FROM search_revision WHERE id=1').get().revision;
        const before = revision();
        assert.throws(() => writer.transaction(() => { writer.exec("UPDATE cards SET name='Changed'"); throw Error('rollback'); })());
        assert.equal(revision(), before, 'revision changes roll back with the data');
    } finally {
        reader.close(); writer.close();
        for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
        fs.rmdirSync(dir);
    }
});
