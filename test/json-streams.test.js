'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { streamJsonPath, streamJsonlGz } = require('../lib/json-streams');

function writeFixture(t, content, extension) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-stream-test-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const filePath = path.join(directory, `fixture.${extension}`);
    fs.writeFileSync(filePath, content);
    return filePath;
}

test('JSONPath streams continue after record and error-reporter callbacks throw', async (t) => {
    const filePath = writeFixture(t, JSON.stringify({ data: [{ id: 1 }, { id: 2 }, { id: 3 }] }), 'json');
    const seen = [];
    const reported = [];
    const counts = await streamJsonPath(filePath, 'data.*', (item) => {
        seen.push(item.id);
        if (item.id === 2) throw new Error('bad record');
    }, { onRecordError(error, item) { reported.push([error.message, item.id]); throw new Error('logger failed'); } });
    assert.deepEqual(seen, [1, 2, 3]);
    assert.deepEqual(reported, [['bad record', 2]]);
    assert.deepEqual(counts, { scanned: 3, errors: 1, truncated: false, error: null });
});

test('JSONPath reader decompresses gzip archives', async (t) => {
    const filePath = writeFixture(t, zlib.gzipSync(JSON.stringify({ data: [{ id: 'a' }, { id: 'b' }] })), 'json.gz');
    const rows = [];
    const counts = await streamJsonPath(filePath, 'data.*', (item) => rows.push(item.id), { gunzip: true });
    assert.deepEqual(rows, ['a', 'b']);
    assert.equal(counts.scanned, 2);
    assert.equal(counts.truncated, false);
});

test('JSONL gzip reader counts malformed rows and continues after callback errors', async (t) => {
    const input = ['{"id":1}', '', 'not-json', '{"id":2}', '{"id":3}', ''].join(String.fromCharCode(10));
    const filePath = writeFixture(t, zlib.gzipSync(input), 'jsonl.gz');
    const seen = [];
    const rawLines = [];
    const reported = [];
    const counts = await streamJsonlGz(filePath, (item, _reader, rawJson) => {
        seen.push(item.id);
        rawLines.push(rawJson);
        if (item.id === 2) throw new Error('bad ledger row');
    }, { onRecordError(error, item) { reported.push([error.message, item.id]); throw new Error('logger failed'); } });
    assert.deepEqual(seen, [1, 2, 3]);
    assert.deepEqual(rawLines, ['{"id":1}', '{"id":2}', '{"id":3}']);
    assert.deepEqual(reported, [['bad ledger row', 2]]);
    assert.deepEqual(counts, { processed: 2, malformed: 1, callbackErrors: 1, truncated: false });
});

test('JSONL gzip reader handles chunk-split UTF-8, CRLF, and a final unterminated line', async (t) => {
    const prefix = '{"id":4,"name":"';
    const tree = String.fromCodePoint(0x1F332);
    const first = prefix + 'a'.repeat(65534 - Buffer.byteLength(prefix)) + tree + '"}';
    const input = [first, '{"id":5,"name":"last"}'].join('\r\n');
    const filePath = writeFixture(t, zlib.gzipSync(input), 'jsonl.gz');
    const rows = [];
    const counts = await streamJsonlGz(filePath, (item) => rows.push(item));
    assert.equal(rows.length, 2);
    assert.equal(rows[0].name.endsWith(tree), true);
    assert.deepEqual(rows[1], { id: 5, name: 'last' });
    assert.deepEqual(counts, { processed: 2, malformed: 0, callbackErrors: 0, truncated: false });
});

test('JSONL gzip reader can be closed by its record callback', async (t) => {
    const input = ['{"id":1}', '{"id":2}', '{"id":3}'].join('\n');
    const filePath = writeFixture(t, zlib.gzipSync(input), 'jsonl.gz');
    const seen = [];
    const counts = await streamJsonlGz(filePath, (item, reader) => {
        seen.push(item.id);
        reader.close();
    });
    assert.deepEqual(seen, [1]);
    assert.deepEqual(counts, { processed: 1, malformed: 0, callbackErrors: 0, truncated: false });
});

test('tolerant archive reads report corrupt gzip without hanging', async (t) => {
    const filePath = writeFixture(t, Buffer.from('not a gzip stream'), 'broken.gz');
    const jsonCounts = await streamJsonPath(filePath, 'data.*', () => {}, { gunzip: true, tolerant: true });
    assert.equal(jsonCounts.truncated, true);
    assert.match(jsonCounts.error, /Decompression failed/);

    const ledgerCounts = await streamJsonlGz(filePath, () => {});
    assert.equal(ledgerCounts.truncated, true);
});
