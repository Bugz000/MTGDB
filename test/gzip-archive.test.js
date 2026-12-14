'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { createGzipArchiver } = require('../backend/gzip-archive');

function tempRoot(t) {
    const root = fsSync.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-gzip-archive-'));
    t.after(() => fsSync.rmSync(root, { recursive: true, force: true }));
    return root;
}

test('gzip archive hashes compressed chunks in the write pass and writes a matching sidecar', async (t) => {
    const root = tempRoot(t);
    const source = path.join(root, 'source.json');
    const dest = path.join(root, 'archive.json.gz');
    const payload = Buffer.from(JSON.stringify({ cards: ['one', 'two', 'three'] }));
    await fs.writeFile(source, payload);

    const { archiveGzipped } = createGzipArchiver();
    const result = await archiveGzipped(source, dest, { level: 1 });
    const compressed = await fs.readFile(dest);

    assert.deepEqual(zlib.gunzipSync(compressed), payload);
    assert.equal(result.bytes, compressed.length);
    assert.equal(result.sha, crypto.createHash('sha256').update(compressed).digest('hex'));
    assert.equal(await fs.readFile(dest + '.sha256', 'utf8'), result.sha + '\n');
    await assert.rejects(fs.access(dest + '.part'));
});

test('failed gzip input removes the partial file and preserves an existing archive', async (t) => {
    const root = tempRoot(t);
    const dest = path.join(root, 'archive.json.gz');
    await fs.writeFile(dest, 'previous archive');

    const { archiveGzipped } = createGzipArchiver();
    await assert.rejects(archiveGzipped(path.join(root, 'missing.json'), dest), /ENOENT/);

    assert.equal(await fs.readFile(dest, 'utf8'), 'previous archive');
    await assert.rejects(fs.access(dest + '.part'));
});

test('gzip pipeline failures remove partial output', async (t) => {
    const root = tempRoot(t);
    const source = path.join(root, 'source.json');
    const dest = path.join(root, 'archive.json.gz');
    await fs.writeFile(source, 'payload');
    const failingPipeline = async (...streams) => {
        for (const stream of streams) stream.destroy();
        await fs.writeFile(dest + '.part', 'partial');
        throw new Error('simulated disk failure');
    };
    const { archiveGzipped } = createGzipArchiver({ pipeline: failingPipeline });

    await assert.rejects(archiveGzipped(source, dest), /simulated disk failure/);
    await assert.rejects(fs.access(dest));
    await assert.rejects(fs.access(dest + '.part'));
});