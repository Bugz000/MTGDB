'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createImageCacheService } = require('../lib/image-cache');
const { SCRYFALL_USER_AGENT } = require('../lib/scryfall-card-client');

test('Scryfall image requests identify the client', async () => {
    let options;
    const service = createImageCacheService({ imageCacheDir: '.', imageLimiter: { acquire: async () => () => {} },
        transfers: { run: (_key, _name, fn) => fn(() => {}) },
        fetchImpl: async (_url, opts) => { options = opts; return { ok: false, status: 404 }; }, log: () => {} });
    await service.fetchAndCacheImage('01234567-89ab-4cde-8fab-0123456789ab', 'normal');
    assert.equal(options.headers['User-Agent'], SCRYFALL_USER_AGENT);
    assert.equal(options.headers.Accept, 'image/*');
});

test('PNG images use the Scryfall PNG endpoint and a PNG cache filename', async () => {
    let url;
    const service = createImageCacheService({ imageCacheDir: '.', imageLimiter: { acquire: async () => () => {} },
        transfers: { run: (_key, _name, fn) => fn(() => {}) },
        fetchImpl: async (value) => { url = value; return { ok: false, status: 404 }; }, log: () => {} });
    await service.fetchAndCacheImage('01234567-89ab-4cde-8fab-0123456789ab', 'png');
    assert.match(url, /\/png\/front\/0\/1\/01234567-89ab-4cde-8fab-0123456789ab\.png$/);
});
