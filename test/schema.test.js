'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    CARD_TABLE_COLUMNS,
    buildCreateCardsTableSQL,
    MIGRATION_COLUMNS,
    SCHEMA_SQL,
    FTS_TRIGGERS_SQL,
    DB_PRAGMAS,
    registerManaMatchFunction,
} = require('../backend/schema');

test('card table creation and migration share the same complete column contract', () => {
    const createSql = buildCreateCardsTableSQL();

    assert.match(createSql, /CREATE TABLE IF NOT EXISTS cards/);
    for (const column of Object.keys(CARD_TABLE_COLUMNS)) assert.match(createSql, new RegExp(`\\b${column}\\b`));
    assert.equal(MIGRATION_COLUMNS.cards, CARD_TABLE_COLUMNS);
    assert.ok(Object.keys(CARD_TABLE_COLUMNS).includes('scryfall_synced_at'));
});

test('schema declares all expected card, sale, tag, ruling, and audit tables and indexes', () => {
    for (const table of [
        'cards', 'card_tags', 'oracle_tags', 'illustration_tags', 'rulings',
        'manapool_sales', 'image_cache', 'sync_state', 'import_audit', 'audit_log',
    ]) assert.match(SCHEMA_SQL, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}`));

    for (const index of ['idx_cards_name', 'idx_cards_missing_scry', 'idx_sales_scryfall', 'idx_sales_lookup', 'idx_rulings_oracle', 'idx_oracle_tags_slug']) {
        assert.match(SCHEMA_SQL, new RegExp(`CREATE INDEX IF NOT EXISTS ${index}`));
    }
    assert.doesNotMatch(SCHEMA_SQL, /idx_sales_date/);
    assert.deepEqual(Object.keys(MIGRATION_COLUMNS), [
        'cards', 'card_tags', 'oracle_tags', 'illustration_tags', 'rulings',
        'manapool_sales', 'image_cache', 'sync_state', 'import_audit', 'audit_log',
    ]);
});

test('FTS triggers keep the external-content index in sync for inserts, updates, and deletes', () => {
    assert.match(FTS_TRIGGERS_SQL, /AFTER INSERT ON cards/);
    assert.match(FTS_TRIGGERS_SQL, /AFTER UPDATE ON cards/);
    assert.match(FTS_TRIGGERS_SQL, /AFTER DELETE ON cards/);
    assert.equal((FTS_TRIGGERS_SQL.match(/CREATE TRIGGER IF NOT EXISTS/g) || []).length, 3);
});

test('SQLite pragmas retain WAL, bounded cache, in-memory temp storage, and busy timeout', () => {
    assert.ok(DB_PRAGMAS.includes('journal_mode = WAL'));
    assert.ok(DB_PRAGMAS.includes('synchronous = NORMAL'));
    assert.ok(DB_PRAGMAS.includes('busy_timeout = 15000'));
    assert.ok(DB_PRAGMAS.includes('cache_size = -262144'));
    assert.ok(DB_PRAGMAS.includes('temp_store = MEMORY'));
});
test('database manager can register the MANA_MATCH SQL function', () => {
    let registration;
    registerManaMatchFunction({
        function: (...args) => { registration = args; },
    });
    assert.equal(registration[0], 'MANA_MATCH');
    assert.deepEqual(registration[1], { deterministic: true });
    assert.equal(registration[2]('{2}{U}{U}', 'uu', '>='), 1);
    assert.equal(registration[2]('{U}{R}', '{U}{U}', '='), 0);
});

test('matcher registration failures are logged without hiding database initialization', () => {
    const logs = [];
    registerManaMatchFunction({
        function() { throw new Error('unsupported function'); },
    }, (...args) => logs.push(args));
    assert.deepEqual(logs, [['DB_ERR', 'Failed to register MANA_MATCH SQL function: unsupported function']]);
});
