'use strict';

const { UNIQUE_CARD_INDEX_SQL } = require('./schema');
const names = UNIQUE_CARD_INDEX_SQL.map(sql => /IF NOT EXISTS (\w+)/.exec(sql)[1]);

function cardIndexesNeedMaintenance(db) {
    const find = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?");
    return !!find.get('idx_cards_uuid') || names.some(name => !find.get(name));
}

function maintainCardIndexes(db) {
    return db.transaction(() => {
        for (const sql of UNIQUE_CARD_INDEX_SQL) db.exec(sql);
        // UUIDs are returned in card details but no API query filters by them.
        db.exec('DROP INDEX IF EXISTS idx_cards_uuid');
    }).immediate();
}

module.exports = { cardIndexesNeedMaintenance, maintainCardIndexes };
