'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { createImageCacheService } = require('../backend/image-cache');

function makeHarness(t, {
    bytes = Buffer.from('image bytes'),
    responseStatus = 200,
    contentLength = null,
    contentEncoding = null,
    fetchImpl = null,
    limiter = null,
    imageTimeoutMs = 30000,
    photoTimeoutMs = 20000,
    photoUrls = [],
    layout = 'normal',
    cached = [],
    syncFs = fsSync,
} = {}) {
    const root = fsSync.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-image-cache-'));
    t.after(() => fsSync.rmSync(root, { recursive: true, force: true }));
    const calls = [];
    const db = {
        prepare(sql) {
            return {
                run: (...args) => { calls.push(['db-run', sql, ...args]); },
                get: () => ({ layout }),
                all: () => cached,
            };
        },
    };
    let released = 0;
    const service = createImageCacheService({
        imageCacheDir: root,
        fsSync: syncFs,
        photoUrls,
        imageTimeoutMs, photoTimeoutMs,
        imageLimiter: limiter || {
            async acquire(priority) {
                calls.push(['acquire', priority]);
                return () => { released++; };
            },
        },
        transfers: {
            async run(key, name, callback) {
                calls.push(['transfer', key, name]);
                return callback((downloaded, total) => calls.push(['progress', downloaded, total]));
            },
        },
        getDb: () => db,
        withWriteLock: async (task) => task(),
        addHistory: (...args) => calls.push(['history', ...args]),
        formatBytes: (size) => size + ' B',
        log: (...args) => calls.push(['log', ...args]),
        updateCounts: () => calls.push(['counts']),
        fetchImpl: fetchImpl || (async () => ({
            ok: responseStatus >= 200 && responseStatus < 300,
            status: responseStatus,
            headers: { get: (name) => name === 'content-length' ? contentLength : name === 'content-encoding' ? contentEncoding : null },
            body: Readable.toWeb(Readable.from([bytes])),
        })),
    });
    return { ...service, root, calls, getReleased: () => released };
}

test('generic card-back SVG fallback is written once without synchronous filesystem calls', async (t) => {
    const harness = makeHarness(t, {
        syncFs: {
            existsSync() { throw new Error('synchronous existsSync is forbidden'); },
            writeFileSync() { throw new Error('synchronous writeFileSync is forbidden'); },
        },
    });
    await Promise.all(Array.from({ length: 8 }, () => harness.ensureGenericCardBack()));
    const svgPath = harness.genericCardBackAssetPath();
    assert.equal(fsSync.existsSync(svgPath), true);
    assert.match(fsSync.readFileSync(svgPath, 'utf8'), /No back face/);
    const before = fsSync.statSync(svgPath).mtimeMs;
    await harness.ensureGenericCardBack();
    assert.equal(fsSync.statSync(svgPath).mtimeMs, before);
});

test('image fetch writes atomically, hashes bytes, updates cache, and releases limiter', async (t) => {
    const harness = makeHarness(t, { contentLength: 11 });
    const id = '01234567-89ab-4cde-8fab-0123456789ab';
    const result = await harness.fetchAndCacheImage(id, 'normal');
    assert.equal(result.ok, true);
    assert.equal(await fs.readFile(result.path, 'utf8'), 'image bytes');
    assert.equal(harness.calls.some(([type, sql]) => type === 'db-run' && sql.includes('INSERT INTO image_cache')), true);
    assert.equal(harness.calls.some(([type]) => type === 'counts'), true);
    assert.equal(harness.getReleased(), 1);
    assert.equal(fsSync.existsSync(result.path + '.part'), false);
});

test('404 result preserves HTTP status and background misses stay quiet', async (t) => {
    const harness = makeHarness(t, { responseStatus: 404 });
    const id = '01234567-89ab-4cde-8fab-0123456789ab';
    const result = await harness.fetchAndCacheImage(id, 'normal', 'back', 'background');
    assert.deepEqual(result, { ok: false, status: 404 });
    assert.equal(harness.getReleased(), 1);
    assert.equal(harness.calls.some(([type, tag]) => type === 'log' && tag === 'CACHE_ERR'), false);
});

test('size mismatch removes partial file and returns an error without writing database metadata', async (t) => {
    const harness = makeHarness(t, { contentLength: 50 });
    const id = '01234567-89ab-4cde-8fab-0123456789ab';
    const result = await harness.fetchAndCacheImage(id, 'normal');
    assert.equal(result.ok, false);
    assert.match(result.error, /size mismatch/);
    assert.equal(harness.getReleased(), 1);
    assert.equal(harness.calls.some(([type]) => type === 'db-run'), false);
    assert.deepEqual(fsSync.readdirSync(harness.root), []);
});

