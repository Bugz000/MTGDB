'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createScryfallBulkSyncService } = require('../backend/scryfall-sync');

function makeHarness(t, { failType = null, omitHash = false } = {}) {
    const root = fsSync.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-scryfall-sync-'));
    t.after(() => fsSync.rmSync(root, { recursive: true, force: true }));
    const jobs = [
        {
            type: 'default_cards',
            label: 'Scryfall Cards',
            fileName: 'cards.jsonl.gz',
            stateKey: 'cards_updated',
            lastSyncStateKey: 'cards_last_sync',
            lastSyncStatsField: 'lastScryfallSyncAt',
            statusField: 'cardsState',
            guardTag: 'cards_import',
            auditTag: 'CARDS',
            writeSha: true,
            upToDateLog: 'cards unchanged',
            async ingest(file) { calls.push(['ingest', this.type, file]); },
        },
        {
            type: 'rulings',
            label: 'Scryfall Rulings',
            fileName: 'rulings.jsonl.gz',
            stateKey: 'rulings_updated',
            statusField: 'rulingsState',
            guardTag: 'rulings_import',
            auditTag: 'RULINGS',
            async ingest(file) { calls.push(['ingest', this.type, file]); },
        },
    ];
    const calls = [];
    const state = new Map();
    const stats = {};
    const service = createScryfallBulkSyncService({
        fetchImpl: async () => ({
            ok: true,
            json: async () => ({
                data: jobs.map((job) => ({
                    type: job.type,
                    updated_at: '2026-12-14T00:00:00Z',
                    jsonl_download_uri: 'https://example.test/' + job.type,
                })),
            }),
        }),
        listingUrl: 'https://example.test/bulk-data',
        jobs,
        retryAsync: async (operation) => operation(),
        path,
        fs,
        backupDir: path.join(root, 'backups'),
        todayStamp: () => '2026-12-14',
        transfers: {
            async run(type, label, operation) {
                calls.push(['transfer', type, label]);
                return operation(() => {});
            },
            end(type) { calls.push(['transfer-end', type]); },
        },
        downloadAtomic: async (url, file, options) => {
            calls.push(['download', url, file, options.timeoutMs]);
            if (url.endsWith(failType)) throw new Error('simulated download failure');
            await fs.writeFile(file, 'archive:' + url);
            return omitHash ? { bytes: 11 } : { bytes: 11, sha256: 'sha-stream' };
        },
        timeoutMs: 5000,
        addHistory: (...args) => calls.push(['history', ...args]),
        formatBytes: (bytes) => bytes + ' B',
        log: (...args) => calls.push(['log', ...args]),
        rootDir: root,
        withImportLock: async (tag, callback) => {
            calls.push(['lock', tag]);
            return callback();
        },
        getSyncState: (key) => state.get(key) || null,
        setSyncState: (key, value) => { calls.push(['state', key, value]); state.set(key, value); },
        stats,
        updateUI: () => calls.push(['ui']),
        auditLog: (...args) => calls.push(['audit', ...args]),
        updateCounts: () => calls.push(['counts']),
        now: () => 1234,
    });
    return { ...service, root, calls, jobs, state, stats };
}

test('bulk listing sends the custom Scryfall User-Agent and JSON Accept header', async () => {
    let request;
    const service = createScryfallBulkSyncService({
        listingUrl: 'https://example.test/bulk-data',
        fetchImpl: async (...args) => {
            request = args;
            return {
                ok: true,
                json: async () => ({ data: [{
                    type: 'default_cards',
                    jsonl_download_uri: 'https://example.test/cards',
                }] }),
            };
        },
    });

    await service.getBulkObjectInfo('default_cards');

    assert.equal(request[0], 'https://example.test/bulk-data');
    assert.deepEqual(request[1].headers, {
        'User-Agent': require('../backend/scryfall-card-client').SCRYFALL_USER_AGENT,
        Accept: 'application/json',
    });
});

test('up-to-date bulk job skips download and ingest', async (t) => {
    const harness = makeHarness(t);
    harness.state.set('cards_updated', '2026-12-14T00:00:00Z');
    assert.equal(await harness.syncBulk(harness.jobs[0]), false);
    assert.equal(harness.stats.cardsState, 'Up to Date');
    assert.equal(harness.calls.some(([type]) => type === 'download'), false);
    assert.equal(harness.calls.some(([type]) => type === 'ingest'), false);
});

test('successful bulk sync verifies listing, downloads, hashes, locks, and records state', async (t) => {
    const harness = makeHarness(t);
    assert.equal(await harness.syncBulk(harness.jobs[0]), true);
    assert.equal(harness.state.get('cards_updated'), '2026-12-14T00:00:00Z');
    assert.equal(harness.state.get('cards_last_sync'), '1234');
    assert.equal(harness.stats.cardsState, 'Idle (Synced)');
    assert.equal(harness.stats.lastScryfallSyncAt, 1234);
    assert.ok(harness.calls.some(([type, tag]) => type === 'lock' && tag === 'cards_import'));
    assert.ok(harness.calls.some(([type]) => type === 'ingest'));
    const hashFile = path.join(harness.root, 'backups', '2026-12-14', 'cards.jsonl.gz.sha256');
    assert.equal(await fs.readFile(hashFile, 'utf8'), 'sha-stream\n');
});

test('forced sync bypasses the matching remote timestamp', async (t) => {
    const harness = makeHarness(t);
    harness.state.set('cards_updated', '2026-12-14T00:00:00Z');
    assert.equal(await harness.syncBulk(harness.jobs[0], true), true);
    assert.equal(harness.calls.filter(([type]) => type === 'download').length, 1);
});

test('a failed source is contained and later bulk jobs still run in order', async (t) => {
    const harness = makeHarness(t, { failType: 'default_cards' });
    await harness.runAll();
    const ingestedTypes = harness.calls.filter(([type]) => type === 'ingest').map(([, type]) => type);
    assert.deepEqual(ingestedTypes, ['rulings']);
    assert.ok(harness.calls.some(([type, key]) => type === 'transfer-end' && key === 'default_cards'));
    assert.ok(harness.calls.some(([type]) => type === 'counts'));
});

test('bulk listing rejects HTTP errors and malformed entries', async (t) => {
    const harness = makeHarness(t);
    const invalidHttp = createScryfallBulkSyncService({
        fetchImpl: async () => ({ ok: false, status: 503 }),
        listingUrl: 'https://example.test/bulk-data',
        jobs: [],
        retryAsync: async (operation) => operation(),
        log: () => {},
    });
    await assert.rejects(invalidHttp.getBulkObjectInfo('default_cards'), /HTTP 503/);
    await assert.rejects(harness.getBulkObjectInfo('missing'), /No bulk-data entry/);
});

test('a missing streamed hash prevents sidecar creation and state advancement', async (t) => {
    const harness = makeHarness(t, { omitHash: true });
    assert.equal(await harness.syncBulk(harness.jobs[0]), false);
    assert.equal(harness.state.has('cards_updated'), false);
    assert.equal(harness.calls.some(([type]) => type === 'ingest'), false);
    assert.ok(harness.calls.some((entry) => entry[0] === 'audit' && entry[2] === 'CARDS_ERR'));
    const hashFile = path.join(harness.root, 'backups', '2026-12-14', 'cards.jsonl.gz.sha256');
    await assert.rejects(fs.access(hashFile));
});