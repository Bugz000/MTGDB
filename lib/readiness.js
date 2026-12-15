'use strict';

const SOURCE_KEYS = {
    mtgjson: ['mtgjson_sha256'],
    scryfall: ['scryfall_bulk_updated_at', 'scryfall_rulings_updated_at',
        'scryfall_oracle_tags_updated_at', 'scryfall_art_tags_updated_at'],
    manapool: ['manapool_last_date'],
};

/** Read a small, indexed snapshot of durable source readiness for health checks. */
function createReadinessReader({ getDb, isFtsReady, isLiveSearchAvailable, stats }) {
    const statements = new WeakMap();
    return function readiness() {
        let hasCards = false;
        let state = new Map();
        const db = getDb();
        if (db && stats.dbStatus === 'ONLINE (WAL)') {
            try {
                let queries = statements.get(db);
                if (!queries) {
                    const keys = Object.values(SOURCE_KEYS).flat();
                    queries = {
                        hasCards: db.prepare('SELECT 1 FROM cards LIMIT 1'),
                        states: db.prepare('SELECT key, value FROM sync_state WHERE key IN (' + keys.map(() => '?').join(',') + ')'),
                        keys,
                    };
                    queries.read = db.transaction(() => ({
                        hasCards: !!queries.hasCards.get(),
                        state: new Map(queries.states.all(...queries.keys).map((row) => [row.key, row.value])),
                    }));
                    statements.set(db, queries);
                }
                ({ hasCards, state } = queries.read());
            } catch { /* A closing or recovering database is not ready. */ }
        }
        const sourceStates = {
            mtgjson: stats.mtgjsonState,
            scryfall: stats.scryfallState,
            manapool: stats.manapoolState,
        };
        const sources = Object.fromEntries(Object.entries(SOURCE_KEYS).map(([name, keys]) => [
            name, { synced: keys.every((key) => !!state.get(key)), state: sourceStates[name] || 'Unknown' },
        ]));
        const localReady = hasCards && isFtsReady();
        const live = !!db && stats.dbStatus === 'ONLINE (WAL)' && !!isLiveSearchAvailable?.();
        return { searchReady: localReady || live, sources,
            ...(isLiveSearchAvailable ? { searchMode: live ? 'scryfall_live' : localReady ? 'local' : 'unavailable' } : {}) };
    };
}

module.exports = { createReadinessReader };
