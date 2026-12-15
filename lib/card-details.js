'use strict';

const { createStatementCache } = require('./statement-cache');
const { parseJsonColumns } = require('./card-utils');
const { CARD_JSON_COLUMNS } = require('./card-dump');
const statementFor = createStatementCache();

/** Read the detail response. Use a read transaction for a consistent snapshot. */
function readCardDetails(db, id, { readCard = (db, id) => statementFor(db, 'SELECT * FROM cards WHERE scryfall_id = ?').get(id), parseColumns = parseJsonColumns, withSalesIndexes = (_db, read) => read() } = {}) {
    const card = readCard(db, id);
    if (!card) return { status: 404, error: 'Card not found in database.' };
    parseColumns(card, CARD_JSON_COLUMNS);

    const sales = withSalesIndexes(db, () => statementFor(db, 'SELECT date, price, condition, foil, language, quantity, source_date FROM manapool_sales WHERE scryfall_id = ? ORDER BY date DESC LIMIT 500').all(id));
    const images = statementFor(db, 'SELECT type, face, cached_at FROM image_cache WHERE scryfall_id = ?').all(id);
    const metadata = statementFor(db, 'SELECT tag, source FROM card_tags WHERE scryfall_id = ?').all(id);
    const oracle = card.oracle_id
        ? statementFor(db, 'SELECT DISTINCT slug, label FROM oracle_tags WHERE oracle_id = ? ORDER BY slug').all(card.oracle_id) : [];
    const art = card.illustration_id
        ? statementFor(db, 'SELECT DISTINCT slug, label FROM illustration_tags WHERE illustration_id = ? ORDER BY slug').all(card.illustration_id) : [];
    const rulings = card.oracle_id
        ? statementFor(db, 'SELECT published_at, source, comment FROM rulings WHERE oracle_id = ? ORDER BY published_at ASC').all(card.oracle_id) : [];
    const tags = [
        ...metadata.map((tag) => ({ tag: tag.tag, label: tag.tag, source: tag.source || 'metadata' })),
        ...oracle.map((tag) => ({ tag: 'otag:' + tag.slug, label: tag.label, source: 'oracle_tag' })),
        ...art.map((tag) => ({ tag: 'art:' + tag.slug, label: tag.label, source: 'art_tag' })),
    ];
    return {
        status: 200,
        needsEnrichment: card.scryfall_synced_at == null,
        summary: { sales: sales?.length || 0, tags: tags.length, oracle: oracle.length, art: art.length, rulings: rulings.length },
        body: { success: true, data: { card, historical_sales: sales || [], ...(sales === null ? { sales_pending: true } : {}), cached_images: images, tags, rulings } },
    };
}

module.exports = { readCardDetails };
