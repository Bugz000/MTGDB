'use strict';

const TAG_INSERT_SQL = 'INSERT INTO card_tags (scryfall_id, tag, source) VALUES (?, ?, ?) ON CONFLICT(scryfall_id, tag) DO NOTHING';

const MAX_TAG_ROWS_PER_STATEMENT = Math.floor(999 / 3);
function createCardTagUpserter({ getDb, log, statementBatchSize = 256 }) {
    if (!Number.isSafeInteger(statementBatchSize) || statementBatchSize < 1 || statementBatchSize > MAX_TAG_ROWS_PER_STATEMENT) {
        throw new RangeError('Invalid card tag statement batch size');
    }
    const writers = new WeakMap();
    const batchStatements = new WeakMap();

    function upsertCardTags(scryfallId, tags, source) {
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
    }

    // Batch import tags in the parent card transaction. Keep each statement
    // below SQLite's conservative 999-variable limit.
    upsertCardTags.batch = function batch(entries, source) {
        const db = getDb();
        let statements = batchStatements.get(db);
        if (!statements) { statements = new Map(); batchStatements.set(db, statements); }
        const write = () => {
            let values = [];
            const flush = () => {
                const size = values.length / 3;
                if (!size) return;
                let statement = statements.get(size);
                if (!statement) {
                    statement = db.prepare('INSERT INTO card_tags (scryfall_id, tag, source) VALUES ' +
                        Array(size).fill('(?,?,?)').join(',') + ' ON CONFLICT(scryfall_id, tag) DO NOTHING');
                    statements.set(size, statement);
                }
                statement.run(values);
                values = [];
            };
            for (const item of entries) {
                for (const tag of item.tags || []) {
                    values.push(item.row.scryfall_id, tag, source);
                    if (values.length === statementBatchSize * 3) flush();
                }
            }
            flush();
        };
        return db.inTransaction ? write() : db.transaction(write)();
    };
    return upsertCardTags;
}

module.exports = { createCardTagUpserter };
