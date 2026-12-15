'use strict';

const { UNIQUE_CARD_INDEX_SQL } = require('./schema');
const names = UNIQUE_CARD_INDEX_SQL.map(sql => /IF NOT EXISTS (\w+)/.exec(sql)[1]);

function uniqueIndexesMissing(db) {
    const find = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?");
    return names.some(name => !find.get(name));
}

function buildUniqueCardIndexes(db) {
    return db.transaction(() => {
        for (const sql of UNIQUE_CARD_INDEX_SQL) db.exec(sql);
    }).immediate();
}

module.exports = { uniqueIndexesMissing, buildUniqueCardIndexes };
