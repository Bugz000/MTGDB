'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { createMtgjsonScanner, streamMtgjsonCards } = require('../lib/mtgjson-stream');
const { streamJsonPath } = require('../lib/json-streams');

function scan(text, width, options) {
    const cards = [];
    const scanner = createMtgjsonScanner(card => cards.push(card), options);
    for (let i = 0; i < text.length; i += width) scanner.consume(text.slice(i, i + width));
    return { cards, counts: scanner.finish() };
}

test('MTGJSON framing handles nested values, escapes and every chunk boundary', () => {
    const data = {
        meta: { date: '2026-12-15', note: 'braces {[]}, quote " and slash \\' },
        data: {
            'A"BC': { cards: [{ uuid: 'a', text: '雪🎴\n\\"{}[]', nested: [{ a: [1, null, true] }] }, { uuid: 'b' }] },
            XYZ: { cards: [{ uuid: 'c' }], other: [1, 2] },
        },
        tail: [false, { ok: true }],
    };
    const text = JSON.stringify(data);
    for (const width of [1, 2, 3, 7, 31, text.length]) {
        const result = scan(text, width);
        assert.deepEqual(result.cards, [...data.data['A"BC'].cards, ...data.data.XYZ.cards]);
        assert.equal(result.counts.scanned, 3);
    }
    const array = scan('{"data":[{"cards":[{"uuid":"a"}]},{"cards":[]}]}', 1);
    assert.deepEqual(array.cards, [{ uuid: 'a' }]);
});

test('MTGJSON framing rejects malformed, truncated, oversized and trailing input', () => {
    for (const text of [
        '', '{}', '{"data":', '{"data":{', '{"data":{"A":{"cards":[1,]}}}}',
        '{"data":{},}', '{"data":[]}garbage', '{"data":[{},]}', '{"data":null}',
        '{"data":{"A":{"cards":[{"text":"unterminated',
    ]) assert.throws(() => scan(text, 2), undefined, text);
    assert.throws(() => scan('{"data":{"A":{"cards":["long value"]}}}', 3, { maxMemberChars: 8 }), /size limit/);
});

test('MTGJSON stream preserves records, reports callback failures and rejects broken gzip', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-stream-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'AllPrintings.json.gz');
    const json = JSON.stringify({ meta: {}, data: { A: { cards: [
        { uuid: 'a', text: 'é🎴' }, { uuid: 'b' }, { uuid: 'c' },
    ] } } });
    fs.writeFileSync(file, zlib.gzipSync(json));
    const old = [], current = [], errors = [];
    const a = await streamJsonPath(file, 'data.*.cards.*', card => old.push(card), { gunzip: true });
    const b = await streamMtgjsonCards(file, card => {
        if (card.uuid === 'b') throw new Error('write failed');
        current.push(card);
    }, { onRecordError: error => errors.push(error.message) });
    assert.deepEqual(current, [old[0], old[2]]);
    assert.equal(a.scanned, b.scanned);
    assert.equal(b.errors, 1);
    assert.deepEqual(errors, ['write failed']);
    const broken = path.join(dir, 'broken.json.gz');
    const bytes = zlib.gzipSync(json);
    fs.writeFileSync(broken, bytes.subarray(0, bytes.length - 5));
    await assert.rejects(streamMtgjsonCards(broken, () => {}));
});

test('compact MTGJSON framing agrees with general scanning across boundaries and fallback shapes', () => {
    const documents = [
        JSON.stringify({ meta: { note: '雪🎴},"ABC":{\\' }, data: {
            ABC: { cards: [{ uuid: '1', text: '},"XYZ":{', nested: { XYZ: {} } }] },
            XYZ: { cards: [{ uuid: '2' }] },
            '1234567890123456': { cards: [{ uuid: '3' }] },
        }, tail: { ok: true } }),
        '{"data":{"ABC":{"cards":[1]},"lower":{"cards":[2]},"XYZ":{"cards":[3]}}}',
        '{"data":{"ABC":{"cards":[1]},"ABC":{"cards":[2]},"XYZ":{"cards":[3]}}}',
        '{ "data" : { "ABC" : { "cards" : [1,2] } } }',
        '{"meta":{"data":{"ABC":{}}},"data":{"ABC":{"cards":[1]},"XYZ":{"cards":[2]}}}',
        '{"data":[{"cards":[1]},{"cards":[2]}]}',
        '{"data":{}}',
    ];
    for (const document of documents) {
        const expected = scan(document, document.length, { compact: false });
        for (const width of [1, 2, 3, 7, 31, document.length]) {
            assert.deepEqual(scan(document, width), expected, document);
            assert.deepEqual(scan(document, width, { maxBufferChars: 8 }), expected, document);
        }
    }
});

test('compact MTGJSON framing validates the remainder and reports item errors once', () => {
    const valid = '{"data":{"ABC":{"cards":[1]},"XYZ":{"cards":[2]},"DEF":{"cards":[3]}}}';
    for (const invalid of [valid.slice(0, -1), valid + 'x', valid.replace('[3]', '[3,]')]) {
        assert.throws(() => scan(invalid, 7));
    }
    for (const compact of [true, false]) {
        const seen = [], errors = [];
        const scanner = createMtgjsonScanner(value => {
            if (value === 2) throw Error('bad');
            seen.push(value);
        }, { compact, onRecordError: (error, value) => errors.push([error.message, value]) });
        for (const char of valid) scanner.consume(char);
        assert.deepEqual(scanner.finish(), { scanned: 3, errors: 1, truncated: false, error: null });
        assert.deepEqual(seen, [1, 3]);
        assert.deepEqual(errors, [['bad', 2]]);
    }
});
