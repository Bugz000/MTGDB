'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { downloadScryfallArchives } = require('./scryfall-download');

test('downloads listed JSONL archives through the atomic downloader', async () => {
    const calls = [];
    const archives = [
        { type: 'default_cards', fileName: 'cards.jsonl.gz', path: 'tmp/cards.jsonl.gz' },
        { type: 'rulings', fileName: 'rulings.jsonl.gz', path: 'tmp/rulings.jsonl.gz' },
    ];
    const result = await downloadScryfallArchives({
        listingUrl: 'https://example.test/bulk-data',
        archives,
        timeoutMs: 1000,
        fetchImpl: async (url, options) => {
            calls.push(['listing', url, options]);
            return {
                ok: true,
                json: async () => ({ data: archives.map((archive) => ({
                    type: archive.type,
                    jsonl_download_uri: 'https://example.test/' + archive.type,
                })) }),
            };
        },
        downloadAtomic: async (url, file, options) => {
            calls.push(['download', url, file, options.timeoutMs]);
            return { bytes: 12, sha256: 'a'.repeat(64) };
        },
    });

    assert.equal(calls[0][0], 'listing');
    assert.deepEqual(calls[0][2].headers, {
        'User-Agent': require('../backend/scryfall-card-client').SCRYFALL_USER_AGENT,
        Accept: 'application/json',
    });
    assert.equal(calls.filter(([kind]) => kind === 'download').length, 2);
    assert.deepEqual(result.downloads.map(({ type, bytes }) => ({ type, bytes })), [
        { type: 'default_cards', bytes: 12 },
        { type: 'rulings', bytes: 12 },
    ]);
});

test('rejects a missing bulk listing entry before downloading', async () => {
    let downloaded = false;
    await assert.rejects(downloadScryfallArchives({
        listingUrl: 'https://example.test/bulk-data',
        archives: [{ type: 'rulings', fileName: 'rulings.jsonl.gz', path: 'tmp/rulings.jsonl.gz' }],
        fetchImpl: async () => ({ ok: true, json: async () => ({ data: [] }) }),
        downloadAtomic: async () => { downloaded = true; },
    }), /No Scryfall bulk-data entry/);
    assert.equal(downloaded, false);
});

test('rejects invalid streamed download validation metadata', async () => {
    await assert.rejects(downloadScryfallArchives({
        listingUrl: 'https://example.test/bulk-data',
        archives: [{ type: 'rulings', fileName: 'rulings.jsonl.gz', path: 'tmp/rulings.jsonl.gz' }],
        fetchImpl: async () => ({
            ok: true,
            json: async () => ({ data: [{ type: 'rulings', jsonl_download_uri: 'https://example.test/rulings' }] }),
        }),
        downloadAtomic: async () => ({ bytes: 12, sha256: 'short' }),
    }), /invalid streamed SHA256/);
});
