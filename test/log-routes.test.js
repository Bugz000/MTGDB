'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { registerLogRoutes } = require('../backend/routes/log');

function setup(logRing) {
    const routes = new Map();
    const app = { get(path, handler) { routes.set(path, handler); } };
    registerLogRoutes(app, { logRing });
    return routes;
}

function response() {
    return {
        body: null,
        contentType: null,
        json(body) { this.body = body; return this; },
        type(value) { this.contentType = value; return this; },
        send(body) { this.body = body; return this; },
    };
}

test('log feed returns all buffered entries when no cursor is supplied', () => {
    const entries = [{ id: 1, msg: 'ready' }];
    const cursors = [];
    const routes = setup({ seq: 1, since(value) { cursors.push(value); return entries; } });
    const res = response();
    routes.get('/api/log')({ query: {} }, res);
    assert.deepEqual(cursors, [null]);
    assert.deepEqual(res.body, { success: true, data: entries, latest: 1 });
});

test('log feed parses the incremental cursor and returns the current sequence', () => {
    const routes = setup({ seq: 42, since(value) { assert.equal(value, 17); return [{ id: 42 }]; } });
    const res = response();
    routes.get('/api/log')({ query: { since: '17' } }, res);
    assert.deepEqual(res.body, { success: true, data: [{ id: 42 }], latest: 42 });
});

test('log monitor serves the embedded HTML page', () => {
    const res = response();
    setup({ seq: 0, since: () => [] }).get('/log')({}, res);
    assert.equal(res.contentType, 'html');
    assert.match(res.body, /MTG ORACLE DAEMON — LIVE LOG/);
    assert.match(res.body, /MAX_DOM_LINES = 4000/);
    assert.match(res.body, /fetch\(since === null \? '\/api\/log'/);
});
