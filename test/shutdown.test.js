'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { closeHttpServer, runShutdownSteps } = require('../backend/shutdown');

test('cleanup continues after synchronous and asynchronous failures', async () => {
    const calls = [];
    const errors = [];
    await runShutdownSteps([
        ['first', () => { calls.push('first'); throw Error('sync'); }],
        ['second', async () => { calls.push('second'); throw Error('async'); }],
        ['last', () => { calls.push('last'); }],
    ], (name, error) => errors.push([name, error.message]));
    assert.deepEqual(calls, ['first', 'second', 'last']);
    assert.deepEqual(errors, [['first', 'sync'], ['second', 'async']]);
});

test('HTTP shutdown drains or closes a stalled response within its deadline', async () => {
    let received;
    const requestReceived = new Promise((resolve) => { received = resolve; });
    const server = http.createServer(() => received());
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const request = http.get({ host: '127.0.0.1', port: server.address().port });
    const requestClosed = new Promise((resolve) => request.once('error', resolve));
    await requestReceived;
    await closeHttpServer(server, 30);
    assert.equal(server.listening, false);
    assert.ok(await requestClosed);
});

test('closing an absent or already closed server succeeds', async () => {
    await closeHttpServer(null);
    await closeHttpServer(http.createServer());
});
