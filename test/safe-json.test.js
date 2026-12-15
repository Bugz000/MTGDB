'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { safeStringifyBounded, safeStringifyParsedBounded } = require('../lib/safe-json');

test('parsed JSON serialization preserves bounded output at every limit', () => {
    const values = [
        null, 0, false, '雪🎴', [], {},
        { a: '"\\\n🎴'.repeat(1000), b: [1, 2, { nested: true }], c: { x: [1, 2], y: 'z'.repeat(700) } },
        JSON.parse('{"__proto__":{"x":1},"toJSON":"text","constructor":"value"}'),
        { items: Array.from({ length: 40 }, (_, i) => ({ index: i })), tail: 'end' },
    ];
    let seed = 12345;
    function random() { seed = (seed * 1664525 + 1013904223) >>> 0; return seed; }
    for (let i = 0; i < 100; i++) {
        const obj = {};
        for (let j = 0; j < 12; j++) {
            const n = random();
            obj['field' + j] = [null, n, !!(n % 2), ('é"\\\n').repeat(n % 30),
                [n, 'value'], { a: n, b: [1, 2], c: { d: n } }][n % 6];
        }
        values.push(obj);
    }
    for (const value of values) {
        const parsed = JSON.parse(JSON.stringify(value));
        for (const limit of [0, 1, 8, 32, 100, 1000, 8192, 49152]) {
            assert.equal(safeStringifyParsedBounded(parsed, limit), safeStringifyBounded(parsed, limit));
        }
    }
});
