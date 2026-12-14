'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { registerCardRoutes } = require('../backend/routes/cards');
const { parseJsonColumns, readCardId } = require('../backend/card-utils');

const cardId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
function response() {
    return {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
    };
}
function setupRoutes(db, { enrich = () => {}, logs = [] } = {}) {
    const routes = new Map();
    const app = { get(path, handler) { routes.set(path, handler); } };
    const jsonError = (res, status, error) => res.status(status).json({ success: false, error });
    registerCardRoutes(app, {
        getDb: () => db,
        route: (handler) => handler,
        readCardId,
        parseJsonColumns,
        jsonError,
        queueForEnrichmentIfMissing: enrich,
        log: (tag, message) => logs.push({ tag, message }),
    });
    return routes;
}
function fakeDatabase(card) {
    const calls = [];
    const db = {
        prepare(sql) {
            return {
                get(...params) {
                    calls.push({ sql, params });
                    return card;
                },
                all(...params) {
                    calls.push({ sql, params });
                    if (sql.includes('FROM manapool_sales')) return [{ date: 123, price: 4.5 }];
                    if (sql.includes('FROM image_cache')) return [{ type: 'normal', face: 'front', cached_at: 456 }];
                    if (sql.includes('FROM card_tags')) return [{ tag: 'flying', source: 'metadata' }];
                    if (sql.includes('FROM oracle_tags')) return [{ slug: 'draw-go', label: 'Draw Go' }];
                    if (sql.includes('FROM illustration_tags')) return [{ slug: 'sword', label: 'Sword' }];
                    if (sql.includes('FROM rulings')) return [{ published_at: '2020-01-01', source: 'wotc', comment: 'A ruling' }];
                    return [];
                },
            };
        },
    };
    return { db, calls };
}

test('card detail returns related data and schedules missing enrichment', () => {
    const card = {
        scryfall_id: cardId,
        oracle_id: 'oracle-id',
        illustration_id: 'illustration-id',
        scryfall_synced_at: null,
        mtgjson_data: '{"set":"abc"}',
        scryfall_data: '{broken',
        legalities: '{"commander":"legal"}',
    };
    const { db, calls } = fakeDatabase(card);
    const enrichment = [];
    const logs = [];
    const routes = setupRoutes(db, { enrich: (id) => enrichment.push(id), logs });
    const res = response();
    routes.get('/api/cards/:scryfallId')({ params: { scryfallId: cardId } }, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.data.card.mtgjson_data, { set: 'abc' });
    assert.equal(res.body.data.card.scryfall_data, null);
    assert.deepEqual(res.body.data.card.legalities, { commander: 'legal' });
    assert.deepEqual(res.body.data.historical_sales, [{ date: 123, price: 4.5 }]);
    assert.deepEqual(res.body.data.cached_images, [{ type: 'normal', face: 'front', cached_at: 456 }]);
    assert.deepEqual(res.body.data.tags, [
        { tag: 'flying', label: 'flying', source: 'metadata' },
        { tag: 'otag:draw-go', label: 'Draw Go', source: 'oracle_tag' },
        { tag: 'art:sword', label: 'Sword', source: 'art_tag' },
    ]);
    assert.equal(res.body.data.rulings.length, 1);
    assert.deepEqual(enrichment, [cardId]);
    assert.equal(calls.length, 7);
    assert.equal(logs.at(-1).tag, 'QUERY_SUCCESS');
});

test('card dump keeps full related records and handles a missing card', () => {
    const { db } = fakeDatabase({ scryfall_id: cardId, mtgjson_data: '{}', scryfall_data: '{}', legalities: '{}' });
    const routes = setupRoutes(db);
    const res = response();
    routes.get('/api/cards/:scryfallId/dump')({ params: { scryfallId: cardId } }, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(Object.keys(res.body.data), ['card', 'sales', 'images', 'metadata_tags', 'oracle_tags', 'art_tags', 'rulings']);

    const missingRoutes = setupRoutes(fakeDatabase(null).db);
    const missing = response();
    missingRoutes.get('/api/cards/:scryfallId')({ params: { scryfallId: cardId } }, missing);
    assert.equal(missing.statusCode, 404);
});

test('card routes reject malformed IDs before touching the database', () => {
    let opened = false;
    const db = { prepare() { opened = true; throw new Error('should not query'); } };
    const routes = setupRoutes(db);
    const res = response();
    routes.get('/api/cards/:scryfallId')({ params: { scryfallId: 'bad' } }, res);
    assert.equal(res.statusCode, 400);
    assert.equal(opened, false);
});
