'use strict';

const { createStatementCache } = require('../statement-cache');
const { readCardDump, CARD_JSON_COLUMNS } = require('../card-dump');
const statementFor = createStatementCache();

function registerCardRoutes(app, {
    getDb,
    route,
    readCardId,
    parseJsonColumns,
    jsonError,
    queueForEnrichmentIfMissing,
    withSalesIndexes = (_db, read) => read(),
    readDump,
    log,
}) {
    app.get('/api/cards/:scryfallId/dump', route((req, res) => {
        const id = readCardId(req, res, jsonError);
        if (!id) return;
        function respond(result) {
            if (result.status === 503) res.set('Retry-After', '5');
            if (result.status !== 200) return jsonError(res, result.status, result.error);
            if (result.bytes) {
                const bytes = Buffer.from(result.bytes.buffer, result.bytes.byteOffset, result.bytes.byteLength);
                return res.status(200).set('Content-Type', 'application/json; charset=utf-8')
                    .set('Content-Length', String(bytes.length)).end(bytes);
            }
            return res.json(result.body);
        }
        if (!readDump) return respond(readCardDump(getDb(), id, { parseColumns: parseJsonColumns, withSalesIndexes }));
        const controller = new AbortController();
        const onClose = () => { if (!res.writableEnded) controller.abort(); };
        res.once('close', onClose);
        return readDump(id, { signal: controller.signal }).then((result) => {
            if (!controller.signal.aborted) return respond(result);
        }).catch((error) => {
            if (controller.signal.aborted) return;
            if (error.code === 'SEARCH_BUSY') {
                res.set('Retry-After', '5');
                return jsonError(res, 503, 'Raw dump is busy. Please retry shortly.');
            }
            throw error;
        }).finally(() => res.off('close', onClose));
    }));

    app.get('/api/cards/:scryfallId', route((req, res) => {
        const id = readCardId(req, res, jsonError);
        if (!id) return;

        log('QUERY', `Fetching card details for ${id}`);
        const db = getDb();
        const card = statementFor(db, 'SELECT * FROM cards WHERE scryfall_id = ?').get(id);
        if (!card) return jsonError(res, 404, 'Card not found in database.');
        parseJsonColumns(card, CARD_JSON_COLUMNS);

        const sales = withSalesIndexes(db, () => statementFor(db, 'SELECT date, price, condition, foil, language, quantity, source_date FROM manapool_sales WHERE scryfall_id = ? ORDER BY date DESC LIMIT 500').all(id));
        const imageInfo = statementFor(db, 'SELECT type, face, cached_at FROM image_cache WHERE scryfall_id = ?').all(id);
        const metadataTags = statementFor(db, 'SELECT tag, source FROM card_tags WHERE scryfall_id = ?').all(id);
        const oracleTags = card.oracle_id
            ? statementFor(db, 'SELECT DISTINCT slug, label FROM oracle_tags WHERE oracle_id = ? ORDER BY slug').all(card.oracle_id)
            : [];
        const artTags = card.illustration_id
            ? statementFor(db, 'SELECT DISTINCT slug, label FROM illustration_tags WHERE illustration_id = ? ORDER BY slug').all(card.illustration_id)
            : [];
        const rulings = card.oracle_id
            ? statementFor(db, 'SELECT published_at, source, comment FROM rulings WHERE oracle_id = ? ORDER BY published_at ASC').all(card.oracle_id)
            : [];

        const tags = [
            ...metadataTags.map((tag) => ({ tag: tag.tag, label: tag.tag, source: tag.source || 'metadata' })),
            ...oracleTags.map((tag) => ({ tag: `otag:${tag.slug}`, label: tag.label, source: 'oracle_tag' })),
            ...artTags.map((tag) => ({ tag: `art:${tag.slug}`, label: tag.label, source: 'art_tag' })),
        ];

        if (card.scryfall_synced_at == null) queueForEnrichmentIfMissing(id);
        log('QUERY_SUCCESS', `Card record + ${(sales?.length || 0)} sales + ${tags.length} tags (${oracleTags.length} oracle, ${artTags.length} art) + ${rulings.length} rulings retrieved.`);
        return res.json({ success: true, data: { card, historical_sales: sales || [], ...(sales === null ? { sales_pending: true } : {}), cached_images: imageInfo, tags, rulings } });
    }));
}

module.exports = { registerCardRoutes };
