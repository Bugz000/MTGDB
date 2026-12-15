'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { SCHEMA_SQL } = require('../lib/schema');
const { UPSERT_FROM_SCRYFALL_SQL, SCRYFALL_POSITIONAL_SQL, SCRYFALL_BIND_COLUMNS,
    mapScryfallCardToRow } = require('../lib/card-mapping');

test('positional Scryfall bindings match named inserts and conflict updates', () => {
    const named = new Database(':memory:'), positional = new Database(':memory:');
    try {
        named.exec(SCHEMA_SQL);
        positional.exec(SCHEMA_SQL);
        const a = named.prepare(UPSERT_FROM_SCRYFALL_SQL), b = positional.prepare(SCRYFALL_POSITIONAL_SQL);
        const id = '00000000-0000-4000-8000-000000000001';
        for (const card of [
            { id, name: 'First', set: 'abc', oracle_text: 'Text', prices: { usd: '1.25' } },
            { id, name: 'Second', set: 'abc', colors: ['R'] },
        ]) {
            const row = mapScryfallCardToRow(card, 'test');
            row.updated_at = row.scryfall_synced_at = 123;
            assert.ok(SCRYFALL_BIND_COLUMNS.every(key => row[key] !== undefined));
            a.run(row);
            b.run(SCRYFALL_BIND_COLUMNS.map(key => row[key]));
        }
        assert.deepEqual(positional.prepare('SELECT * FROM cards').all(), named.prepare('SELECT * FROM cards').all());
    } finally { named.close(); positional.close(); }
});
