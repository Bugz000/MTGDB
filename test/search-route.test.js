'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { registerSearchRoute } = require('../backend/routes/search');
const { ScryfallQuery } = require('../backend/search-query');

function setupRoute(db, logs = [], readSearch, isFtsSearchReady) {
    let handler;
    const app = { get(path, callback) { assert.equal(path, '/api/search'); handler = callback; } };
    registerSearchRoute(app, { getDb: () => db, ScryfallQuery, readSearch, isFtsSearchReady, log: (tag, message) => logs.push({ tag, message }) });
    return handler;
}

function response() {
    return {
        statusCode: 200,
        headers: {},
        body: null,
        set(name, value) { this.headers[name] = value; return this; },
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
    };
}

test('search route rejects an empty query with the existing error envelope', async () => {
    const handler = setupRoute(null);
    const res = response();
    await handler({ query: {} }, res);
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, {
        object: 'error',
        code: 'bad_request',
        details: 'Missing q (or query) parameter.',
    });
});

test('search route keeps Scryfall pagination and SQL parameter order', async () => {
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
    await handler({ query: { q: 'lightning bolt', page: '1' } }, res);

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

test('search route maps database errors to the Scryfall error shape', async () => {
    const logs = [];
    const db = { prepare() { throw new Error('database busy'); } };
    const handler = setupRoute(db, logs);
    const res = response();
    await handler({ query: { q: 'c:red' } }, res);
    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.body, { object: 'error', code: 'search_failed', details: 'database busy' });
    assert.equal(logs.at(-1).tag, 'QUERY_ERR');
});
test('search route reuses SQL shapes while binding each request’s new parameters', async () => {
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
    await handler({ query: { q: 'c:red' } }, first);
    await handler({ query: { q: 'c:blue' } }, second);
    assert.equal(prepared.length, 2);
    assert.equal(first.body.total_cards, 2);
    assert.equal(second.body.total_cards, 2);
    assert.notDeepEqual(calls[0][2], calls[2][2]);
    assert.notDeepEqual(calls[1][2], calls[3][2]);
});

test('search route sends count and page SQL to the injected async reader', async () => {
    let input;
    const handler = setupRoute(null, [], async (search) => {
        input = search;
        return { totalCards: 1, rows: [{ name: 'Lightning Bolt' }] };
    });
    const res = response();
    await handler({ query: { q: 'c:red', page: '2' } }, res);
    assert.equal(input.countSql.startsWith('SELECT COUNT(*)'), true);
    assert.equal(input.pageSql.includes('LIMIT ? OFFSET ?'), true);
    assert.equal(input.pageParams.at(-1), 175);
    assert.equal(input.pageParams.at(-2), 175);
    assert.equal(res.body.total_cards, 1);
    assert.deepEqual(res.body.data, [{ name: 'Lightning Bolt' }]);
});

test('search route reports a full worker queue as retryable', async () => {
    const busy = Object.assign(new Error('Search queue is full. Please retry shortly.'), { code: 'SEARCH_BUSY' });
    const handler = setupRoute(null, [], async () => { throw busy; });
    const res = response();
    await handler({ query: { q: 'c:red' } }, res);
    assert.equal(res.statusCode, 503);
    assert.equal(res.headers['Retry-After'], '1');
    assert.deepEqual(res.body, { object: 'error', code: 'search_busy', details: busy.message });
});

test('text searches return a retry response while the FTS index is rebuilding', async () => {
    const handler = setupRoute(null, [], async () => assert.fail('search reader must not run'), () => false);
    const res = response();
    await handler({ query: { q: 'oracle:"green mana"' } }, res);
    assert.equal(res.statusCode, 503);
    assert.equal(res.headers['Retry-After'], '5');
    assert.deepEqual(res.body, {
        object: 'error',
        code: 'search_indexing',
        details: 'Full-text search is being prepared. Please retry shortly.',
    });
});

test('a disconnected client cancels its search without writing a response', async () => {
    const { EventEmitter } = require('node:events');
    const res = Object.assign(new EventEmitter(), response());
    let signal;
    const handler = setupRoute(null, [], async (_search, options) => {
        signal = options.signal;
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        return { totalCards: 0, rows: [] };
    });
    const pending = handler({ query: { q: 'c:red' } }, res);
    res.emit('close');
    await pending;
    assert.equal(signal.aborted, true);
    assert.equal(res.body, null);
    assert.equal(res.listenerCount('close'), 0);
});

test('search rejects excessive input before dispatching work', async () => {
    let calls = 0;
    const handler = setupRoute(null, [], async () => { calls++; return { totalCards: 0, rows: [] }; });
    for (const [query, message] of [
        [{ q: 'x'.repeat(4097) }, /too long/],
        [{ q: 'c:red '.repeat(257) }, /too many terms/],
        [{ q: '('.repeat(33) + 'c:red' + ')'.repeat(33) }, /nested too deeply/],
        [{ q: 'c:red', page: '9'.repeat(400) }, /out of range/],
    ]) {
        const res = response();
        await handler({ query }, res);
        assert.equal(res.statusCode, 400);
        assert.equal(res.body.code, 'bad_request');
        assert.match(res.body.details, message);
    }
    assert.equal(calls, 0);
});

test('parentheses inside quoted text do not count as nested groups', async () => {
    const handler = setupRoute(null, [], async () => ({ totalCards: 0, rows: [] }));
    const res = response();
    await handler({ query: { q: 'name:"' + '('.repeat(40) + '"' } }, res);
    assert.equal(res.statusCode, 200);
});
