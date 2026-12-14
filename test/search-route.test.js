'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { registerSearchRoute } = require('../backend/routes/search');
const { ScryfallQuery } = require('../backend/search-query');

function setupRoute(db, logs = []) {
    let handler;
    const app = { get(path, callback) { assert.equal(path, '/api/search'); handler = callback; } };
    registerSearchRoute(app, { getDb: () => db, ScryfallQuery, log: (tag, message) => logs.push({ tag, message }) });
    return handler;
}

function response() {
    return {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
    };
}

test('search route rejects an empty query with the existing error envelope', () => {
    const handler = setupRoute(null);
    const res = response();
    handler({ query: {} }, res);
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, {
        object: 'error',
        code: 'bad_request',
        details: 'Missing q (or query) parameter.',
    });
});

test('search route keeps Scryfall pagination and SQL parameter order', () => {
    const statements = [];
    const rows = Array.from({ length: 175 }, (_, index) => ({ name: `Lightning ${index}` }));
    const db = {
        prepare(sql) {
            statements.push({ sql, params: null });
            const statement = statements.at(-1);
            return {
                get(...params) { statement.params = params; return { cnt: 180 }; },
                all(...params) { statement.params = params; return rows; },
            };
        },
    };
    const handler = setupRoute(db);
    const res = response();
    handler({ query: { q: 'lightning bolt', page: '1' } }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.object, 'list');
    assert.equal(res.body.total_cards, 180);
    assert.equal(res.body.has_more, true);
    assert.equal(res.body.data.length, 175);
    assert.equal(res.body.next_page, '/api/search?q=lightning%20bolt&page=2');
    assert.deepEqual(statements[0].params, [
        '{name}: lightning* bolt* OR {type_line oracle_text flavor_text}: lightning* bolt*',
    ]);
    assert.deepEqual(statements[1].params, [
        '{name}: lightning* bolt* OR {type_line oracle_text flavor_text}: lightning* bolt*',
        'lightning bolt', 'lightning bolt%', '%lightning bolt%', 175, 0,
    ]);
});

test('search route maps database errors to the Scryfall error shape', () => {
    const logs = [];
    const db = { prepare() { throw new Error('database busy'); } };
    const handler = setupRoute(db, logs);
    const res = response();
    handler({ query: { q: 'c:red' } }, res);
    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.body, { object: 'error', code: 'search_failed', details: 'database busy' });
    assert.equal(logs.at(-1).tag, 'QUERY_ERR');
});
test('search route reuses SQL shapes while binding each request’s new parameters', () => {
    const prepared = [];
    const calls = [];
    const db = {
        prepare(sql) {
            prepared.push(sql);
            return {
                get(...params) { calls.push(['get', sql, params]); return { cnt: 2 }; },
                all(...params) { calls.push(['all', sql, params]); return [{ firstParam: params[0] }]; },
            };
        },
    };
    const handler = setupRoute(db);
    const first = response();
    const second = response();
    handler({ query: { q: 'c:red' } }, first);
    handler({ query: { q: 'c:blue' } }, second);
    assert.equal(prepared.length, 2);
    assert.equal(first.body.total_cards, 2);
    assert.equal(second.body.total_cards, 2);
    assert.notDeepEqual(calls[0][2], calls[2][2]);
    assert.notDeepEqual(calls[1][2], calls[3][2]);
});
