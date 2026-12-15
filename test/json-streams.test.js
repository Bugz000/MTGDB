'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { streamJsonPath, streamJsonlGz } = require('../backend/json-streams');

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

test('tolerant archive reads report corrupt gzip without hanging', async (t) => {
    const filePath = writeFixture(t, Buffer.from('not a gzip stream'), 'broken.gz');
    const jsonCounts = await streamJsonPath(filePath, 'data.*', () => {}, { gunzip: true, tolerant: true });
    assert.equal(jsonCounts.truncated, true);
    assert.match(jsonCounts.error, /Decompression failed/);

    const ledgerCounts = await streamJsonlGz(filePath, () => {});
    assert.equal(ledgerCounts.truncated, true);
});
