'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const Database = require('better-sqlite3');
const { createDatabaseManager } = require('../backend/database-manager');
const { createDatabaseMigrations } = require('../backend/migrations');
const { removeDatabaseSidecars } = require('../backend/database-files');
const { DB_PRAGMAS, registerManaMatchFunction, SCHEMA_SQL } = require('../backend/schema');
const { createSqliteSearchPool } = require('../backend/sqlite-search-pool');
const { createFtsRebuilder } = require('../backend/fts-rebuilder');
const { createSnapshotRestorer } = require('../backend/snapshot-restorer');
const { ScryfallQuery } = require('../backend/search-query');

async function main() {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-sqlite-smoke-'));
    const dbPath = path.join(tempDir, 'cards.db');
    const searchPool = createSqliteSearchPool({
        workerPath: path.join(__dirname, '..', 'backend', 'sqlite-search-worker.js'),
        dbPath,
        size: 2,
    });
    const ftsRebuilder = createFtsRebuilder({
        workerPath: path.join(__dirname, '..', 'backend', 'fts-rebuild-worker.js'),
        dbPath,
    });
    const snapshotRestorer = createSnapshotRestorer({
        workerPath: path.join(__dirname, '..', 'backend', 'snapshot-restore-worker.js'),
    });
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
        const freshOpenStartedAt = performance.now();
        assert.equal(await manager.initDatabase(0, { recover: false }), true);
        const freshOpenMs = Number((performance.now() - freshOpenStartedAt).toFixed(2));
        assert.equal(stats.dbStatus, 'ONLINE (WAL)');
        assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');

        db.exec(`
            CREATE INDEX idx_sales_date ON manapool_sales(date);
        `);
        migrations.runStructuralMigrations();
        const salesIndexes = db.prepare('PRAGMA index_list(manapool_sales)').all().map((row) => row.name);
        assert.ok(salesIndexes.includes('idx_sales_lookup'));
        assert.ok(salesIndexes.includes('idx_sales_scryfall'));
        assert.ok(!salesIndexes.includes('idx_sales_date'));

        db.prepare(`
            INSERT INTO cards (scryfall_id, name, mana_cost, type_line, oracle_text, flavor_text)
            VALUES (?, ?, ?, ?, ?, ?)
        `).run('ci-card', 'CI Forest', '{2}{U}{U}', 'Creature — Test', 'Fast green mana.', 'A smoke test.');

        assert.ok(db.prepare('SELECT rowid FROM cards_fts WHERE cards_fts MATCH ?').get('green'));
        assert.equal(db.prepare('SELECT MANA_MATCH(?, ?, ?) AS matches').get('{2}{U}{U}', 'uu', '>=').matches, 1);
        db.exec(`DROP TRIGGER cards_fts_ai; DROP TRIGGER cards_fts_ad; DROP TRIGGER cards_fts_au; DROP TABLE cards_fts;`);
        assert.equal(migrations.ensureFtsIndex({ rebuild: false }), true);
        assert.ok(db.prepare('SELECT 1 FROM cards_fts LIMIT 1').get());
        assert.equal(db.prepare('SELECT 1 FROM cards_fts_docsize LIMIT 1').get(), undefined);
        await ftsRebuilder.rebuild();
        assert.ok(db.prepare('SELECT rowid FROM cards_fts WHERE cards_fts MATCH ?').get('green'));
        const search = new ScryfallQuery('oracle:"green mana"');
        const where = search.where();
        const workerResult = await searchPool.query({
            countSql: 'SELECT COUNT(*) AS cnt FROM cards WHERE ' + where.sql,
            pageSql: 'SELECT scryfall_id, name FROM cards WHERE ' + where.sql + ' ORDER BY name LIMIT ? OFFSET ?',
            countParams: where.params,
            pageParams: [...where.params, 175, 0],
        });
        assert.equal(workerResult.totalCards, 1);
        assert.equal(workerResult.rows[0].name, 'CI Forest');
        const manaSearch = new ScryfallQuery('m:uu');
        const manaWhere = manaSearch.where();
        const manaResult = await searchPool.query({
            countSql: 'SELECT COUNT(*) AS cnt FROM cards WHERE ' + manaWhere.sql,
            pageSql: 'SELECT scryfall_id, name FROM cards WHERE ' + manaWhere.sql + ' ORDER BY name LIMIT ? OFFSET ?',
            countParams: manaWhere.params,
            pageParams: [...manaWhere.params, 175, 0],
        });
        assert.equal(manaResult.totalCards, 1);
        assert.equal(manaResult.rows[0].name, 'CI Forest');
        await searchPool.close();

        const { createManapoolImportService } = require('../backend/manapool-import');
        const sales = [1, 2].map((id) => ({
            id: 'ci-sale-' + id,
            scryfall_id: 'ci-card',
            date: 1_700_000_000 + id,
            price: 1.25,
            condition: 'NM',
            foil: 0,
            language: 'en',
            quantity: 1,
            raw_data: '{}',
            source_date: '2026-12-14',
            ingested_at: Date.now(),
        }));
        const salesImporter = createManapoolImportService({
            getDb: () => db,
            getLedger: () => ({
                exists: () => true,
                async replay(onRow) {
                    for (const sale of sales) onRow(sale);
                    return { malformed: 0 };
                },
            }),
            withImportLock: (_tag, task) => task(),
            updateCounts: () => {},
            log: () => {},
        });
        assert.deepEqual(await salesImporter.restoreFromLedger(), { restored: 2, malformed: 0 });
        assert.equal(db.prepare('SELECT value FROM sync_state WHERE key = ?').get('manapool_ledger_restore_state').value, 'complete');
        const restoredSalesIndexes = db.prepare('PRAGMA index_list(manapool_sales)').all().map((row) => row.name);
        assert.ok(restoredSalesIndexes.includes('idx_sales_scryfall'));
        assert.ok(restoredSalesIndexes.includes('idx_sales_lookup'));
        const salesPlan = db.prepare(
            'EXPLAIN QUERY PLAN SELECT date, price FROM manapool_sales WHERE scryfall_id = ? ORDER BY date DESC LIMIT 500'
        ).all('ci-card');
        assert.ok(salesPlan.some((row) => row.detail.includes('idx_sales_lookup')));

        const sqliteVersion = db.prepare('SELECT sqlite_version() AS version').get().version;
        db.close();
        db = null;

        const repeatOpenStartedAt = performance.now();
        assert.equal(await manager.initDatabase(0, { recover: false }), true);
        const repeatOpenMs = Number((performance.now() - repeatOpenStartedAt).toFixed(2));
        assert.equal(db.prepare('SELECT name FROM cards WHERE scryfall_id = ?').get('ci-card').name, 'CI Forest');
        assert.ok(db.prepare('SELECT rowid FROM cards_fts WHERE cards_fts MATCH ?').get('green'));

        db.pragma('wal_checkpoint(TRUNCATE)');
        db.close();
        db = null;
        const snapshotPath = path.join(tempDir, 'cards.db.bak');
        fs.copyFileSync(dbPath, snapshotPath);
        removeDatabaseSidecars(dbPath);
        const restoreStartedAt = performance.now();
        const restoreResult = await snapshotRestorer.restore(snapshotPath, dbPath);
        const snapshotRestoreMs = Number((performance.now() - restoreStartedAt).toFixed(2));
        assert.equal(restoreResult.ok, true);
        db = new Database(dbPath);
        assert.equal(db.prepare('SELECT name FROM cards WHERE scryfall_id = ?').get('ci-card').name, 'CI Forest');
        assert.ok(db.prepare('SELECT rowid FROM cards_fts WHERE cards_fts MATCH ?').get('green'));

        db.close();
        db = null;
        fs.writeFileSync(dbPath, 'not a sqlite database');
        const recoveryStartedAt = performance.now();
        assert.equal(await manager.initDatabase(), true);
        const corruptRecoveryMs = Number((performance.now() - recoveryStartedAt).toFixed(2));
        assert.equal(stats.dbStatus, 'ONLINE (WAL)');
        assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');
        assert.equal(db.prepare('SELECT COUNT(*) AS count FROM cards').get().count, 0);
        assert.equal(fs.readdirSync(tempDir).filter((name) => name.startsWith('cards.db.corrupt.')).length, 1);

        process.stdout.write(`${JSON.stringify({ ok: true, sqliteVersion, timingsMs: { freshOpen: freshOpenMs, repeatOpen: repeatOpenMs, snapshotRestore: snapshotRestoreMs, corruptRecovery: corruptRecoveryMs }, checks: ['fresh-open', 'wal', 'migrations', 'fts-trigger', 'mana-match', 'deferred-fts-detection', 'worker-fts-rebuild', 'worker-fts-search', 'worker-mana-search', 'repeat-open', 'worker-snapshot-restore-integrity', 'corrupt-recovery', 'sales-index-migration', 'ledger-index-rebuild'] })}\n`);
    } finally {
        await searchPool.close();
        await ftsRebuilder.close();
        await snapshotRestorer.close();
        try { if (db && db.open) db.close(); } finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    }
}

main().catch((error) => {
    process.stderr.write(`${error.stack || error}\n`);
    process.exitCode = 1;
});
