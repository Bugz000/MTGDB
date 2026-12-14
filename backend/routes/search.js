'use strict';

const { createStatementCache } = require('../statement-cache');

const SEARCH_PAGE_SIZE = 175;
const SEARCH_RESULT_COLUMNS = `
    scryfall_id, oracle_id, illustration_id, name, set_code, set_name, collector_number, rarity, type_line,
    mana_cost, cmc, colors, color_identity, power, toughness, loyalty, oracle_text,
    price_usd, price_usd_foil, price_eur, released_at, artist, layout, keywords, foil
`;

function registerSearchRoute(app, { getDb, ScryfallQuery, log }) {
    const statementFor = createStatementCache({ maxEntries: 128 });
    app.get('/api/search', (req, res) => {
        const queryText = String(req.query.q || req.query.query || '').trim();
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        if (!queryText) {
            return res.status(400).json({
                object: 'error',
                code: 'bad_request',
                details: 'Missing q (or query) parameter.',
            });
        }

        const compiled = new ScryfallQuery(queryText, log);
        log('QUERY', `Search: q="${queryText}" page=${page}${compiled.ok ? '' : ' (partial parse)'}`);

        try {
            const db = getDb();
            const offset = (page - 1) * SEARCH_PAGE_SIZE;
            const where = compiled.where();
            const countSql = 'SELECT COUNT(*) AS cnt FROM cards WHERE ' + where.sql;
            const pageSql = 'SELECT ' + SEARCH_RESULT_COLUMNS +
                ' FROM cards WHERE ' + where.sql + ' ORDER BY ' + compiled.orderSql + ' LIMIT ? OFFSET ?';
            const totalCards = statementFor(db, countSql).get(...where.params).cnt;
            const rows = statementFor(db, pageSql).all(...where.params, ...compiled.orderParams, SEARCH_PAGE_SIZE, offset);
            const hasMore = offset + rows.length < totalCards;
            log('QUERY_SUCCESS', `Search returned ${rows.length} of ${totalCards} total (page ${page}, unique:${compiled.unique}).`);
            const payload = { object: 'list', total_cards: totalCards, has_more: hasMore, data: rows };
            if (hasMore) payload.next_page = `/api/search?q=${encodeURIComponent(queryText)}&page=${page + 1}`;
            if (!compiled.ok) payload.warnings = [`Query could not be fully parsed: ${compiled.error}`];
            return res.json(payload);
        } catch (error) {
            log('QUERY_ERR', `Search query failed: ${error.message}`);
            return res.status(500).json({ object: 'error', code: 'search_failed', details: error.message });
        }
    });
}

module.exports = { registerSearchRoute };
