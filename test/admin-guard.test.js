'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAdminGuard } = require('../backend/admin-guard');

function check(guard, { address = '127.0.0.1', host = 'localhost:3000', origin, authorization, forwarded } = {}) {
    const headers = { host, origin, authorization, 'x-forwarded-for': forwarded };
    const result = { status: 200, passed: false };
    const res = {
        status(code) { result.status = code; return this; },
        json(body) { result.body = body; return this; },
    };
    guard({ headers, socket: { remoteAddress: address } }, res, () => { result.passed = true; });
    return result;
}

test('local admin access requires a loopback connection, host and same origin', () => {
    const guard = createAdminGuard();
    assert.equal(check(guard).passed, true);
    assert.equal(check(guard, { address: '::1', host: '[::1]:3000', origin: 'http://[::1]:3000' }).passed, true);
    assert.equal(check(guard, { address: '::ffff:127.0.0.1', origin: 'http://localhost:3000' }).passed, true);
    assert.equal(check(guard, { address: '192.168.1.2', forwarded: '127.0.0.1' }).status, 403);
    assert.equal(check(guard, { host: 'attacker.example' }).status, 403);
    assert.equal(check(guard, { origin: 'https://attacker.example' }).status, 403);
    assert.equal(check(guard, { origin: 'null' }).status, 403);
});

test('configured token is required for both local and remote admin requests', () => {
    const guard = createAdminGuard('test-secret');
    assert.equal(check(guard).status, 401);
    assert.equal(check(guard, { authorization: 'Bearer wrong' }).status, 401);
    assert.equal(check(guard, { address: '192.168.1.2', host: 'example.test', authorization: 'Bearer test-secret' }).passed, true);
});
