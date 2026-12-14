'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDatabaseMigrations } = require('../backend/migrations');

function fakeDatabase({ columns = {}, oldIndex = false, hasFtsRows = false, hasCards = false, failAlter = null } = {}) {
    const executions = [];
    return {
        executions,
        prepare(sql) {
            return {
                all() {
                    const table = sql.match(/PRAGMA table_info\(([^)]+)\)/)?.[1];
                    return (columns[table] || []).map((name) => ({ name }));
                },
                get() {
                    if (sql.includes('sqlite_master')) return oldIndex ? { sql: 'CREATE INDEX idx_sales_unique' } : undefined;
                    if (sql.includes('FROM cards_fts')) return hasFtsRows ? { present: 1 } : undefined;
                    if (sql.includes('FROM cards')) return hasCards ? { present: 1 } : undefined;
                    return undefined;
                },
            };
        },
        exec(sql) {
            executions.push(sql);
            if (failAlter && sql.includes(`ADD COLUMN ${failAlter} `)) throw new Error('alter failed');
        },
    };
}

function createMigrations(db, { migrationColumns } = {}) {
    const logs = [];
    const audits = [];
    return {
        logs,
        audits,
        migrations: createDatabaseMigrations({
            getDb: () => db,
            log: (...args) => logs.push(args),
            auditLog: (...args) => audits.push(args),
            migrationColumns,
        }),
    };
}

test('column migration skips existing fields, strips primary keys, and continues after one failure', () => {
    const db = fakeDatabase({ columns: { cards: ['id'] }, failAlter: 'bad_column' });
    const { migrations, logs } = createMigrations(db);

    const added = migrations.ensureColumns('cards', {
        id: 'TEXT PRIMARY KEY',
        name: 'TEXT',
        bad_column: 'TEXT',
        second_column: 'INTEGER PRIMARY KEY',
    });

    assert.equal(added, 2);
    assert.ok(db.executions.some((sql) => sql.includes('ADD COLUMN name TEXT')));
    assert.ok(db.executions.some((sql) => sql.includes('ADD COLUMN second_column INTEGER')));
    assert.ok(!db.executions.some((sql) => sql.includes('ADD COLUMN second_column INTEGER PRIMARY KEY')));
    assert.ok(logs.some(([tag]) => tag === 'DB_MIGRATE_ERR'));
});

test('table migration totals added columns and records one audit entry', () => {
    const db = fakeDatabase({ columns: { cards: ['id'] } });
    const { migrations, audits } = createMigrations(db, {
        migrationColumns: { cards: { id: 'TEXT', name: 'TEXT', updated_at: 'INTEGER' }, missing: { id: 'TEXT' } },
    });

    assert.equal(migrations.migrateAllTables(), 2);
    assert.equal(audits.length, 1);
    assert.match(audits[0][2], /added 2 missing column/);
});

test('structural migration drops obsolete sales index, rebuilds old image cache, and adds hit index', () => {
    const db = fakeDatabase({
        oldIndex: true,
        columns: { image_cache: ['scryfall_id', 'type', 'rel_path', 'bytes', 'sha256', 'cached_at'] },
    });
    const { migrations, logs } = createMigrations(db);

    migrations.runStructuralMigrations();

    assert.ok(db.executions.includes('DROP INDEX idx_sales_unique'));
    assert.ok(db.executions.some((sql) => sql.includes('ALTER TABLE image_cache RENAME TO image_cache_old_migrating')));
    assert.ok(db.executions.some((sql) => sql.includes('PRIMARY KEY (scryfall_id, type, face)')));
    assert.ok(db.executions.includes('CREATE INDEX IF NOT EXISTS idx_image_cache_hits ON image_cache(hit_count, last_hit_at)'));
    assert.ok(logs.some(([tag]) => tag === 'DB_MIGRATE'));
});

test('FTS migration creates the external index, backfills populated cards, and installs triggers', () => {
    const db = fakeDatabase({ hasCards: true });
    const { migrations } = createMigrations(db);

    migrations.ensureFtsIndex();

    assert.ok(db.executions.some((sql) => sql.includes('CREATE VIRTUAL TABLE IF NOT EXISTS cards_fts')));
    assert.ok(db.executions.some((sql) => sql.includes('INSERT INTO cards_fts(rowid')));
    assert.ok(db.executions.some((sql) => sql.includes('CREATE TRIGGER IF NOT EXISTS cards_fts_ai')));
});
