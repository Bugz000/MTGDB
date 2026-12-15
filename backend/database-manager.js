'use strict';

const fsSyncDefault = require('node:fs');

function createDatabaseManager({
    Database,
    dbPath,
    pragmas,
    registerFunctions = () => {},
    schemaSql,
    runStructuralMigrations = () => {},
    migrateAllTables = () => {},
    ensureFtsIndex = () => {},
    getDb,
    setDb,
    incrementGeneration = () => {},
    stats,
    log = () => {},
    auditLog = () => {},
    updateUI = () => {},
    updateCounts = () => {},
    restoreFromBestAvailableSnapshot = async () => false,
    beforeRestore = async () => {},
    fsSync = fsSyncDefault,
    removeSidecars = () => {},
    now = Date.now,
}) {
    async function initDatabase(attempt = 0, { recover = true, migrate = true } = {}) {
        if (attempt > 4) {
            stats.dbStatus = 'FATAL — see logs';
            auditLog('CRITICAL', 'DB_FATAL', 'Exhausted all database recovery attempts. Check disk space and filesystem permissions.');
            return false;
        }

        try {
            log('DB', 'Opening SQLite database connection at ' + dbPath + ' (attempt ' + (attempt + 1) + ')...');
            const db = new Database(dbPath);
            setDb(db);
            incrementGeneration();
            for (const pragma of pragmas) db.pragma(pragma);
            registerFunctions(db);

            if (migrate) {
                log('DB', 'Executing table creation schemas if not present...');
                db.exec(typeof schemaSql === 'function' ? schemaSql(db) : schemaSql);
                runStructuralMigrations();
                migrateAllTables();
                ensureFtsIndex();
            } else {
                // The HTTP process owns schema migrations; the importer opens the initialized database read-only to migration flow.
                db.prepare('SELECT 1 FROM cards LIMIT 1').get();
            }

            stats.dbStatus = 'ONLINE (WAL)';
            log('DB', 'Database initialized successfully.');
            updateCounts();
            return true;
        } catch (error) {
            log('DB_ERR', 'Database error during init: ' + error.message);
            stats.dbStatus = 'RECOVERING';
            updateUI();
            try { if (getDb()) getDb().close(); } catch (closeError) { /* best effort */ }
            setDb(null);
            if (!recover) throw error;

            try { await beforeRestore(error); }
            catch (readerError) { log('DB_READER_STOP_ERR', 'Could not stop database readers before recovery: ' + readerError.message); }

            let restored = false;
            try {
                restored = await restoreFromBestAvailableSnapshot('db-open-or-integrity-failure');
            } catch (restoreError) {
                log('DB_RESTORE_ERR', 'Snapshot restore failed: ' + restoreError.message + '. Falling back to a fresh database.');
            }
            if (restored) {
                log('DB_RESTORE_SUCCESS', 'Recovered database from a prior snapshot after open failure.');
            } else {
                log('DB_RESTORE', 'No usable snapshot was available. Starting with a fresh database.');
                if (fsSync.existsSync(dbPath)) {
                    const corruptPath = dbPath + '.corrupt.' + now();
                    try {
                        fsSync.renameSync(dbPath, corruptPath);
                        log('DB_RESTORE', 'Corrupt database preserved at ' + corruptPath);
                    } catch (renameError) {
                        try { fsSync.unlinkSync(dbPath); } catch (unlinkError) { /* best effort */ }
                    }
                }
                removeSidecars(dbPath);
            }
            return initDatabase(attempt + 1, { recover, migrate });
        }
    }

    function dbFileBytes() {
        let total = 0;
        for (const suffix of ['', '-wal', '-shm']) {
            const filePath = dbPath + suffix;
            if (fsSync.existsSync(filePath)) total += fsSync.statSync(filePath).size;
        }
        return total;
    }

    return { initDatabase, dbFileBytes };
}

module.exports = { createDatabaseManager };
