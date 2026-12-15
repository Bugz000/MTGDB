'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const Database = require('better-sqlite3');
const { SCHEMA_SQL } = require('../lib/schema');
const { readCardId } = require('../lib/card-utils');
const { registerImageCacheRoute, IMAGE_CACHE_MAX_AGE_MS } = require('../lib/routes/images');

test('cached images are fresh for an hour and revalidate with ETag; generic backs remain revalidatable', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-image-http-'));
    const db = new Database(':memory:');
    let server;
    try {
        db.exec(SCHEMA_SQL);
        const id = '00000000-0000-4000-8000-000000000001';
        fs.writeFileSync(path.join(root, 'card.jpg'), 'card image');
        fs.writeFileSync(path.join(root, 'back.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
        db.prepare('INSERT INTO image_cache(scryfall_id,type,face,rel_path,bytes) VALUES (?,?,?,?,?)')
            .run(id, 'small', 'front', 'card.jpg', 10);
        const app = express();
        registerImageCacheRoute(app, {
            getDb: () => db, route: fn => (req,res,next) => Promise.resolve(fn(req,res)).catch(next),
            readCardId, jsonError: (res,status,error) => res.status(status).json({ error }),
            log() {}, stats: { cacheHits: 0, cacheMisses: 0 }, imageCacheDir: root,
            imageCache: { imageTypeSet: new Set(['small']), imageTypes: ['small'],
                isDoubleFacedLayout: () => false, ensureGenericCardBack: async () => {},
                genericCardBackAssetPath: () => path.join(root, 'back.svg'),
                recordImageHit: async () => {}, queueImagePreload() {} },
            queueForEnrichmentIfMissing() {},
        });
        await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
        const url = 'http://127.0.0.1:' + server.address().port + '/cache/' + id + '/small.jpg';
        const response = await fetch(url);
        assert.equal(response.status, 200);
        assert.match(response.headers.get('cache-control'), new RegExp('max-age=' + IMAGE_CACHE_MAX_AGE_MS / 1000));
        assert.equal(await response.text(), 'card image');
        const etag = response.headers.get('etag');
        assert.ok(etag);
        // Fetch adds no-cache to explicit conditional requests. Use HTTP directly.
        const conditionalStatus = await new Promise((resolve, reject) => {
            http.get(url, { headers: { 'If-None-Match': etag } }, res => {
                res.resume(); res.on('end', () => resolve(res.statusCode));
            }).on('error', reject);
        });
        assert.equal(conditionalStatus, 304);
        const back = await fetch(url + '?face=back');
        assert.equal(back.status, 200);
        assert.match(back.headers.get('cache-control'), /max-age=0(?:,|$)/);
        await back.text();
    } finally {
        if (server) await new Promise(resolve => server.close(resolve));
        db.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});
