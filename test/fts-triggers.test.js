'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createDatabaseMigrations } = require('../lib/migrations');

test('legacy FTS trigger upgrades without reindexing unchanged text', () => {
    const db = new Database(':memory:');
    try {
        db.exec('CREATE TABLE cards (id TEXT PRIMARY KEY, name TEXT, type_line TEXT, oracle_text TEXT, flavor_text TEXT, price REAL);' +
            'CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER);');
        const migrations = createDatabaseMigrations({ getDb: () => db, log() {}, auditLog() {} });
        migrations.ensureFtsIndex();
        db.exec("INSERT INTO cards VALUES ('a', 'Lightning Bolt', 'Instant', 'Deal damage', NULL, 1)");
        db.exec('DROP TRIGGER cards_fts_au; CREATE TRIGGER cards_fts_au AFTER UPDATE ON cards BEGIN ' +
            "INSERT INTO cards_fts(cards_fts, rowid, name, type_line, oracle_text, flavor_text) VALUES ('delete', old.rowid, old.name, old.type_line, old.oracle_text, old.flavor_text); " +
            'INSERT INTO cards_fts(rowid, name, type_line, oracle_text, flavor_text) VALUES (new.rowid, new.name, new.type_line, new.oracle_text, new.flavor_text); END;');
        migrations.ensureFtsIndex();
        const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
        const matches = (term) => db.prepare('SELECT rowid FROM cards_fts WHERE cards_fts MATCH ?').all(term);
        const before = changes();
        db.exec("UPDATE cards SET price = 2, name = name, flavor_text = NULL WHERE id = 'a'");
        assert.equal(changes() - before, 1, 'unchanged indexed fields must not write to FTS');
        assert.equal(matches('Lightning').length, 1);
        db.exec("UPDATE cards SET name = 'Counterspell', flavor_text = 'Blue magic' WHERE id = 'a'");
        assert.equal(matches('Lightning').length, 0);
        assert.equal(matches('Counterspell').length, 1);
        assert.equal(matches('Blue').length, 1);
        db.exec("UPDATE cards SET rowid = 42, flavor_text = NULL WHERE id = 'a'");
        assert.deepEqual(matches('Counterspell'), [{ rowid: 42 }]);
        assert.equal(matches('Blue').length, 0);
        db.exec("INSERT INTO cards_fts(cards_fts, rank) VALUES ('integrity-check', 1)");
        migrations.ensureFtsIndex();
        assert.equal(matches('Counterspell').length, 1);
    } finally {
        db.close();
    }
});
