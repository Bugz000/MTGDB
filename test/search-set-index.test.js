'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { SCHEMA_SQL } = require('../lib/schema');
const { createDatabaseMigrations } = require('../lib/migrations');
const { ScryfallQuery } = require('../lib/search-query');

test('set index migration replaces the binary index atomically and is idempotent', () => {
    const db = new Database(':memory:');
    try {
        db.exec(SCHEMA_SQL);
        db.exec('DROP INDEX idx_cards_set; CREATE INDEX idx_cards_set ON cards(set_code);');
        db.exec("INSERT INTO cards(scryfall_id,name,set_code) VALUES ('a','A','ABC'),('b','B','abc'),('c','C','xyz')");
        const migrations = createDatabaseMigrations({ getDb: () => db, log() {}, auditLog() {} });
        migrations.runStructuralMigrations();
        const c = new ScryfallQuery('set:abc'), w = c.where();
        const sql = 'SELECT scryfall_id FROM cards WHERE ' + w.sql + ' ORDER BY scryfall_id';
        assert.deepEqual(db.prepare(sql).all(...w.params), [{ scryfall_id: 'a' }, { scryfall_id: 'b' }]);
        const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...w.params).map(row => row.detail).join(' ');
        assert.match(plan, /SEARCH cards USING.*idx_cards_set/);
        const before = db.prepare("SELECT sql FROM sqlite_master WHERE name='idx_cards_set'").get().sql;
        migrations.runStructuralMigrations();
        assert.equal(db.prepare("SELECT sql FROM sqlite_master WHERE name='idx_cards_set'").get().sql, before);
    } finally { db.close(); }
});

test('failed set index migration retains the previous index', () => {
    const db = new Database(':memory:');
    try {
        db.exec(SCHEMA_SQL);
        db.exec('DROP INDEX idx_cards_set; CREATE INDEX idx_cards_set ON cards(set_code);');
        const wrapped = {
            prepare: sql => db.prepare(sql), transaction: fn => db.transaction(fn),
            exec(sql) {
                if (sql.startsWith('DROP INDEX idx_cards_set;')) {
                    db.exec('DROP INDEX idx_cards_set');
                    throw Error('simulated index build failure');
                }
                return db.exec(sql);
            },
        };
        const logs = [];
        createDatabaseMigrations({ getDb: () => wrapped, log: (...args) => logs.push(args), auditLog() {} }).runStructuralMigrations();
        assert.ok(logs.some(([tag]) => tag === 'DB_MIGRATE_ERR'));
        assert.doesNotMatch(db.prepare("SELECT sql FROM sqlite_master WHERE name='idx_cards_set'").get().sql, /NOCASE/);
    } finally { db.close(); }
});
