'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { registerCardRoutes } = require('../backend/routes/cards');

function createDb() {
    const preparedSql = new Set();
    let prepareCalls = 0;
    return {
        get prepareCalls() { return prepareCalls; },
        prepare(sql) {
            prepareCalls++;
            preparedSql.add(sql);
            return {
                get(id) {
                    if (!sql.includes('FROM cards')) return undefined;
                    return { scryfall_id: id, oracle_id: 'oracle', illustration_id: 'art', scryfall_synced_at: 1 };
                },
                all() {
                    if (sql.includes('FROM manapool_sales')) return [{ price: 3 }];
                    if (sql.includes('FROM image_cache')) return [{ type: 'normal' }];
                    if (sql.includes('FROM card_tags')) return [{ tag: 'flying', source: 'metadata' }];
                    if (sql.includes('FROM oracle_tags')) return [{ slug: 'flying', label: 'Flying' }];
                    if (sql.includes('FROM illustration_tags')) return [{ slug: 'dragon', label: 'Dragon' }];
                    if (sql.includes('FROM rulings')) return [{ comment: 'Test ruling' }];
                    return [];
                },
            };
        },
        preparedSql,
    };
}

function register(dbRef) {
    const handlers = new Map();
    const app = { get: (routePath, handler) => handlers.set(routePath, handler) };
    registerCardRoutes(app, {
        getDb: () => dbRef.current,
        route: (handler) => async (req, res) => handler(req, res),
        readCardId: (req) => req.params.scryfallId,
        parseJsonColumns: () => {},
        jsonError: (res, code, error) => res.status(code).json({ error }),
        queueForEnrichmentIfMissing: () => {},
        log: () => {},
    });
    return handlers;
}

async function request(handler, id) {
    const res = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
    };
    await handler({ params: { scryfallId: id } }, res);
    return res;
}

test('card detail route reuses its seven fixed statements and preserves response fields', async () => {
    const dbRef = { current: createDb() };
    const detail = register(dbRef).get('/api/cards/:scryfallId');
    const first = await request(detail, 'card-one');
    const second = await request(detail, 'card-two');
    assert.equal(first.body.data.card.scryfall_id, 'card-one');
    assert.equal(second.body.data.card.scryfall_id, 'card-two');
    assert.equal(first.body.data.historical_sales.length, 1);
    assert.deepEqual(first.body.data.tags.map((tag) => tag.source), ['metadata', 'oracle_tag', 'art_tag']);
    assert.equal(first.body.data.rulings[0].comment, 'Test ruling');
    assert.equal(dbRef.current.prepareCalls, 7);
});

test('card detail route prepares fresh statements after its database connection is replaced', async () => {
    const dbRef = { current: createDb() };
    const detail = register(dbRef).get('/api/cards/:scryfallId');
    await request(detail, 'before-restore');
    const firstDb = dbRef.current;
    dbRef.current = createDb();
    const after = await request(detail, 'after-restore');
    assert.equal(after.body.data.card.scryfall_id, 'after-restore');
    assert.equal(firstDb.prepareCalls, 7);
    assert.equal(dbRef.current.prepareCalls, 7);
});