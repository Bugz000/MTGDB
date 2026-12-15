'use strict';

const { mapScryfallCardToRow, deriveMetadataTags } = require('./card-mapping');
const { parseJsonColumns } = require('./card-utils');
const { CARD_JSON_COLUMNS } = require('./card-dump');
const { SCRYFALL_USER_AGENT } = require('./scryfall-card-client');

const SEARCH_FIELDS = ('scryfall_id oracle_id illustration_id name set_code set_name collector_number rarity type_line ' +
    'mana_cost cmc colors color_identity power toughness loyalty oracle_text price_usd price_usd_foil price_eur ' +
    'released_at artist layout keywords foil').split(' ');
const ORDERS = new Set(['name', 'set', 'released', 'rarity', 'color', 'usd', 'eur', 'cmc', 'power', 'toughness', 'edhrec', 'artist']);

function searchRow(card) {
    const mapped = mapScryfallCardToRow(card, 'live');
    return Object.fromEntries(SEARCH_FIELDS.map((field) => [field, mapped[field]]));
}

function liveDetail(card) {
    const row = parseJsonColumns(mapScryfallCardToRow(card, 'live'), CARD_JSON_COLUMNS);
    const tags = deriveMetadataTags(card).map((tag) => ({ tag, label: tag, source: 'metadata' }));
    return { status: 200, needsEnrichment: false,
        summary: { sales: 0, tags: tags.length, oracle: 0, art: 0, rulings: 0 },
        body: { success: true, data: { card: row, historical_sales: [], cached_images: [], tags, rulings: [] }, source: 'scryfall_live' } };
}

// Only used until the first complete Scryfall card import. Bound network work
// and share identical requests so typing cannot create an unbounded queue.
function createColdScryfallService({ isReady, limiter, fetchCard, cacheCard = () => {},
    fetchImpl = fetch, enabled = true, now = Date.now, timeoutMs = 5000, onError = () => {} }) {
    const pending = new Map();
    const cache = new Map();
    const cardResults = new Map();
    const available = () => enabled && !isReady();

    function shared(key, task) {
        if (pending.has(key)) return pending.get(key);
        if (pending.size >= 12) return Promise.resolve(null);
        const promise = Promise.resolve().then(task).catch((error) => { onError(error); return null; })
            .finally(() => pending.delete(key));
        pending.set(key, promise);
        return promise;
    }

    function search(modifiers, page) {
        if (!available() || !modifiers.cleanedQuery) return Promise.resolve(null);
        const url = new URL('https://api.scryfall.com/cards/search');
        url.searchParams.set('q', modifiers.cleanedQuery);
        url.searchParams.set('unique', ['cards', 'art', 'prints'].includes(modifiers.unique) ? modifiers.unique : 'prints');
        url.searchParams.set('page', String(page));
        if (ORDERS.has(modifiers.order)) url.searchParams.set('order', modifiers.order);
        if (['asc', 'desc'].includes(modifiers.direction)) url.searchParams.set('dir', modifiers.direction);
        const key = url.toString();
        const hit = cache.get(key);
        if (hit && now() - hit.at < 15000) return Promise.resolve(hit.value);
        return shared(key, async () => {
            const release = await limiter.acquire();
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);
            try {
                const response = await fetchImpl(url, { signal: controller.signal,
                    headers: { 'User-Agent': SCRYFALL_USER_AGENT, Accept: 'application/json' } });
                if (response.status === 404) {
                    await response.body?.cancel().catch(() => {});
                    return { totalCards: 0, rows: [], hasMore: false };
                }
                if (!response.ok) {
                    await response.body?.cancel().catch(() => {});
                    throw new Error('Scryfall search HTTP ' + response.status);
                }
                const json = await response.json();
                if (!Array.isArray(json.data) || !Number.isFinite(json.total_cards)) throw new Error('Invalid Scryfall search response');
                const value = { totalCards: json.total_cards, rows: json.data.map(searchRow), hasMore: !!json.has_more };
                if (cache.size >= 32) cache.delete(cache.keys().next().value);
                cache.set(key, { at: now(), value });
                return value;
            } finally { clearTimeout(timer); release(); }
        });
    }

    function detail(id) {
        if (!available()) return Promise.resolve(null);
        const hit = cardResults.get(id);
        if (hit && now() - hit.at < 30000) return Promise.resolve(hit.value);
        return shared('card:' + id, async () => {
            const card = await fetchCard(id);
            if (!card || card.id !== id) return null;
            cacheCard(card);
            const value = liveDetail(card);
            if (cardResults.size >= 128) cardResults.delete(cardResults.keys().next().value);
            cardResults.set(id, { at: now(), value });
            return value;
        });
    }

    async function dump(id) {
        const result = await detail(id);
        if (!result) return null;
        const { card, tags } = result.body.data;
        return { status: 200, body: { success: true, source: 'scryfall_live', partial: true, data: {
            card, sales: [], images: [], metadata_tags: tags.map(({ tag, source }) => ({ scryfall_id: id, tag, source })),
            oracle_tags: [], art_tags: [], rulings: [],
        } } };
    }

    return { available, search, detail, dump };
}

module.exports = { createColdScryfallService, searchRow, liveDetail };
