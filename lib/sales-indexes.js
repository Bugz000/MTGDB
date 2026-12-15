'use strict';

const { SCHEMA_SQL, CARD_INDEX_SQL, UNIQUE_CARD_INDEX_SQL, SALES_LOOKUP_INDEX_SQL, SALES_SCRYFALL_INDEX_SQL } = require('./schema');
const { initialCardBuildPending } = require('./initial-card-indexes');

const STATE_KEY = 'manapool_sales_index_state';
const READ_STATE_SQL = 'SELECT value FROM sync_state WHERE key = ?';
const DROP_INDEXES_SQL = 'DROP INDEX IF EXISTS idx_sales_lookup; DROP INDEX IF EXISTS idx_sales_scryfall;';

function indexesPending(db) {
    return db.prepare(READ_STATE_SQL).get(STATE_KEY)?.value === 'pending';
}

/** Keep startup fast if an interrupted bulk import left index creation unfinished. */
function schemaForStartup(db) {
    const hasState = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_state'").get();
    if (!hasState) return SCHEMA_SQL;
    let sql = SCHEMA_SQL;
    // Existing catalogs build these optional search indexes after HTTP startup.
    for (const index of UNIQUE_CARD_INDEX_SQL) sql = sql.replace(index + ';', '');
    if (indexesPending(db)) sql = sql.replace(SALES_LOOKUP_INDEX_SQL + ';', '').replace(SALES_SCRYFALL_INDEX_SQL + ';', '');
    if (initialCardBuildPending(db)) for (const index of CARD_INDEX_SQL) sql = sql.replace(index + ';', '');
    return sql;
}

function createSalesIndexManager(db) {
    const state = db.prepare(READ_STATE_SQL);
    const hasSales = db.prepare('SELECT 1 FROM manapool_sales LIMIT 1');
    const setPending = db.prepare(
        'INSERT INTO sync_state (key, value, updated_at) VALUES (?, ?, ?) ' +
        'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
    );
    const clear = db.prepare('DELETE FROM sync_state WHERE key = ?');
    const pending = () => state.get(STATE_KEY)?.value === 'pending';

    const begin = db.transaction(() => {
        if (pending() || hasSales.get()) return false;
        setPending.run(STATE_KEY, 'pending', Date.now());
        db.exec(DROP_INDEXES_SQL);
        return true;
    });
    const beginRestore = db.transaction((markRestorePending) => {
        setPending.run(STATE_KEY, 'pending', Date.now());
        markRestorePending();
        db.exec(DROP_INDEXES_SQL);
    });
    const finish = db.transaction((markReady) => {
        if (!pending()) return false;
        db.exec(SALES_LOOKUP_INDEX_SQL + ';' + SALES_SCRYFALL_INDEX_SQL + ';');
        markReady?.();
        clear.run(STATE_KEY);
        return true;
    });
    return {
        beginIfEmpty: () => begin.immediate(),
        beginRestore: (markPending) => beginRestore.immediate(markPending),
        finish: (markReady) => finish.immediate(markReady),
        pending,
        restorePending: () => state.get('manapool_ledger_restore_state')?.value === 'pending',
    };
}

/** Read the state and sales in one snapshot so an index drop cannot race the read. */
function createSalesIndexReadGuard() {
    const guards = new WeakMap();
    return function withSalesIndexes(db, read) {
        let guard = guards.get(db);
        if (!guard) {
            const state = db.prepare(READ_STATE_SQL);
            guard = db.transaction((readSales) =>
                state.get(STATE_KEY)?.value === 'pending' ? null : readSales());
            guards.set(db, guard);
        }
        return guard(read);
    };
}

module.exports = { schemaForStartup, createSalesIndexManager, createSalesIndexReadGuard };
