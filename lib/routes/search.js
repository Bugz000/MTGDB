'use strict';

const { createStatementCache } = require('../statement-cache');

const SEARCH_PAGE_SIZE = 175;
const MAX_QUERY_LENGTH = 4096;
const MAX_QUERY_TOKENS = 256;
const MAX_GROUP_DEPTH = 32;

function validateSearch(query, page, Query) {
    if (query.length > MAX_QUERY_LENGTH) return 'Search query is too long.';
    if (!Number.isSafeInteger(page) || !Number.isSafeInteger((page - 1) * SEARCH_PAGE_SIZE)) return 'Search page is out of range.';
    const tokens = Query.tokenize(query);
    if (tokens.length > MAX_QUERY_TOKENS) return 'Search query has too many terms.';
    let depth = 0;
    for (const token of tokens) {
        if (token.type === 'lparen' && ++depth > MAX_GROUP_DEPTH) return 'Search groups are nested too deeply.';
        if (token.type === 'rparen') depth = Math.max(0, depth - 1);
    }
    return null;
}
const SEARCH_RESULT_COLUMNS = `
    scryfall_id, oracle_id, illustration_id, name, set_code, set_name, collector_number, rarity, type_line,
    mana_cost, cmc, colors, color_identity, power, toughness, loyalty, oracle_text,
    price_usd, price_usd_foil, price_eur, released_at, artist, layout, keywords, foil
`;

// A single positive FTS predicate already has one row per matching card.
function buildSearchCountSql(compiled, where) {
    const singleFts = compiled.unique === 'prints' && where.params.length === 1 &&
        where.sql === '(cards.rowid IN (SELECT rowid FROM cards_fts WHERE cards_fts MATCH ?)) AND (1=1)';
    return singleFts ? 'SELECT COUNT(*) AS cnt FROM cards_fts WHERE cards_fts MATCH ?'
        : 'SELECT COUNT(*) AS cnt FROM cards WHERE ' + where.sql;
}

function buildSearchPageSql(compiled, where) {
    const stableFts = compiled.unique === 'prints' && compiled.orderSql === 'name COLLATE NOCASE ASC' &&
        where.sql.includes('cards_fts MATCH');
    const select = 'SELECT ' + SEARCH_RESULT_COLUMNS;
    const lateLoad = compiled.isRelevanceOrder && compiled.unique === 'prints';
    const order = compiled.orderSql + (stableFts || lateLoad ? ', cards.rowid ASC' : '');
    const tail = ' WHERE ' + where.sql + ' ORDER BY ' + order + ' LIMIT ? OFFSET ?';
    // Sort row IDs first for broad relevance searches, then load only the page's full rows.
    const latePageSql = lateLoad ? 'WITH selected AS MATERIALIZED (SELECT cards.rowid AS rid FROM cards' + tail +
        ') ' + select + ' FROM selected JOIN cards ON cards.rowid = selected.rid ORDER BY ' + order : null;
    return { pageSql: select + ' FROM cards' + tail, latePageSql,
        indexedPageSql: stableFts ? select + ' FROM cards INDEXED BY idx_cards_name' + tail : null,
        cachePage: !compiled.orderSql.includes('price_') && !where.sql.includes('price_') };
}

function registerSearchRoute(app, { getDb, ScryfallQuery, log, readSearch, coldSearch, isFtsSearchReady = () => true }) {
    const statementFor = createStatementCache({ maxEntries: 128 });
    app.get('/api/search', async (req, res) => {
        const queryText = String(req.query.q || req.query.query || '').trim();
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        if (!queryText) {
            return res.status(400).json({
                object: 'error',
                code: 'bad_request',
                details: 'Missing q (or query) parameter.',
            });
        }

        const invalid = validateSearch(queryText, page, ScryfallQuery);
        if (invalid) {
            return res.status(400).json({ object: 'error', code: 'bad_request', details: invalid });
        }

        const compiled = new ScryfallQuery(queryText, log);
        log('QUERY', `Search: q="${queryText}" page=${page}${compiled.ok ? '' : ' (partial parse)'}`);

        const controller = new AbortController();
        const onClose = () => { if (!res.writableEnded) controller.abort(); };
        res.once?.('close', onClose);
        try {
            if (coldSearch && compiled.ok) {
                const remote = await coldSearch(queryText, page);
                if (controller.signal.aborted) return;
                if (remote) {
                    const payload = { object: 'list', total_cards: remote.totalCards, has_more: remote.hasMore, data: remote.rows, source: 'scryfall_live' };
                    if (remote.hasMore) payload.next_page = './api/search?q=' + encodeURIComponent(queryText) + '&page=' + (page + 1);
                    return res.json(payload);
                }
            }
            if (!isFtsSearchReady() && compiled.whereSql.includes('cards_fts MATCH')) {
                return res.set('Retry-After', '5').status(503).json({
                    object: 'error',
                    code: 'search_indexing',
                    details: 'Full-text search is being prepared. Please retry shortly.',
                });
            }
            const offset = (page - 1) * SEARCH_PAGE_SIZE;
            const where = compiled.where();
            const countSql = buildSearchCountSql(compiled, where);
            const { pageSql, indexedPageSql, latePageSql, cachePage } = buildSearchPageSql(compiled, where);
            const pageParams = [...where.params, ...compiled.orderParams, SEARCH_PAGE_SIZE, offset];
            const result = readSearch
                ? await readSearch({ countSql, pageSql, indexedPageSql, latePageSql, cachePage, countParams: where.params, pageParams,
                    latePageParams: latePageSql ? [...pageParams, ...compiled.orderParams] : null }, { signal: controller.signal })
                : (() => {
                    const db = getDb();
                    return {
                        totalCards: statementFor(db, countSql).get(...where.params).cnt,
                        rows: statementFor(db, pageSql).all(...pageParams),
                    };
                })();
            if (controller.signal.aborted) return;
            const { totalCards, rows } = result;
            const hasMore = offset + rows.length < totalCards;
            log('QUERY_SUCCESS', `Search returned ${rows.length} of ${totalCards} total (page ${page}, unique:${compiled.unique}).`);
            const payload = { object: 'list', total_cards: totalCards, has_more: hasMore, data: rows };
            if (hasMore) payload.next_page = `./api/search?q=${encodeURIComponent(queryText)}&page=${page + 1}`;
            if (!compiled.ok) payload.warnings = [`Query could not be fully parsed: ${compiled.error}`];
            return res.json(payload);
        } catch (error) {
            if (controller.signal.aborted) return;
            log('QUERY_ERR', `Search query failed: ${error.message}`);
            const indexing = error.code === 'SEARCH_INDEXING';
            const busy = error.code === 'SEARCH_BUSY' || indexing;
            if (busy) res.set('Retry-After', indexing ? '5' : '1');
            return res.status(busy ? 503 : 500).json({ object: 'error', code: indexing ? 'search_indexing' : busy ? 'search_busy' : 'search_failed', details: error.message });
        } finally {
            res.off?.('close', onClose);
        }
    });
}

module.exports = { registerSearchRoute, buildSearchCountSql, buildSearchPageSql, SEARCH_RESULT_COLUMNS };
