'use strict';

const TAG_INSERT_SQL = 'INSERT INTO card_tags (scryfall_id, tag, source) VALUES (?, ?, ?) ON CONFLICT(scryfall_id, tag) DO NOTHING';

function createCardTagUpserter({ getDb, log }) {
    const writers = new WeakMap();

    return function upsertCardTags(scryfallId, tags, source) {
        if (!tags || tags.length === 0) return;
        let inTransaction = false;
        try {
            const db = getDb();
            inTransaction = db.inTransaction === true;
            let writer = writers.get(db);
            if (!writer) {
                const statement = db.prepare(TAG_INSERT_SQL);
                writer = {
                    run(id, values, tagSource) {
                        for (const tag of values) statement.run(id, tag, tagSource);
                    },
                    transaction: null,
                };
                writers.set(db, writer);
            }
            if (inTransaction) {
                writer.run(scryfallId, tags, source);
            } else {
                if (!writer.transaction) writer.transaction = db.transaction(writer.run);
                writer.transaction(scryfallId, tags, source);
            }
        } catch (error) {
            log('TAGS_ERR', 'Failed to upsert tags for ' + scryfallId + ': ' + error.message);
            if (inTransaction) throw error;
        }
    };
}

module.exports = { createCardTagUpserter };
