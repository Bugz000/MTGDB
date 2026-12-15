'use strict';

const TAG_INSERT_SQL = 'INSERT INTO card_tags (scryfall_id, tag, source) VALUES (?, ?, ?) ON CONFLICT(scryfall_id, tag) DO NOTHING';

function createCardTagUpserter({ getDb, log }) {
    const transactions = new WeakMap();

    return function upsertCardTags(scryfallId, tags, source) {
        if (!tags || tags.length === 0) return;
        try {
            const db = getDb();
            let write = transactions.get(db);
            if (!write) {
                const statement = db.prepare(TAG_INSERT_SQL);
                write = db.transaction((id, values, tagSource) => {
                    for (const tag of values) statement.run(id, tag, tagSource);
                });
                transactions.set(db, write);
            }
            write(scryfallId, tags, source);
        } catch (error) {
            log('TAGS_ERR', 'Failed to upsert tags for ' + scryfallId + ': ' + error.message);
        }
    };
}

module.exports = { createCardTagUpserter };
