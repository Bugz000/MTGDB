'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createResponseBudget } = require('../backend/response-budget');
const { registerCardRoutes } = require('../backend/routes/cards');

test('response budget releases on finish or close and permits one oversized response', () => {
    const budget = createResponseBudget({ maxBytes: 10, maxResponses: 2 });
    const a = new EventEmitter(), b = new EventEmitter(), c = new EventEmitter();
    assert.ok(budget.reserve(a, 6));
    assert.ok(budget.reserve(b, 4));
    assert.equal(budget.reserve(c, 1), null);
    a.emit('finish');
    a.emit('close');
    assert.equal(budget.reserve(c, 7), null);
    b.emit('close');
    assert.ok(budget.reserve(c, 20));
    assert.equal(budget.reserve(new EventEmitter(), 1), null);
    c.emit('finish');
    assert.ok(budget.reserve(new EventEmitter(), 10));
});

test('dump route rejects additional buffered responses and recovers after close', async () => {
    const routes = new Map();
    registerCardRoutes({ get: (path, handler) => routes.set(path, handler) }, {
        route: (handler) => handler, readCardId: () => 'card', dumpResponseMaxBytes: 5,
        readDump: async () => ({ status: 200, bytes: Buffer.from('12345') }),
        jsonError: (res, status, error) => { res.status(status); res.body = { error }; },
    });
    function response() {
        const res = new EventEmitter();
        res.code = 200;
        res.status = (code) => { res.code = code; return res; };
        res.set = (key, value) => { (res.headers ||= {})[key] = value; return res; };
        res.end = (bytes) => { res.bytes = bytes; return res; };
        return res;
    }
    const handler = routes.get('/api/cards/:scryfallId/dump');
    const first = response(), busy = response(), next = response();
    await handler({}, first);
    assert.equal(first.bytes.toString(), '12345');
    await handler({}, busy);
    assert.equal(busy.code, 503);
    assert.equal(busy.headers['Retry-After'], '5');
    first.emit('close');
    await handler({}, next);
    assert.equal(next.code, 200);
    next.emit('finish');
});
