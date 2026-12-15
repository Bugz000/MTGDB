'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createColdScryfallService } = require('../lib/cold-scryfall');
const { registerSearchRoute } = require('../lib/routes/search');
const { registerCardRoutes } = require('../lib/routes/cards');
const { ScryfallQuery } = require('../lib/search-query');

const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const card = { id, name: 'Lightning Bolt', set: 'lea', colors: ['R'], keywords: [], prices: { usd: '1.25' } };
const modifiers = { cleanedQuery: 'lightning bolt', unique: 'prints', order: 'usd', direction: 'desc' };

function response() {
    return { statusCode: 200, headers: {}, body: null, set(k, v) { this.headers[k] = v; return this; },
        status(n) { this.statusCode = n; return this; }, json(v) { this.body = v; return this; },
        once() {}, off() {} };
}

test('cold search coalesces requests and returns the local row shape', async () => {
    let calls = 0, releases = 0, url;
    const service = createColdScryfallService({ isReady: () => false,
        limiter: { acquire: async () => () => releases++ },
        fetchImpl: async (u, options) => {
            calls++; url = u;
            assert.ok(options.headers['User-Agent']);
            return { ok: true, status: 200, json: async () => ({ data: [card], total_cards: 176, has_more: true }) };
        } });
    const [first, second] = await Promise.all([service.search(modifiers, 1), service.search(modifiers, 1)]);
    assert.equal(calls, 1);
    assert.equal(releases, 1);
    assert.equal(url.searchParams.get('unique'), 'prints');
    assert.equal(url.searchParams.get('order'), 'usd');
    assert.equal(url.searchParams.get('dir'), 'desc');
    assert.equal(first.rows[0].scryfall_id, id);
    assert.equal(first.rows[0].set_code, 'lea');
    assert.equal(first.rows[0].price_usd, 1.25);
    assert.equal(first, second);
    assert.equal(await service.search(modifiers, 1), first);
    assert.equal(calls, 1);
});

test('cold lookup stops after readiness and falls back on upstream errors', async () => {
    let ready = false, errors = 0, releases = 0;
    const service = createColdScryfallService({ isReady: () => ready,
        limiter: { acquire: async () => () => releases++ },
        fetchImpl: async () => ({ ok: false, status: 429, body: { cancel: async () => {} } }),
        onError: () => errors++ });
    assert.equal(await service.search(modifiers, 1), null);
    assert.equal(errors, 1);
    assert.equal(releases, 1);
    ready = true;
    assert.equal(await service.search(modifiers, 1), null);
    assert.equal(await service.detail(id), null);
    assert.equal(errors, 1);
});

test('cold detail is immediately usable and queues the fetched card for caching', async () => {
    const cached = [];
    let calls = 0;
    const service = createColdScryfallService({ isReady: () => false, fetchCard: async () => { calls++; return card; },
        cacheCard: (value) => cached.push(value) });
    const [a, b] = await Promise.all([service.detail(id), service.detail(id)]);
    assert.equal(calls, 1);
    assert.deepEqual(cached, [card]);
    assert.equal(a.body.data.card.scryfall_id, id);
    assert.equal(a.body.data.card.scryfall_data.name, card.name);
    assert.equal(a.body.source, 'scryfall_live');
    assert.equal(a, b);
});

test('search can serve live results before full text indexing is ready', async () => {
    let handler;
    registerSearchRoute({ get: (_path, fn) => { handler = fn; } }, {
        ScryfallQuery, getDb: () => { throw Error('Unexpected local read'); }, log: () => {},
        isFtsSearchReady: () => false,
        coldSearch: async () => ({ rows: [{ scryfall_id: id }], totalCards: 176, hasMore: true }),
    });
    const res = response();
    await handler({ query: { q: 'lightning bolt' } }, res);
    assert.equal(res.body.source, 'scryfall_live');
    assert.equal(res.body.next_page, './api/search?q=lightning%20bolt&page=2');
});

test('missing local card details use the cold lookup', async () => {
    const routes = new Map();
    registerCardRoutes({ get: (path, fn) => routes.set(path, fn) }, {
        route: (fn) => fn, readCardId: () => id, log: () => {}, queueForEnrichmentIfMissing: () => {},
        jsonError: (res, status, error) => res.status(status).json({ error }),
        readDetail: async () => ({ status: 404 }),
        coldDetail: async () => ({ status: 200, needsEnrichment: false,
            summary: { sales: 0, tags: 0, oracle: 0, art: 0, rulings: 0 }, body: { success: true } }),
    });
    const res = response();
    await routes.get('/api/cards/:scryfallId')({ params: { scryfallId: id } }, res);
    assert.deepEqual(res.body, { success: true });
});

test('cold dumps reuse the detail lookup and mark incomplete related data', async () => {
    let calls = 0;
    const service = createColdScryfallService({ isReady: () => false, fetchCard: async () => { calls++; return card; } });
    await service.detail(id);
    const result = await service.dump(id);
    assert.equal(calls, 1);
    assert.equal(result.body.partial, true);
    assert.equal(result.body.data.card.scryfall_id, id);
    assert.deepEqual(result.body.data.sales, []);
});

test('missing local dumps can use the cold lookup', async () => {
    const routes = new Map();
    registerCardRoutes({ get: (path, fn) => routes.set(path, fn) }, {
        route: (fn) => fn, readCardId: () => id, log: () => {},
        readDump: async () => ({ status: 404 }),
        coldDump: async () => ({ status: 200, body: { success: true, partial: true } }),
    });
    const res = response();
    await routes.get('/api/cards/:scryfallId/dump')({ params: { scryfallId: id } }, res);
    assert.equal(res.body.partial, true);
});
