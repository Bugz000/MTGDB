'use strict';

const fsSyncDefault = require('node:fs');
const { preserveDatabaseFiles } = require('./database-files');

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
            // Page size can only be set before the first write and before WAL.
            // Keep existing databases unchanged to avoid a full-file rewrite.
            if (migrate && db.pragma('page_count', { simple: true }) === 0) db.pragma('page_size = 16384');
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
            let closeError;
            try { if (getDb()) getDb().close(); } catch (error) { closeError = error; }
            setDb(null);
            if (!recover) throw error;

            const corrupted = /^SQLITE_(CORRUPT|NOTADB|FORMAT)(_|$)/.test(error.code || '');
            const failClosed = (reason) => {
                stats.dbStatus = 'FATAL — see logs';
                auditLog('CRITICAL', 'DB_STARTUP_FAILED', reason);
                return false;
            };
            if (!corrupted) return failClosed('Database startup failed without a corruption error: ' + error.message);
            if (closeError) return failClosed('Could not close the database before recovery: ' + closeError.message);

            try { await beforeRestore(error); }
            catch (readerError) { return failClosed('Could not stop database readers before recovery: ' + readerError.message); }

            try {
                const preserved = preserveDatabaseFiles(dbPath, now(), fsSync);
                if (preserved) log('DB_RESTORE', 'Original database files preserved at ' + preserved);
            } catch (preserveError) {
                return failClosed('Could not preserve database files before recovery: ' + preserveError.message);
            }

            let restored = false;
            try {
                restored = await restoreFromBestAvailableSnapshot('db-corruption');
            } catch (restoreError) {
                log('DB_RESTORE_ERR', 'Snapshot restore failed: ' + restoreError.message);
            }
            if (restored) {
                log('DB_RESTORE_SUCCESS', 'Recovered database from a prior snapshot after corruption.');
            } else {
                if (fsSync.existsSync(dbPath)) {
                    return failClosed('Snapshot recovery left a database at the live path; inspect it before retrying.');
                }
                log('DB_RESTORE', 'No usable snapshot was available. Starting with a fresh database.');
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
