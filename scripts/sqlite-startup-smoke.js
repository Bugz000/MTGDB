'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');
const { createDatabaseManager } = require('../backend/database-manager');
const { createDatabaseMigrations } = require('../backend/migrations');
const { removeDatabaseSidecars } = require('../backend/database-files');
const { DB_PRAGMAS, registerManaMatchFunction, SCHEMA_SQL } = require('../backend/schema');

async function main() {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-sqlite-smoke-'));
    const dbPath = path.join(tempDir, 'cards.db');
    const stats = { dbStatus: 'BOOTING', rollbacksPerformed: 0 };
    let db = null;

    const migrations = createDatabaseMigrations({
        getDb: () => db,
        log: () => {},
        auditLog: () => {},
    });
    const manager = createDatabaseManager({
        Database,
        dbPath,
        pragmas: DB_PRAGMAS,
        registerFunctions: registerManaMatchFunction,
        schemaSql: SCHEMA_SQL,
        ...migrations,
        getDb: () => db,
        setDb: (connection) => { db = connection; },
        stats,
        log: () => {},
        auditLog: () => {},
        updateUI: () => {},
        updateCounts: () => {},
        restoreFromBestAvailableSnapshot: async () => false,
        fsSync: fs,
        removeSidecars: removeDatabaseSidecars,
    });

    try {
        assert.equal(await manager.initDatabase(0, { recover: false }), true);
        assert.equal(stats.dbStatus, 'ONLINE (WAL)');
        assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');

        db.prepare(`
            INSERT INTO cards (scryfall_id, name, mana_cost, type_line, oracle_text, flavor_text)
            VALUES (?, ?, ?, ?, ?, ?)
        `).run('ci-card', 'CI Forest', '{2}{U}{U}', 'Creature — Test', 'Fast green mana.', 'A smoke test.');

        assert.ok(db.prepare('SELECT rowid FROM cards_fts WHERE cards_fts MATCH ?').get('green'));
        assert.equal(db.prepare('SELECT MANA_MATCH(?, ?, ?) AS matches').get('{2}{U}{U}', 'uu', '>=').matches, 1);

        const sqliteVersion = db.prepare('SELECT sqlite_version() AS version').get().version;
        db.close();
        db = null;

        assert.equal(await manager.initDatabase(0, { recover: false }), true);
        assert.equal(db.prepare('SELECT name FROM cards WHERE scryfall_id = ?').get('ci-card').name, 'CI Forest');
        assert.ok(db.prepare('SELECT rowid FROM cards_fts WHERE cards_fts MATCH ?').get('green'));

        process.stdout.write(`${JSON.stringify({ ok: true, sqliteVersion, checks: ['fresh-open', 'wal', 'migrations', 'fts-trigger', 'mana-match', 'repeat-open'] })}\n`);
    } finally {
        try { if (db && db.open) db.close(); } finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    }
}

main().catch((error) => {
    process.stderr.write(`${error.stack || error}\n`);
    process.exitCode = 1;
});