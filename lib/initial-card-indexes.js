'use strict';

const { CARD_INDEX_SQL, CARD_TAG_INDEX_SQL, FTS_TRIGGERS_SQL } = require('./schema');

const BUILD_KEY = 'initial_card_index_build';
const FTS_KEY = 'fts_rebuild_state';

function initialCardBuildPending(db) {
    return db.prepare('SELECT value FROM sync_state WHERE key = ?').get(BUILD_KEY)?.value === 'pending';
}

// Only an empty card table may omit indexes. The primary key stays in place.
function beginInitialCardBuild(db) {
    if (initialCardBuildPending(db)) finishInitialCardBuild(db);
    return db.transaction(() => {
        if (db.prepare('SELECT value FROM sync_state WHERE key = ?').get(FTS_KEY)?.value === 'pending' ||
            db.prepare('SELECT 1 FROM cards LIMIT 1').get()) return false;
        const mark = db.prepare('INSERT INTO sync_state (key, value, updated_at) VALUES (?, ?, ?) ' +
            'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at');
        mark.run(BUILD_KEY, 'pending', Date.now());
        mark.run(FTS_KEY, 'pending', Date.now());
        db.exec('DROP TRIGGER IF EXISTS cards_fts_ai; DROP TRIGGER IF EXISTS cards_fts_ad; DROP TRIGGER IF EXISTS cards_fts_au;');
        for (const sql of [...CARD_INDEX_SQL, CARD_TAG_INDEX_SQL]) db.exec('DROP INDEX IF EXISTS ' + sql.match(/EXISTS (\w+)/)[1]);
        return true;
    }).immediate();
}

// Publish indexes and clear both markers in one transaction. A failed build remains recoverable.
function finishInitialCardBuild(db) {
    return db.transaction(() => {
        if (!initialCardBuildPending(db)) return false;
        for (const sql of [...CARD_INDEX_SQL, CARD_TAG_INDEX_SQL]) db.exec(sql);
        db.exec("INSERT INTO cards_fts(cards_fts) VALUES ('rebuild')");
        db.exec(FTS_TRIGGERS_SQL);
        db.prepare('DELETE FROM sync_state WHERE key IN (?, ?)').run(BUILD_KEY, FTS_KEY);
        return true;
    }).immediate();
}

module.exports = { BUILD_KEY, initialCardBuildPending, beginInitialCardBuild, finishInitialCardBuild };
