'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createDatabaseMigrations } = require('../backend/migrations');
const { createFtsRebuilder } = require('../backend/fts-rebuilder');
const { rebuildFtsIndex } = require('../backend/fts-recovery');

test('a partially populated FTS index stays pending across restart until the worker rebuilds it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-fts-recovery-'));
    const file = path.join(dir, 'cards.db');
    let db = new Database(file);
    const rebuilder = createFtsRebuilder({ workerPath: path.resolve(__dirname, '../backend/fts-rebuild-worker.js'), dbPath: file });
    function migrations() {
        return createDatabaseMigrations({ getDb: () => db, log() {}, auditLog() {} });
    }
    try {
        db.pragma('journal_mode = WAL');
        db.exec('CREATE TABLE cards (name TEXT, type_line TEXT, oracle_text TEXT, flavor_text TEXT); ' +
            'CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER); ' +
            "INSERT INTO cards(name) VALUES ('Old alpha'), ('Old beta')");
        assert.equal(migrations().ensureFtsIndex({ rebuild: false }), true);
        db.exec("INSERT INTO cards(name) VALUES ('New gamma')");
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM cards_fts_docsize').get().n, 1);
        db.close();
        db = new Database(file);
        assert.equal(migrations().ensureFtsIndex({ rebuild: false }), true);
        await rebuilder.rebuild();
        assert.equal(db.prepare("SELECT value FROM sync_state WHERE key = 'fts_rebuild_state'").get(), undefined);
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM cards_fts WHERE cards_fts MATCH 'old OR new'").get().n, 3);
        assert.equal(migrations().ensureFtsIndex({ rebuild: false }), false);
    } finally {
        await rebuilder.close();
        if (db.open) db.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});

test('a failed FTS rebuild keeps the pending marker', () => {
    const db = new Database(':memory:');
    try {
        db.exec("CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT); INSERT INTO sync_state VALUES ('fts_rebuild_state', 'pending')");
        assert.throws(() => rebuildFtsIndex(db));
        assert.equal(db.prepare('SELECT value FROM sync_state').get().value, 'pending');
    } finally {
        db.close();
    }
});
