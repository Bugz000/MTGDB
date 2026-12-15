'use strict';

const { createStatementCache } = require('./statement-cache');

/**
 * Count and fetch a page from the same WAL snapshot. The search connection is
 * read-only: data_version changes when another connection commits.
 */
function createSearchExecutor(db, { maxCountEntries = 128 } = {}) {
    const statementFor = createStatementCache({ maxEntries: 128 });
    const capacity = Math.max(0, Math.trunc(maxCountEntries) || 0);
    const counts = new Map();
    const pinSnapshot = capacity ? db.prepare('SELECT 1 FROM cards LIMIT 1') : null;
    let version;
    const search = db.transaction(({ countSql, pageSql, countParams, pageParams }, cancelFlag) => {
        const cancelled = () => cancelFlag && Atomics.load(cancelFlag, 0) !== 0;
        if (cancelled()) return { cancelled: true };
        let key;
        if (capacity) {
            // Pin the snapshot before checking data_version so a concurrent
            // commit cannot associate an old count with a new version.
            pinSnapshot.get();
            const currentVersion = db.pragma('data_version', { simple: true });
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
