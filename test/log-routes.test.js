'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { registerLogRoutes } = require('../backend/routes/log');
const { createLogRing } = require('../backend/log-ring');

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
    const routes = setup({ seq: 1, instanceId: 'one', since(value) { cursors.push(value); return entries; } });
    const res = response();
    routes.get('/api/log')({ query: {} }, res);
    assert.deepEqual(cursors, [null]);
    assert.deepEqual(res.body, { success: true, data: entries, latest: 1, instance: 'one', reset: false });
});

test('log feed parses the incremental cursor and returns the current sequence', () => {
    const routes = setup({ seq: 42, instanceId: 'one', since(value) { assert.equal(value, 17); return [{ id: 42 }]; } });
    const res = response();
    routes.get('/api/log')({ query: { since: '17' } }, res);
    assert.deepEqual(res.body, { success: true, data: [{ id: 42 }], latest: 42, instance: 'one', reset: false });
});

test('log monitor serves the embedded HTML page', () => {
    const res = response();
    setup({ seq: 0, since: () => [] }).get('/log')({}, res);
    assert.equal(res.contentType, 'html');
    assert.match(res.body, /MTG ORACLE DAEMON — LIVE LOG/);
    assert.match(res.body, /MAX_DOM_LINES = 4000/);
    assert.ok(res.body.includes("fetch('/api/log'"));
    assert.ok(res.body.includes("document.addEventListener('visibilitychange'"));
});

test('log feed resets a cursor from another process even if the sequence has advanced', () => {
    const ring = createLogRing({ instanceId: 'new' });
    ring.push({ msg: 'one' });
    ring.push({ msg: 'two' });
    ring.push({ msg: 'three' });
    const route = setup(ring).get('/api/log');
    const res = response();
    route({ query: { since: '2', instance: 'old' } }, res);
    assert.equal(res.body.reset, true);
    assert.equal(res.body.instance, 'new');
    assert.deepEqual(res.body.data.map((row) => row.id), [1, 2, 3]);
    route({ query: { since: '99' } }, res);
    assert.equal(res.body.reset, true);
});

test('log feed reports entries lost when the ring wraps', () => {
    const ring = createLogRing({ capacity: 2, instanceId: 'one' });
    for (let i = 0; i < 5; i++) ring.push({ msg: String(i) });
    const route = setup(ring).get('/api/log');
    const res = response();
    route({ query: { since: '1', instance: 'one' } }, res);
    assert.equal(res.body.dropped, 2);
    assert.deepEqual(res.body.data.map((row) => row.id), [4, 5]);
    route({ query: { since: '3', instance: 'one' } }, res);
    assert.equal(res.body.dropped, undefined);
    route({ query: { since: '1', instance: 'old' } }, res);
    assert.equal(res.body.dropped, undefined);
});
