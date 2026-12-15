'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const Database = require('better-sqlite3');
const { chromium } = require('@playwright/test');
const { SCHEMA_SQL } = require('../lib/schema');
const { readCardId } = require('../lib/card-utils');
const { registerImageCacheRoute } = require('../lib/routes/images');

const count = Number(process.argv[2] || 32), rounds = Number(process.argv[3] || 3);
if (!Number.isSafeInteger(count) || count < 1 || count > 200 || !Number.isSafeInteger(rounds) || rounds < 1 || rounds > 10) {
    throw new Error('Usage: node bench/image-browser-cache.js [images 1..200] [runs 1..10]');
}
const id = i => '00000000-0000-4000-8000-' + i.toString(16).padStart(12, '0');

async function main() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-image-browser-'));
    const db = new Database(':memory:');
    const servers = [];
    let browser;
    try {
        db.exec(SCHEMA_SQL);
        // A valid JPEG with trailing bytes approximates a 256 KiB cached image.
        const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwF//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPwF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9k=', 'base64');
        const image = Buffer.concat([jpeg, Buffer.alloc(256 * 1024 - jpeg.length)]);
        fs.writeFileSync(path.join(root, 'fixture.jpg'), image);
        const insert = db.prepare('INSERT INTO image_cache(scryfall_id,type,face,rel_path,bytes,cached_at) VALUES (?,?,?,?,?,?)');
        db.transaction(() => { for (let i = 0; i < count; i++) insert.run(id(i), 'small', 'front', 'fixture.jpg', image.length, 1); })();
        async function start(maxAge) {
            const app = express(), hits = [];
            app.use((req, res, next) => {
                if (req.path.startsWith('/cache/')) {
                    if (maxAge !== null) {
                        const send = res.sendFile.bind(res);
                        res.sendFile = (file, options, callback) => send(file, { ...(typeof options === 'object' ? options : {}), maxAge },
                            typeof options === 'function' ? options : callback);
                    }
                    res.once('finish', () => hits.push({ status: res.statusCode, conditional: !!req.headers['if-none-match'],
                        bytes: res.statusCode === 200 ? Number(res.getHeader('content-length')) || 0 : 0 }));
                }
                next();
            });
            app.get('/gallery', (req, res) => {
                res.set('Cache-Control', 'no-store').type('html').send('<!doctype html><body>' +
                    Array.from({ length: count }, (_, i) => '<img src="/cache/' + id(i) + '/small.jpg">').join(''));
            });
            registerImageCacheRoute(app, {
                getDb: () => db, route: fn => (req,res,next) => Promise.resolve(fn(req,res)).catch(next),
                readCardId, jsonError: (res, status, error) => res.status(status).json({ error }),
                log() {}, stats: { cacheHits: 0, cacheMisses: 0 }, imageCacheDir: root,
                imageCache: { imageTypeSet: new Set(['small']), imageTypes: ['small'],
                    recordImageHit: async () => {}, queueImagePreload() {}, evictStaleImage: async () => {} },
                queueForEnrichmentIfMissing() {},
            });
            const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
            servers.push(server);
            return { url: 'http://127.0.0.1:' + server.address().port + '/gallery', hits };
        }
        const targets = { baseline: await start(0), cached: await start(null) };
        browser = await chromium.launch({ headless: true });
        const results = { baseline: [], cached: [] };
        for (let run = 0; run < rounds; run++) {
            for (const mode of run % 2 ? ['cached','baseline'] : ['baseline','cached']) {
                const target = targets[mode], context = await browser.newContext();
                try {
                    const visits = [];
                    for (let visit = 0; visit < 2; visit++) {
                        const page = await context.newPage(), before = target.hits.length, start = performance.now();
                        await page.goto(target.url + '?visit=' + visit, { waitUntil: 'load' });
                        const ms = performance.now() - start;
                        const loaded = await page.locator('img').evaluateAll(images => images.filter(img => img.complete && img.naturalWidth > 0).length);
                        assert.equal(loaded, count);
                        const hits = target.hits.slice(before);
                        visits.push({ ms: +ms.toFixed(2), requests: hits.length,
                            conditional: hits.filter(x => x.conditional).length,
                            notModified: hits.filter(x => x.status === 304).length,
                            bytes: hits.reduce((n,x) => n+x.bytes, 0) });
                        await page.close();
                    }
                    results[mode].push(visits);
                } finally { await context.close(); }
            }
        }
        console.log(JSON.stringify({ benchmark: 'cached image browser visits', images: count, rounds, results,
            notes: 'Chromium contexts with normal HTTP caching. The second visit opens a new tab in the same context. Local JPEG files and loopback only.' }, null, 2));
    } finally {
        await browser?.close();
        for (const server of servers) await new Promise(resolve => server.close(resolve));
        db.close();
        const target = fs.realpathSync(root);
        if (path.dirname(target).toLowerCase() !== fs.realpathSync(os.tmpdir()).toLowerCase() ||
            !path.basename(target).startsWith('mtgdb-image-browser-')) throw new Error('Unexpected temp directory');
        fs.rmSync(target, { recursive: true, force: true });
    }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
