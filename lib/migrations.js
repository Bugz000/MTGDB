'use strict';

const { MIGRATION_COLUMNS, FTS_TRIGGERS_SQL, CARD_SET_INDEX_SQL } = require('./schema');
const { FTS_REBUILD_KEY, MARK_PENDING_SQL, rebuildFtsIndex } = require('./fts-recovery');
const { ensureSearchRevision } = require('./search-revision');

function createDatabaseMigrations({ getDb, log, auditLog, migrationColumns = MIGRATION_COLUMNS }) {
    function ensureColumns(table, columns) {
        const db = getDb();
        let existing;
        try { existing = db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name); }
        catch (error) { return 0; }
        if (existing.length === 0) return 0;

        let added = 0;
        for (const [column, type] of Object.entries(columns)) {
            if (existing.includes(column)) continue;
            const addType = type.replace(' PRIMARY KEY', '');
            log('DB_MIGRATE', `Adding missing column ${table}.${column} (${addType})...`);
            try {
                db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${addType}`);
                added++;
            } catch (error) {
                log('DB_MIGRATE_ERR', `Could not add column ${table}.${column}: ${error.message}`);
            }
        }
        return added;
    }

    function migrateAllTables() {
        let added = 0;
        for (const [table, columns] of Object.entries(migrationColumns)) added += ensureColumns(table, columns);
        if (added > 0) auditLog('INFO', 'DB_MIGRATE', `Schema migration added ${added} missing column(s) to an older database.`);
        ensureSearchRevision(getDb());
        return added;
    }

    function runStructuralMigrations() {
        const db = getDb();
        // Existing databases used a binary index, which cannot serve set searches.
        try {
            const setIndex = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_cards_set'").get();
            if (setIndex && !/COLLATE\s+NOCASE/i.test(setIndex.sql)) {
                db.transaction(() => db.exec('DROP INDEX idx_cards_set; ' + CARD_SET_INDEX_SQL)).immediate();
                log('DB_MIGRATE', 'Updated set-code index to support case-insensitive searches.');
            }
        } catch (error) { log('DB_MIGRATE_ERR', 'Could not update set-code index: ' + error.message); }
        try {
            const oldIndex = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_sales_unique'").get();
            if (oldIndex) {
                log('DB_MIGRATE', 'Dropping obsolete idx_sales_unique (superseded by id-based conflict resolution — see changelog).');
                db.exec('DROP INDEX idx_sales_unique');
            }
        } catch (error) {
            log('DB_MIGRATE_ERR', `Could not drop legacy idx_sales_unique: ${error.message}`);
        }

        for (const indexName of ['idx_sales_date']) {
            try {
                const obsoleteIndex = db.prepare(
                    "SELECT sql FROM sqlite_master WHERE type='index' AND name=?"
                ).get(indexName);
                if (obsoleteIndex) {
                    log('DB_MIGRATE', 'Dropping unused ' + indexName + '; no current query filters on sale date alone.');
                    db.exec('DROP INDEX ' + indexName);
                }
            } catch (error) {
                log('DB_MIGRATE_ERR', 'Could not drop unused ' + indexName + ': ' + error.message);
            }
        }

        try {
            const imageColumns = db.prepare('PRAGMA table_info(image_cache)').all().map((column) => column.name);
            if (imageColumns.length > 0 && !imageColumns.includes('face')) {
                log('DB_MIGRATE', 'Rebuilding image_cache to add `face` to its primary key (double-faced card support)...');
                db.exec(`
                    ALTER TABLE image_cache RENAME TO image_cache_old_migrating;
                    CREATE TABLE image_cache (
                        scryfall_id     TEXT NOT NULL,
                        type            TEXT NOT NULL,
                        face            TEXT NOT NULL DEFAULT 'front',
                        rel_path        TEXT,
                        bytes           INTEGER,
                        sha256          TEXT,
                        cached_at       INTEGER,
                        PRIMARY KEY (scryfall_id, type, face)
                    );
                    INSERT INTO image_cache (scryfall_id, type, face, rel_path, bytes, sha256, cached_at)
                        SELECT scryfall_id, type, 'front', rel_path, bytes, sha256, cached_at FROM image_cache_old_migrating;
                    DROP TABLE image_cache_old_migrating;
                `);
            }
        } catch (error) {
            log('DB_MIGRATE_ERR', `Could not migrate image_cache to include face: ${error.message}`);
        }

        try { db.exec('CREATE INDEX IF NOT EXISTS idx_image_cache_hits ON image_cache(hit_count, last_hit_at)'); }
        catch (error) { log('DB_MIGRATE_ERR', `Could not create idx_image_cache_hits: ${error.message}`); }
    }

    function ensureFtsIndex({ rebuild = true } = {}) {
        const db = getDb();
        db.exec(`
            CREATE VIRTUAL TABLE IF NOT EXISTS cards_fts USING fts5(
                name, type_line, oracle_text, flavor_text,
                content='cards', content_rowid='rowid'
            );
        `);
        // External-content SELECTs read from `cards` even when the FTS index is empty.
        // The FTS5 docsize shadow table tells us whether any documents were indexed.
        const hasDocsize = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get('cards_fts_docsize');
        const hasFtsRows = hasDocsize && db.prepare('SELECT 1 FROM cards_fts_docsize LIMIT 1').get();
        const hasCards = db.prepare('SELECT 1 FROM cards LIMIT 1').get();
        const pending = db.prepare('SELECT value FROM sync_state WHERE key = ?').get(FTS_REBUILD_KEY)?.value === 'pending';
        const needsRebuild = pending || (!hasFtsRows && !!hasCards);
        if (needsRebuild) {
            db.exec(MARK_PENDING_SQL);
            if (rebuild) {
                log('DB_MIGRATE', 'Rebuilding the FTS5 index from existing cards...');
                rebuildFtsIndex(db);
            }
        }
        // Replace the legacy trigger once, atomically, on existing databases.
        const updateTrigger = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'cards_fts_au'").get();
        if (updateTrigger && !updateTrigger.sql.includes('old.rowid IS NOT new.rowid')) {
            db.transaction(() => {
                db.exec('DROP TRIGGER cards_fts_au');
                db.exec(FTS_TRIGGERS_SQL);
            })();
        } else {
            db.exec(FTS_TRIGGERS_SQL);
        }
        return needsRebuild;
    }

    return { ensureColumns, migrateAllTables, runStructuralMigrations, ensureFtsIndex };
}

module.exports = { createDatabaseMigrations };