test('generic card-back photo falls through failed URLs and caches the first valid response', async (t) => {
    const calls = [];
    const harness = makeHarness(t, {
        photoUrls: ['https://example.test/broken', 'https://example.test/good'],
        fetchImpl: async (url) => {
            calls.push(url);
            if (url.endsWith('broken')) return { ok: false, status: 404 };
            return { ok: true, body: Readable.toWeb(Readable.from([Buffer.from('card back')])) };
        },
    });
    assert.equal(await harness.ensureGenericCardBackPhoto(), true);
    assert.deepEqual(calls, ['https://example.test/broken', 'https://example.test/good']);
    assert.match(harness.genericCardBackAssetPath(), /_generic_card_back_photo\.jpg$/);
    assert.equal(await fs.readFile(harness.genericCardBackAssetPath(), 'utf8'), 'card back');
});

test('image preload skips cached front sizes and schedules only missing variants', async (t) => {
    const harness = makeHarness(t, { cached: [{ type: 'small', face: 'front' }], fetchImpl: async () => ({ ok: false, status: 404 }) });
    const id = '01234567-89ab-4cde-8fab-0123456789ab';
    await harness.queueImagePreload(id);
    await new Promise((resolve) => setImmediate(resolve));
    const acquisitions = harness.calls.filter(([type]) => type === 'acquire');
    assert.equal(acquisitions.length, 5);
    assert.ok(acquisitions.every(([, priority]) => priority === 'background'));
});

test('concurrent image requests share one download and promote queued preloads', async (t) => {
    let releaseSlot, promotions = 0, fetches = 0;
    const slot = new Promise((resolve) => { releaseSlot = resolve; });
    slot.promote = () => { promotions++; };
    const harness = makeHarness(t, {
        limiter: { acquire: () => slot },
        fetchImpl: async () => {
            fetches++;
            return { ok: true, headers: { get: () => null }, body: Readable.toWeb(Readable.from([Buffer.from('shared')])) };
        },
    });
    const id = '01234567-89ab-4cde-8fab-0123456789ab';
    const background = harness.fetchAndCacheImage(id, 'normal', 'front', 'background');
    const urgent = Array.from({ length: 10 }, () => harness.fetchAndCacheImage(id, 'normal'));
    assert.equal(promotions, 1);
    assert.equal(fetches, 0);
    releaseSlot(() => {});
    const results = await Promise.all([background, ...urgent]);
    assert.equal(fetches, 1);
    assert.ok(results.every((result) => result.ok && result.path === results[0].path));
    assert.equal(await fs.readFile(results[0].path, 'utf8'), 'shared');
});

test('repeated preload requests do not enqueue the same card twice', async (t) => {
    let releaseSlot;
    const slot = new Promise((resolve) => { releaseSlot = resolve; });
    let acquisitions = 0;
    const harness = makeHarness(t, { limiter: { acquire() { acquisitions++; return slot; } }, fetchImpl: async () => ({ ok: false, status: 404 }) });
    const id = '01234567-89ab-4cde-8fab-0123456789ab';
    await Promise.all(Array.from({ length: 20 }, () => harness.queueImagePreload(id)));
    assert.equal(acquisitions, 6);
    releaseSlot(() => {});
    await new Promise((resolve) => setImmediate(resolve));
});

function stalledBody() {
    return new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array([1, 2, 3])); },
    });
}

test('a stalled image body times out, removes its partial file and releases the slot', { timeout: 3000 }, async (t) => {
    const harness = makeHarness(t, {
        imageTimeoutMs: 30,
        fetchImpl: async () => ({ ok: true, headers: { get: () => null }, body: stalledBody() }),
    });
    const result = await harness.fetchAndCacheImage('01234567-89ab-4cde-8fab-0123456789ab', 'normal');
    assert.equal(result.ok, false);
    assert.match(result.error, /abort/i);
    assert.equal(harness.getReleased(), 1);
    assert.deepEqual(fsSync.readdirSync(harness.root), []);
    assert.equal(harness.calls.some(([type]) => type === 'db-run'), false);
});

test('a stalled generic photo body falls through to the next source', { timeout: 3000 }, async (t) => {
    const urls = [];
    const harness = makeHarness(t, {
        photoTimeoutMs: 30, photoUrls: ['https://example.test/stalled', 'https://example.test/good'],
        fetchImpl: async (url) => {
            urls.push(url);
            return { ok: true, body: url.endsWith('stalled') ? stalledBody() : Readable.toWeb(Readable.from([Buffer.from('back')])) };
        },
    });
    assert.equal(await harness.ensureGenericCardBackPhoto(), true);
    assert.deepEqual(urls, ['https://example.test/stalled', 'https://example.test/good']);
    assert.equal(await fs.readFile(harness.genericCardBackAssetPath(), 'utf8'), 'back');
    assert.equal(fsSync.readdirSync(harness.root).some((name) => name.endsWith('.part')), false);
});

test('decoded image bodies do not use encoded Content-Length for validation', async (t) => {
    const harness = makeHarness(t, { contentLength: 5, contentEncoding: 'gzip' });
    const result = await harness.fetchAndCacheImage('01234567-89ab-4cde-8fab-0123456789ab', 'normal');
    assert.equal(result.ok, true);
    assert.equal(await fs.readFile(result.path, 'utf8'), 'image bytes');
});
