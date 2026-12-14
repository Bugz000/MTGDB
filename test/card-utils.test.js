'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { UUID_RE, parseJsonColumns, readCardId } = require('../backend/card-utils');

test('card ID reader validates and lowercases Scryfall UUIDs', () => {
    const valid = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE';
    assert.equal(UUID_RE.test(valid), true);
    assert.equal(readCardId({ params: { scryfallId: valid } }, {}, () => {}), valid.toLowerCase());
});

test('card ID reader sends the existing 400 error for malformed IDs', () => {
    const response = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    const jsonError = (res, status, error) => res.status(status).json({ success: false, error });
    assert.equal(readCardId({ params: { scryfallId: 'not-a-uuid' } }, response, jsonError), null);
    assert.equal(response.statusCode, 400);
    assert.deepEqual(response.body, { success: false, error: 'Invalid Scryfall ID format.' });
});

test('JSON card fields parse independently and malformed fields become null', () => {
    const row = { good: '{"x":1}', bad: '{broken', empty: null };
    assert.equal(parseJsonColumns(row, ['good', 'bad', 'empty']), row);
    assert.deepEqual(row, { good: { x: 1 }, bad: null, empty: null });
});
