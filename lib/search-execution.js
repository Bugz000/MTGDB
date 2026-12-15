'use strict';

const { createStatementCache } = require('./statement-cache');

/**
 * Count and fetch a page from the same WAL snapshot. The search connection is
 * read-only. Search revisions ignore image and sales writes, with data_version
 * as a fallback for databases that have not yet been migrated.
 */
function createSearchExecutor(db, { maxCountEntries = 128, maxPageEntries = 32, maxPageBytes = 8 * 1024 * 1024, minPageMs = 5 } = {}) {
    const statementFor = createStatementCache({ maxEntries: 128 });
    const capacity = Math.max(0, Math.trunc(maxCountEntries) || 0);
    const counts = new Map();
    const pages = new Map();
    let pageBytes = 0;
    const pageLimit = Math.max(0, Math.trunc(maxPageEntries) || 0);
    const byteLimit = Math.max(0, Math.trunc(maxPageBytes) || 0);

    function removePage(key) {
        const entry = pages.get(key);
        if (entry) { pageBytes -= entry.bytes; pages.delete(key); }
    }
    function rememberPage(key, rows) {
        if (!pageLimit || !byteLimit || !rows.every(row => typeof row.scryfall_id === 'string')) return;
        const bytes = Buffer.byteLength(JSON.stringify(rows));
        if (bytes > byteLimit) return;
        removePage(key);
        while (pages.size >= pageLimit || pageBytes + bytes > byteLimit) removePage(pages.keys().next().value);
        pages.set(key, { rows: rows.map(row => ({ ...row })), bytes });
        pageBytes += bytes;
    }
    function cachedPage(key) {
        const entry = pages.get(key);
        if (!entry) return undefined;
        pages.delete(key);
        pages.set(key, entry);
        if (!entry.rows.length) return [];
        // Price changes do not advance the search revision. Read them in the
        // current snapshot, and avoid caching queries ordered by price.
        const prices = statementFor(db, 'SELECT scryfall_id, price_usd, price_usd_foil, price_eur FROM cards WHERE scryfall_id IN (SELECT value FROM json_each(?))')
            .all(JSON.stringify(entry.rows.map(row => row.scryfall_id)));
        const byId = new Map(prices.map(row => [row.scryfall_id, row]));
        if (byId.size !== entry.rows.length) { removePage(key); return undefined; }
        return entry.rows.map(row => ({ ...row, ...byId.get(row.scryfall_id) }));
    }
    const hasState = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_state'").get();
    const ftsState = hasState ? db.prepare("SELECT value FROM sync_state WHERE key = 'fts_rebuild_state'") : null;
    const hasRevision = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'search_revision'").get();
    const revision = hasRevision ? db.prepare('SELECT revision, card_count FROM search_revision WHERE id = 1') : null;
    const nameIndex = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_cards_name'");
    const pinSnapshot = capacity ? db.prepare('SELECT 1 FROM cards LIMIT 1') : null;
    let version;
    const search = db.transaction(({ countSql, pageSql, indexedPageSql, latePageSql: queryLatePage, latePageParams, countParams, pageParams, cachePage }, cancelFlag) => {
        const cancelled = () => cancelFlag && Atomics.load(cancelFlag, 0) !== 0;
        if (cancelled()) return { cancelled: true };
        if (ftsState && countSql.includes('cards_fts') && ftsState.get()?.value === 'pending') return { indexing: true };
        let key, cardCount = 0;
        if (capacity) {
            // Pin the snapshot before checking data_version so a concurrent
            // commit cannot associate an old count with a new version.
            pinSnapshot.get();
            const state = revision?.get();
            const currentVersion = state ? state.revision : db.pragma('data_version', { simple: true });
            cardCount = state?.card_count || 0;
            if (version !== currentVersion) {
                counts.clear();
                pages.clear();
                pageBytes = 0;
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
        // Broad FTS matches are faster in name-index order. Rare matches
        // benefit from the normal FTS rowid lookup and sort.
        const useNameIndex = indexedPageSql && totalCards >= Math.max(1000, cardCount * 0.05) && nameIndex.get();
        const useLatePage = queryLatePage && totalCards >= 1000;
        const sql = useNameIndex ? indexedPageSql : useLatePage ? queryLatePage : pageSql;
        const params = useLatePage && !useNameIndex ? latePageParams : pageParams;
        const pageKey = capacity && cachePage && pageLimit && byteLimit ? JSON.stringify([sql, params]) : null;
        let rows = pageKey ? cachedPage(pageKey) : undefined;
        if (rows === undefined) {
            const start = pageKey ? performance.now() : 0;
            rows = statementFor(db, sql).all(...params);
            if (cancelled()) return { cancelled: true };
            if (pageKey && performance.now() - start >= minPageMs) rememberPage(pageKey, rows);
        }
        if (cancelled()) return { cancelled: true };
        return { result: { totalCards, rows } };
    });
    return (query, cancelBuffer) => search(query, cancelBuffer ? new Int32Array(cancelBuffer) : null);
}

module.exports = { createSearchExecutor };
