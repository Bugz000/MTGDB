'use strict';

const { createStatementCache } = require('./statement-cache');
const { parseJsonColumns } = require('./card-utils');
const statementFor = createStatementCache();
const CARD_JSON_COLUMNS = ['mtgjson_data', 'scryfall_data', 'legalities'];

// A cancelled client must not occupy the single dump worker until every sale is materialized.
function readDumpSales(statement, id, isCancelled) {
    if (!isCancelled) return statement.all(id);
    const rows = [];
    for (const row of statement.iterate(id)) {
        if ((rows.length & 255) === 0 && isCancelled()) return null;
        rows.push(row);
    }
    return isCancelled() ? null : rows;
}

/** Read the complete dump. Call inside a read transaction when using SQLite. */
function readCardDump(db, id, { readCard = (db, id) => statementFor(db, 'SELECT * FROM cards WHERE scryfall_id = ?').get(id), parseColumns = parseJsonColumns, withSalesIndexes = (_db, read) => read(), isCancelled } = {}) {
    const card = readCard(db, id);
    if (!card) return { status: 404, error: 'Card not found in database.' };
    parseColumns(card, CARD_JSON_COLUMNS);
    const sales = withSalesIndexes(db, () => readDumpSales(
        statementFor(db, 'SELECT * FROM manapool_sales WHERE scryfall_id = ? ORDER BY date DESC'), id, isCancelled
    ));
    if (sales === null) return { status: 503, error: 'Sales history is being prepared. Please retry shortly.' };
    return {
        status: 200,
        body: {
            success: true,
            data: {
                card, sales,
                images: statementFor(db, 'SELECT * FROM image_cache WHERE scryfall_id = ?').all(id),
                metadata_tags: statementFor(db, 'SELECT * FROM card_tags WHERE scryfall_id = ?').all(id),
                oracle_tags: card.oracle_id ? statementFor(db, 'SELECT * FROM oracle_tags WHERE oracle_id = ?').all(card.oracle_id) : [],
                art_tags: card.illustration_id ? statementFor(db, 'SELECT * FROM illustration_tags WHERE illustration_id = ?').all(card.illustration_id) : [],
                rulings: card.oracle_id ? statementFor(db, 'SELECT * FROM rulings WHERE oracle_id = ? ORDER BY published_at ASC').all(card.oracle_id) : [],
            },
        },
    };
}

module.exports = { readCardDump, readDumpSales, CARD_JSON_COLUMNS };
