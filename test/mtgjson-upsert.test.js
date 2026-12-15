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
