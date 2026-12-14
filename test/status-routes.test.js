
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { registerStatusRoutes } = require('../backend/routes/status');

function setup(stats = { dbStatus: 'ready' }, requestRing = []) {
    const routes = new Map();
    const app = { get(path, handler) { routes.set(path, handler); } };
    registerStatusRoutes(app, { stats, requestRing, getGeneration: () => 7 });
    return routes;
}

function response() {
    return { body: null, json(body) { this.body = body; return this; } };
}

test('health reports current database generation, uptime, and supervision', () => {
    const routes = setup();
    const res = response();
    routes.get('/api/health')({}, res);
    assert.deepEqual(res.body, {
        success: true,
        status: 'ready',
        uptimeSeconds: Math.floor(process.uptime()),
        generation: 7,
        supervised: typeof process.send === 'function',
    });
});

test('stats keeps the live stats object and returns only the latest 50 requests', () => {
    const stats = { dbStatus: 'ready', cards: 123 };
    const requests = Array.from({ length: 100 }, (_, index) => ({ index }));
    const routes = setup(stats, requests);
    const res = response();
    routes.get('/api/stats')({}, res);
    assert.strictEqual(res.body.data, stats);
    assert.deepEqual(res.body.recentRequests, requests.slice(-50));
    assert.notStrictEqual(res.body.recentRequests, requests);
});

test('stats handles an empty request ring', () => {
    const res = response();
    setup().get('/api/stats')({}, res);
    assert.deepEqual(res.body.recentRequests, []);
});
