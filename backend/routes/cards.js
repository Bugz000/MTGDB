'use strict';

const CARD_JSON_COLUMNS = ['mtgjson_data', 'scryfall_data', 'legalities'];

function registerCardRoutes(app, {
    getDb,
    route,
    readCardId,
    parseJsonColumns,
    jsonError,
    queueForEnrichmentIfMissing,
    log,
}) {
    app.get('/api/cards/:scryfallId/dump', route((req, res) => {
        const id = readCardId(req, res, jsonError);
        if (!id) return;
        const db = getDb();
        const card = db.prepare('SELECT * FROM cards WHERE scryfall_id = ?').get(id);
        if (!card) return jsonError(res, 404, 'Card not found in database.');
        parseJsonColumns(card, CARD_JSON_COLUMNS);

        return res.json({
            success: true,
            data: {
                card,
                sales: db.prepare('SELECT * FROM manapool_sales WHERE scryfall_id = ? ORDER BY date DESC').all(id),
                images: db.prepare('SELECT * FROM image_cache WHERE scryfall_id = ?').all(id),
                metadata_tags: db.prepare('SELECT * FROM card_tags WHERE scryfall_id = ?').all(id),
                oracle_tags: card.oracle_id ? db.prepare('SELECT * FROM oracle_tags WHERE oracle_id = ?').all(card.oracle_id) : [],
                art_tags: card.illustration_id ? db.prepare('SELECT * FROM illustration_tags WHERE illustration_id = ?').all(card.illustration_id) : [],
                rulings: card.oracle_id ? db.prepare('SELECT * FROM rulings WHERE oracle_id = ? ORDER BY published_at ASC').all(card.oracle_id) : [],
            },
        });
    }));

    app.get('/api/cards/:scryfallId', route((req, res) => {
        const id = readCardId(req, res, jsonError);
        if (!id) return;

        log('QUERY', `Fetching card details for ${id}`);
        const db = getDb();
        const card = db.prepare('SELECT * FROM cards WHERE scryfall_id = ?').get(id);
        if (!card) return jsonError(res, 404, 'Card not found in database.');
        parseJsonColumns(card, CARD_JSON_COLUMNS);

        const sales = db.prepare('SELECT date, price, condition, foil, language, quantity, source_date FROM manapool_sales WHERE scryfall_id = ? ORDER BY date DESC LIMIT 500').all(id);
        const imageInfo = db.prepare('SELECT type, face, cached_at FROM image_cache WHERE scryfall_id = ?').all(id);
        const metadataTags = db.prepare('SELECT tag, source FROM card_tags WHERE scryfall_id = ?').all(id);
        const oracleTags = card.oracle_id
            ? db.prepare('SELECT DISTINCT slug, label FROM oracle_tags WHERE oracle_id = ? ORDER BY slug').all(card.oracle_id)
            : [];
        const artTags = card.illustration_id
            ? db.prepare('SELECT DISTINCT slug, label FROM illustration_tags WHERE illustration_id = ? ORDER BY slug').all(card.illustration_id)
            : [];
        const rulings = card.oracle_id
            ? db.prepare('SELECT published_at, source, comment FROM rulings WHERE oracle_id = ? ORDER BY published_at ASC').all(card.oracle_id)
            : [];

        const tags = [
            ...metadataTags.map((tag) => ({ tag: tag.tag, label: tag.tag, source: tag.source || 'metadata' })),
            ...oracleTags.map((tag) => ({ tag: `otag:${tag.slug}`, label: tag.label, source: 'oracle_tag' })),
            ...artTags.map((tag) => ({ tag: `art:${tag.slug}`, label: tag.label, source: 'art_tag' })),
        ];

        if (card.scryfall_synced_at == null) queueForEnrichmentIfMissing(id);
        log('QUERY_SUCCESS', `Card record + ${sales.length} sales + ${tags.length} tags (${oracleTags.length} oracle, ${artTags.length} art) + ${rulings.length} rulings retrieved.`);
        return res.json({ success: true, data: { card, historical_sales: sales, cached_images: imageInfo, tags, rulings } });
    }));
}

module.exports = { registerCardRoutes };
