'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { gzipSync } = require('node:zlib');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { createAtomicDownloader } = require('../backend/atomic-download');

function response(bytes, { status = 200, headers = {} } = {}) {
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: new Headers(headers),
        body: Readable.toWeb(Readable.from([Buffer.from(bytes)])),
    };
}

function makeHarness(t, fetchImpl) {
    const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-atomic-download-'));
    t.after(() => fsSync.rmSync(dir, { recursive: true, force: true }));
    return { dir, ...createAtomicDownloader({ fetchImpl }) };
}

async function assertNoDownloadArtifacts(destPath) {
    await assert.rejects(fs.access(destPath));
    await assert.rejects(fs.access(destPath + '.part'));
}

test('atomic download validates bytes, hashes while streaming, and isolates progress errors', async (t) => {
    const bytes = Buffer.from('verified card data');
    const harness = makeHarness(t, async () => response(bytes, { headers: { 'content-length': String(bytes.length) } }));
    const dest = path.join(harness.dir, 'nested', 'cards.json.gz');
    const progress = [];

    const result = await harness.downloadAtomic('https://example.test/cards', dest, {
        expectedSha256: crypto.createHash('sha256').update(bytes).digest('hex'),
        onProgress: (downloaded, total) => { progress.push([downloaded, total]); throw new Error('UI failure'); },
    });

    assert.deepEqual(result, { bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') });
    assert.deepEqual(await fs.readFile(dest), bytes);
    assert.equal(await harness.fileSha256(dest), result.sha256);
    assert.deepEqual(progress, [[bytes.length, bytes.length]]);
    await assert.rejects(fs.access(dest + '.part'));
});

test('encoded HTTP bodies use decoded bytes for hashing without comparing encoded length', async (t) => {
    const bytes = Buffer.from('verified card data '.repeat(100));
    const compressed = gzipSync(bytes);
    assert.notEqual(compressed.length, bytes.length);
    const server = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': compressed.length, connection: 'close' });
        res.end(compressed);
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-encoded-download-'));
    const dest = path.join(dir, 'cards.json');
    t.after(async () => {
        await new Promise((resolve) => server.close(resolve));
        for (const file of [dest, dest + '.part']) {
            try { await fs.unlink(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        await fs.rmdir(dir);
    });
    const progress = [];
    const expectedSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    const result = await createAtomicDownloader().downloadAtomic('http://127.0.0.1:' + server.address().port, dest, {
        expectedSha256, onProgress: (downloaded, total) => progress.push([downloaded, total]),
    });
    assert.deepEqual(result, { bytes: bytes.length, sha256: expectedSha256 });
    assert.deepEqual(await fs.readFile(dest), bytes);
    assert.equal(progress.at(-1)[1], 0);
});

test('content length mismatch rejects and removes the partial download', async (t) => {
    const bytes = Buffer.from('short');
    const harness = makeHarness(t, async () => response(bytes, { headers: { 'content-length': '100' } }));
    const dest = path.join(harness.dir, 'cards.gz');

    await assert.rejects(harness.downloadAtomic('https://example.test/truncated', dest), /size mismatch/);
    await assertNoDownloadArtifacts(dest);
});

test('hash mismatch rejects without replacing the destination', async (t) => {
    const bytes = Buffer.from('wrong payload');
    const harness = makeHarness(t, async () => response(bytes));
    const dest = path.join(harness.dir, 'cards.gz');
    await fs.writeFile(dest, 'previous good file');

    await assert.rejects(harness.downloadAtomic('https://example.test/wrong-hash', dest, { expectedSha256: '0'.repeat(64) }), /SHA256 mismatch/);
    assert.equal(await fs.readFile(dest, 'utf8'), 'previous good file');
    await assert.rejects(fs.access(dest + '.part'));
});

test('HTTP errors do not create destination files', async (t) => {
    const harness = makeHarness(t, async () => response('', { status: 503 }));
    const dest = path.join(harness.dir, 'cards.gz');

    await assert.rejects(harness.downloadAtomic('https://example.test/unavailable', dest), /HTTP 503/);
    await assertNoDownloadArtifacts(dest);
});

test('timeout aborts the request and removes any partial output', async (t) => {
    let receivedSignal;
    const harness = makeHarness(t, (_url, { signal }) => {
        receivedSignal = signal;
        const body = new ReadableStream({ start(controller) { controller.enqueue(Buffer.from('partial response')); } });
        return Promise.resolve({
            ok: true,
            status: 200,
            headers: new Headers({ 'content-length': '1000' }),
            body,
        });
    });
    const dest = path.join(harness.dir, 'cards.gz');

    await assert.rejects(harness.downloadAtomic('https://example.test/stalled', dest, { timeoutMs: 20 }), /Operation timed out after 20ms/);
    assert.equal(receivedSignal.aborted, true);
    await assertNoDownloadArtifacts(dest);
});