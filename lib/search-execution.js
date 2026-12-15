'use strict';

const { createStatementCache } = require('./statement-cache');

/**
 * Count and fetch a page from the same WAL snapshot. The search connection is
 * read-only. Search revisions ignore image and sales writes, with data_version
 * as a fallback for databases that have not yet been migrated.
 */
function createSearchExecutor(db, { maxCountEntries = 128 } = {}) {
    const statementFor = createStatementCache({ maxEntries: 128 });
    const capacity = Math.max(0, Math.trunc(maxCountEntries) || 0);
    const counts = new Map();
    const hasState = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_state'").get();
    const ftsState = hasState ? db.prepare("SELECT value FROM sync_state WHERE key = 'fts_rebuild_state'") : null;
    const hasRevision = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'search_revision'").get();
    const revision = hasRevision ? db.prepare('SELECT revision FROM search_revision WHERE id = 1') : null;
    const pinSnapshot = capacity ? db.prepare('SELECT 1 FROM cards LIMIT 1') : null;
    let version;
    const search = db.transaction(({ countSql, pageSql, countParams, pageParams }, cancelFlag) => {
        const cancelled = () => cancelFlag && Atomics.load(cancelFlag, 0) !== 0;
        if (cancelled()) return { cancelled: true };
        if (ftsState && countSql.includes('cards_fts') && ftsState.get()?.value === 'pending') return { indexing: true };
        let key;
        if (capacity) {
            // Pin the snapshot before checking data_version so a concurrent
            // commit cannot associate an old count with a new version.
            pinSnapshot.get();
            const currentVersion = revision ? revision.get().revision : db.pragma('data_version', { simple: true });
            if (version !== currentVersion) {
                counts.clear();
                version = currentVersion;
            }
            key = JSON.stringify([countSql, countParams]);
        }
        let totalCards = capacity ? counts.get(key) : undefined;
        if (totalCards === undefined) {
            totalCards = statementFor(db, countSql).get(...countParams).cnt;
            if (cancelled()) return { cancelled: true };
            if (capacity) {
                if (counts.size >= capacity) counts.delete(counts.keys().next().value);
                counts.set(key, totalCards);
            }
        }
        if (cancelled()) return { cancelled: true };
        const rows = statementFor(db, pageSql).all(...pageParams);
        return { result: { totalCards, rows } };
    });
    return (query, cancelBuffer) => search(query, cancelBuffer ? new Int32Array(cancelBuffer) : null);
}

module.exports = { createSearchExecutor };
