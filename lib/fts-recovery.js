'use strict';

const { initialCardBuildPending, finishInitialCardBuild } = require('./initial-card-indexes');
const FTS_REBUILD_KEY = 'fts_rebuild_state';
const MARK_PENDING_SQL = "INSERT INTO sync_state (key, value, updated_at) VALUES ('fts_rebuild_state', 'pending', unixepoch() * 1000) " +
    "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at";

/** Rebuild and clear the durable marker in one transaction. */
function rebuildFtsIndex(db) {
    if (initialCardBuildPending(db)) return finishInitialCardBuild(db);
    db.transaction(() => {
        db.exec("INSERT INTO cards_fts(cards_fts) VALUES ('rebuild')");
        db.exec("DELETE FROM sync_state WHERE key = 'fts_rebuild_state'");
    }).immediate();
}

module.exports = { FTS_REBUILD_KEY, MARK_PENDING_SQL, rebuildFtsIndex };
