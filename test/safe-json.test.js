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

test("flat containers preserve exact output near truncation boundaries", () => {
    const values = [
        { a: ["plain", "é\\\"🎴", null, 1], b: { x: "text", y: 42 }, c: "tail" },
        { a: Array.from({ length: 30 }, (_, i) => "item" + i), b: { nested: [1], x: "z".repeat(700) } },
        { a: [{ x: 1 }], b: { key: "\n".repeat(2000) }, c: "end" },
    ];
    for (const value of values) for (let limit = 0; limit < 1500; limit += 7) {
        assert.equal(safeStringifyParsedBounded(value, limit), safeStringifyBounded(value, limit));
    }
});

test("parsed fast path falls back for oversized and deeply nested values", () => {
    let deep = "leaf";
    for (let i = 0; i < 40; i++) deep = [deep];
    const values = [
        { data: [deep], tail: "end" },
        { data: ["x".repeat(300000)], tail: "end" },
        { [String.fromCharCode(0).repeat(5000)]: "value" },
        JSON.parse('{"__proto__":{"x":1},"__truncated":false,"toJSON":"text"}'),
        Object.fromEntries(Array.from({ length: 150 }, (_, i) => ["key" + i, i])),
    ];
    for (const value of values) for (const limit of [1, 64, 8192, 49152, 65537]) {
        assert.equal(safeStringifyParsedBounded(value, limit), safeStringifyBounded(value, limit, true));
    }
});
