'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { registerImageCacheRoute, IMAGE_TYPES, IMAGE_TYPE_SET, IMAGE_CACHE_MAX_AGE_MS, isDoubleFacedLayout } = require('../lib/routes/images');

const ID = '00000000-0000-4000-8000-000000000001';

function fakeDb({ layout = 'normal', cacheRow = null } = {}) {
    const deleted = [];
    let prepareCalls = 0;
    return {
        deleted,
        get prepareCalls() { return prepareCalls; },
        prepare(sql) {
            prepareCalls++;
            if (sql.startsWith('SELECT layout')) return { get: () => ({ layout }) };
            if (sql.startsWith('SELECT scryfall_id, type, face, rel_path')) return { get: () => cacheRow };
            if (sql.startsWith('DELETE FROM image_cache')) return { run: (...params) => deleted.push(params) };
            throw new Error(`unexpected SQL: ${sql}`);
        },
    };
}

function setup({ db = fakeDb(), getDb = () => db, directory = os.tmpdir(), readCardId = (req) => req.params.scryfallId, fetchResult = { ok: false, status: 404 }, imageCacheOverrides = {}, statFile = fs.promises.stat } = {}) {
    const routes = new Map();
    const logs = [];
    const calls = [];
    const stats = { cacheHits: 0, cacheMisses: 0 };
    const app = { get(routePath, handler) { routes.set(routePath, handler); } };
    const jsonError = (res, status, error) => res.status(status).json({ success: false, error });
    const imageCache = {
        imageTypes: IMAGE_TYPES,
        imageTypeSet: IMAGE_TYPE_SET,
        isDoubleFacedLayout,
        ensureGenericCardBack: () => calls.push('generic-back'),
        genericCardBackAssetPath: () => 'generic-back.svg',
        recordImageHit: async (...args) => calls.push(['hit', ...args]),
        evictStaleImage: async (row) => db.deleted.push(row),
        queueImagePreload: (id) => calls.push(['preload', id]),
        fetchAndCacheImage: async (...args) => { calls.push(['fetch', ...args]); return fetchResult; },
        ...imageCacheOverrides,
    };
    registerImageCacheRoute(app, {
        getDb,
        route: (handler) => handler,
        readCardId,
        jsonError,
        log: (tag, message) => logs.push({ tag, message }),
        stats,
        imageCacheDir: directory,
        imageCache,
        queueForEnrichmentIfMissing: (id) => calls.push(['enrich', id]),
        statFile,
    });
    return { handler: routes.get('/cache/:scryfallId/:type.jpg'), db, directory, logs, calls, stats };
}

function response() {
    return {
        statusCode: 200,
        body: null,
        file: null,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
        sendFile(file, options) { this.file = file; this.fileOptions = options; return this; },
    };
}

function request({ type = 'normal', face = 'front' } = {}) {
    return { params: { scryfallId: ID, type }, query: { face } };
}

test('image route validates card IDs and image types before cache access', async (t) => {
    const malformed = setup({ readCardId: () => null });
    const badId = response();
    await malformed.handler(request(), badId);
    assert.equal(malformed.db.deleted.length, 0);
    assert.equal(malformed.logs[0].tag, 'CACHE_ERR');

    const invalidType = setup();
    const badType = response();
    await invalidType.handler(request({ type: 'invalid' }), badType);
    assert.equal(badType.statusCode, 400);
    assert.match(badType.body.error, /small, normal, large, png, art_crop, border_crop/);
});

test('single-faced back requests use the generic asset without a network fetch', async (t) => {
    const state = setup();
    const res = response();
    await state.handler(request({ face: 'back' }), res);
    assert.equal(res.file, 'generic-back.svg');
    assert.deepEqual(state.calls, ['generic-back']);
    assert.equal(state.stats.cacheHits, 1);
    assert.equal(state.stats.cacheMisses, 0);
});

test('cached image route reuses statements for each database connection', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-image-route-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const imagePath = path.join(directory, 'cached.jpg');
    fs.writeFileSync(imagePath, 'image');
    let statCalls = 0;
    let currentDb = fakeDb({ cacheRow: { rel_path: 'cached.jpg', bytes: 12 } });
    const firstDb = currentDb;
    const state = setup({
        getDb: () => currentDb,
        directory,
        statFile: async (file) => { statCalls++; return fs.promises.stat(file); },
    });

    const firstResponse = response();
    await state.handler(request(), firstResponse);
    assert.equal(firstResponse.fileOptions.maxAge, IMAGE_CACHE_MAX_AGE_MS);
    await state.handler(request(), response());
    assert.equal(firstDb.prepareCalls, 1);
    assert.equal(statCalls, 2);
    assert.equal(state.stats.cacheHits, 2);

    currentDb = fakeDb({ cacheRow: { rel_path: 'cached.jpg', bytes: 12 } });
    await state.handler(request(), response());
    assert.equal(currentDb.prepareCalls, 1);
    assert.equal(state.stats.cacheHits, 3);
});
test('missing cached files are evicted and a failed back fetch falls back to generic', async () => {
    const db = fakeDb({ layout: 'transform', cacheRow: { rel_path: 'missing.jpg', bytes: 5 } });
    const state = setup({ db, fetchResult: { ok: false, status: 404 } });
    const res = response();
    await state.handler(request({ face: 'back' }), res);
    assert.equal(res.file, 'generic-back.svg');
    assert.deepEqual(db.deleted, [{ rel_path: 'missing.jpg', bytes: 5 }]);
    assert.equal(state.stats.cacheMisses, 1);
    assert.ok(state.calls.some((call) => Array.isArray(call) && call[0] === 'fetch' && call[4] === 'urgent'));
    assert.ok(state.calls.includes('generic-back'));
});

test('empty cached image files are evicted before refetch', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-image-route-empty-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    fs.writeFileSync(path.join(directory, 'empty.jpg'), '');
    const db = fakeDb({ cacheRow: { rel_path: 'empty.jpg', bytes: 0 } });
    const state = setup({ db, directory });
    const res = response();

    await state.handler(request(), res);

    assert.deepEqual(db.deleted, [{ rel_path: 'empty.jpg', bytes: 0 }]);
    assert.equal(res.statusCode, 404);
});

test('successful cache misses serve the fetched image and queue enrichment and preload', async () => {
    const state = setup({ fetchResult: { ok: true, path: 'downloaded.jpg' } });
    const res = response();
    await state.handler(request(), res);
    assert.equal(res.file, 'downloaded.jpg');
    assert.equal(res.fileOptions.maxAge, IMAGE_CACHE_MAX_AGE_MS);
    assert.equal(state.stats.cacheMisses, 1);
    assert.deepEqual(state.calls, [['enrich', ID], ['fetch', ID, 'normal', 'front', 'urgent'], ['hit', ID, 'normal', 'front'], ['preload', ID]]);
});

test('failed front image requests preserve the upstream status and JSON error shape', async () => {
    const state = setup({ fetchResult: { ok: false, status: 502, error: 'upstream unavailable' } });
    const res = response();
    await state.handler(request(), res);
    assert.equal(res.statusCode, 502);
    assert.deepEqual(res.body, { success: false, error: 'upstream unavailable' });
});
