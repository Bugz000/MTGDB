'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { SCHEMA_SQL, FTS_TRIGGERS_SQL } = require('../lib/schema');
const { BatchWriter } = require('../lib/batch-writer');
const {
    mapMtgjsonCardToRow, UPSERT_FROM_MTGJSON_SQL, GUARDED_UPSERT_FROM_MTGJSON_SQL,
} = require('../lib/card-mapping');

test('guarded MTGJSON updates match full updates for unchanged, changed and null indexed fields', () => {
    const ids = [1, 2, 3, 4].map(n => '00000000-0000-4000-8000-00000000000' + n);
    const initial = ids.slice(0, 3).map((id, i) => ({
        identifiers: { scryfallId: id }, uuid: 'uuid-' + i,
        name: 'Name ' + i, setCode: 'ABC', rarity: 'common', manaValue: i, type: 'Creature', text: 'Old text',
    }));
    const changed = [
        { ...initial[0], text: 'New text' },
        { ...initial[1], name: 'Renamed', rarity: 'rare', manaValue: 5 },
        { identifiers: { scryfallId: ids[2] }, uuid: 'updated' },
        { identifiers: { scryfallId: ids[3] }, name: 'Inserted', rarity: 'rare', manaValue: 2 },
    ];
    function run(guarded) {
        const db = new Database(':memory:');
        try {
            db.exec(SCHEMA_SQL);
            db.exec("CREATE VIRTUAL TABLE cards_fts USING fts5(name, type_line, oracle_text, flavor_text, content='cards', content_rowid='rowid')");
            db.exec(FTS_TRIGGERS_SQL);
            const full = db.prepare(UPSERT_FROM_MTGJSON_SQL);
            for (const card of initial) full.run(mapMtgjsonCardToRow(card, 'initial'));
            const writer = new BatchWriter(db, guarded ? GUARDED_UPSERT_FROM_MTGJSON_SQL : UPSERT_FROM_MTGJSON_SQL,
                { size: 2, fallbackSql: guarded ? UPSERT_FROM_MTGJSON_SQL : null });
            for (const card of changed) {
                const row = mapMtgjsonCardToRow(card, 'updated');
                row.updated_at = 123;
                writer.push(row);
            }
            writer.flush();
            assert.equal(writer.written, 4);
            db.exec("INSERT INTO cards_fts(cards_fts, rank) VALUES ('integrity-check', 1)");
            return db.prepare('SELECT * FROM cards ORDER BY scryfall_id').all();
        } finally { db.close(); }
    }
    // Both runs must share timestamps on untouched columns.
    const normalize = rows => rows.map(({ updated_at, ...row }) => row);
    assert.deepEqual(normalize(run(true)), normalize(run(false)));
});

test('guarded MTGJSON batches match ordered full upserts with conflicts, inserts and duplicates', () => {
    const { createMtgjsonBatchRun } = require('../lib/mtgjson-batch-run');
    const a = new Database(':memory:'), b = new Database(':memory:');
    try {
        for (const db of [a, b]) {
            db.exec(SCHEMA_SQL);
            db.exec("CREATE VIRTUAL TABLE cards_fts USING fts5(name, type_line, oracle_text, flavor_text, content='cards', content_rowid='rowid')");
            db.exec(FTS_TRIGGERS_SQL);
        }
        const make = (id, version) => {
            const row = mapMtgjsonCardToRow({ identifiers: { scryfallId: 'id-' + id }, uuid: 'uuid-' + id,
                name: 'Name ' + (version && id % 4 === 0 ? 'changed-' : '') + id,
                rarity: id % 2 ? 'common' : 'rare', manaValue: id % 5,
                type: 'Creature', text: 'Text ' + version }, 'sync-' + version);
            row.updated_at = version;
            return row;
        };
        for (const db of [a, b]) {
            const insert = db.prepare(UPSERT_FROM_MTGJSON_SQL);
            for (let i = 0; i < 60; i++) insert.run(make(i, 0));
        }
        const rows = Array.from({ length: 75 }, (_, i) => make(i, 1));
        rows.push(make(42, 2), make(42, 3));
        const single = a.prepare(UPSERT_FROM_MTGJSON_SQL);
        a.transaction(() => { for (const row of rows) single.run(row); })();
        const writer = new BatchWriter(b, null, { size: 80, batchRun: createMtgjsonBatchRun(b) });
        for (const row of rows) writer.push(row);
        writer.flush();
        assert.equal(writer.written, rows.length);
        for (const db of [a, b]) db.exec("INSERT INTO cards_fts(cards_fts, rank) VALUES ('integrity-check', 1)");
        assert.deepEqual(b.prepare('SELECT * FROM cards ORDER BY scryfall_id').all(),
            a.prepare('SELECT * FROM cards ORDER BY scryfall_id').all());
    } finally { a.close(); b.close(); }
});

test('MTGJSON multi-row group sizes preserve output and respect SQLite bind limits', () => {
    const { createMtgjsonBatchRun } = require('../lib/mtgjson-batch-run');
    const databases = [new Database(':memory:'), new Database(':memory:')];
    try {
        for (const db of databases) {
            db.exec(SCHEMA_SQL);
            db.exec("CREATE VIRTUAL TABLE cards_fts USING fts5(name, type_line, oracle_text, flavor_text, content='cards', content_rowid='rowid')");
            db.exec(FTS_TRIGGERS_SQL);
        }
        const rows = Array.from({ length: 83 }, (_, i) => mapMtgjsonCardToRow({
            identifiers: { scryfallId: 'group-' + i }, uuid: 'uuid-' + i,
            name: 'Card ' + i, rarity: i % 2 ? 'common' : 'rare', text: 'Text ' + i,
        }, 'group-size-test'));
        for (const [db, groupSize] of databases.map((db, index) => [db, index ? 40 : 32])) {
            db.transaction(createMtgjsonBatchRun(db, groupSize))(rows);
            db.exec("INSERT INTO cards_fts(cards_fts, rank) VALUES ('integrity-check', 1)");
        }
        const a = databases[0].prepare('SELECT * FROM cards ORDER BY scryfall_id').all();
        const b = databases[1].prepare('SELECT * FROM cards ORDER BY scryfall_id').all();
        assert.deepEqual(b, a);
        assert.equal(a.length, 83);
        assert.throws(() => createMtgjsonBatchRun(databases[0], 53), /portable bind limit/);
    } finally { for (const db of databases) db.close(); }
});

test('a failed guarded MTGJSON batch rolls back preceding groups', () => {
    const { createMtgjsonBatchRun } = require('../lib/mtgjson-batch-run');
    const db = new Database(':memory:');
    try {
        db.exec(SCHEMA_SQL);
        db.exec("CREATE TRIGGER reject_mtgjson BEFORE INSERT ON cards WHEN new.name = 'bad' BEGIN SELECT RAISE(ABORT, 'bad card'); END");
        const writer = new BatchWriter(db, null, { size: 40, batchRun: createMtgjsonBatchRun(db) });
        for (let i = 0; i < 39; i++) writer.push(mapMtgjsonCardToRow({ identifiers: { scryfallId: 'id-' + i }, name: 'good' }, 's'));
        assert.throws(() => writer.push(mapMtgjsonCardToRow({ identifiers: { scryfallId: 'bad' }, name: 'bad' }, 's')), /bad card/);
        assert.equal(db.prepare('SELECT count(*) n FROM cards').get().n, 0);
        assert.equal(writer.written, 0);
    } finally { db.close(); }
});
