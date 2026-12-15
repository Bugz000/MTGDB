'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCompactCatalogScanner } = require('../lib/manapool-stream');
const { createJsonDataScanner } = require('../lib/json-data-stream');

function scan(factory, input, width, options = {}) {
    const values = [];
    const scanner = factory((value, key) => values.push([value, key]), options);
    for (let i = 0; i < input.length; i += width) scanner.consume(input.slice(i, i + width));
    return { values, counts: scanner.finish() };
}

test('compact catalog framing matches the general scanner at every boundary', () => {
    const cases = [
        JSON.stringify({"data":[{"url":"a","nested":[{"url":"b"},{"url":"c"}]},{"url":"d","text":"雪🎴\\\"},{\"url\":5}"}],"meta":{"x":1}}),
        JSON.stringify({ data: [{ url: 'a' }, { different: true }, { url: 'c' }, { url: 'd' }], tail: [1, 2] }),
        JSON.stringify({ meta: 1, data: [{ url: 'a' }, { url: 'b' }] }),
        JSON.stringify({ data: { a: { url: 'a' }, b: null } }),
        JSON.stringify({ data: [1, null, 'x', { url: 'a' }] }),
        '{"data": [ {"url": "a"}, {"url": "b"} ]}',
        '{"data":[]}',
        '{"data":[{"a\\u0062":1},{"a\\u0062":2}]}',
    ];
    for (const input of cases) {
        const expected = scan(createJsonDataScanner, input, input.length);
        for (const width of [1, 2, 3, 7, 31, input.length]) {
            assert.deepEqual(scan(createCompactCatalogScanner, input, width), expected);
            assert.deepEqual(scan(createCompactCatalogScanner, input, width, { maxBufferChars: 12 }), expected);
        }
    }
});

test('compact catalog framing propagates parse failures and contains callback errors', () => {
    const bad = [
        '{"data":[{"url":"a"},{"url":"b"},]}',
        '{"data":[{"url":"a"},{"url":"b"}',
        '{"data":[{"url":"a"},{"url":invalid}]}',
        '{"data":[{"url":"a"},{"url":"b"}]}garbage',
    ];
    for (const input of bad) assert.throws(() => scan(createCompactCatalogScanner, input, 3));
    const errors = [], seen = [];
    const scanner = createCompactCatalogScanner(value => {
        if (value.url === 'b') throw new Error('bad row');
        seen.push(value.url);
    }, { onRecordError: error => errors.push(error.message) });
    scanner.consume('{"data":[{"url":"a"},{"url":"b"},{"url":"c"}]}');
    assert.equal(scanner.finish().errors, 1);
    assert.deepEqual(seen, ['a', 'c']);
    assert.deepEqual(errors, ['bad row']);
});
