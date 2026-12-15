'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { createJsonDataScanner, streamJsonData } = require('../lib/json-data-stream');
const { streamJsonPath } = require('../lib/json-streams');

test('data scanner frames array and object members across every boundary', () => {
    const values = [{ text: '雪🎴\\\"{}[]', nested: [null, { x: [1, 2] }] }, false, null, 3, 'x,}'];
    for (const data of [values, Object.fromEntries(values.map((v, i) => ['key' + i, v]))]) {
        const input = JSON.stringify({ before: { data: [1] }, data, after: ['tail'] });
        for (const width of [1, 2, 3, 7, 31, input.length]) {
            const actual = [];
            const scanner = createJsonDataScanner((value, key) => actual.push([value, key]));
            for (let i = 0; i < input.length; i += width) scanner.consume(input.slice(i, i + width));
            assert.equal(scanner.finish().scanned, values.length);
            assert.deepEqual(actual.map(x => x[0]), values);
            if (!Array.isArray(data)) assert.deepEqual(actual.map(x => x[1]), Object.keys(data));
        }
    }
});

test('data scanner rejects malformed, incomplete, oversized and trailing documents', () => {
    for (const input of ['', '{}', '{"data":', '{"data":[1,]}', '{"data":[{"x":1]}', '{"data":null}', '{"data":[]}x', '{"data":{},}']) {
        assert.throws(() => { const s = createJsonDataScanner(() => {}); s.consume(input); s.finish(); }, undefined, input);
    }
    assert.throws(() => createJsonDataScanner(() => {}, { maxMemberChars: 8 }).consume('{"data":[{"long":"value"}]}'), /size limit/);
});

test('streaming data matches JSONStream and contains callback errors', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-json-data-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'data.json.gz');
    const data = [{ id: 'a', variants: [{ sales: ['a', 'b'] }] }, { id: 'b' }, { id: 'c' }];
    const bytes = zlib.gzipSync(JSON.stringify({ data, meta: { version: 1 } }));
    fs.writeFileSync(file, bytes);
    const old = [], actual = [], errors = [];
    await streamJsonPath(file, 'data.*', item => old.push(item), { gunzip: true });
    const counts = await streamJsonData(file, item => {
        if (item.id === 'b') throw new Error('test failure');
        actual.push(item);
    }, { onRecordError: error => errors.push(error.message) });
    assert.deepEqual(actual, [old[0], old[2]]);
    assert.equal(counts.scanned, 3);
    assert.equal(counts.errors, 1);
    assert.deepEqual(errors, ['test failure']);
    fs.writeFileSync(file, bytes.subarray(0, bytes.length - 5));
    await assert.rejects(streamJsonData(file, () => {}));
    assert.equal((await streamJsonData(file, () => {}, { tolerant: true })).truncated, true);
});

test('long escaped strings are framed safely even in a single large chunk', () => {
    const value = { text: '\\'.repeat(150000) + '雪🎴"{}[]', nested: ['x'] };
    const seen = [], scanner = createJsonDataScanner(item => seen.push(item));
    scanner.consume(JSON.stringify({ data: [value] }));
    assert.equal(scanner.finish().scanned, 1);
    assert.deepEqual(seen, [value]);
});

test("streaming UTF-8 decoder matches the legacy decoder across byte boundaries", async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mtgdb-utf8-test-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { streamJsonScanner } = require("../lib/json-data-stream");
    const bytes = Buffer.concat([Buffer.from("\ufeff" + "x".repeat(60) + "雪🎴"), Buffer.from([0xe2, 0x82, 0x20, 0xff, 0xf0, 0x9f])]);
    for (const compressed of [false, true]) {
        const file = path.join(dir, compressed ? "data.gz" : "data");
        fs.writeFileSync(file, compressed ? zlib.gzipSync(bytes) : bytes);
        for (const chunkSize of [64, 128, 1024]) {
            const read = async utf8Decoder => streamJsonScanner(file, {
                consume(text) { this.text = (this.text || "") + text; },
                finish() { return this.text || ""; },
            }, { gunzip: compressed, chunkSize, utf8Decoder });
            assert.equal(await read(true), await read(false));
        }
    }
});
