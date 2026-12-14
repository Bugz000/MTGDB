'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createMtgjsonSyncService } = require('../backend/mtgjson-sync');

function createHarness({
    remoteSha = 'sha-good',
    localSha = null,
    downloadSha = 'sha-good',
    fetchError = null,
    archiveError = null,
    ingestError = null,
} = {}) {
    const calls = [];
    const state = new Map(localSha ? [['mtgjson_sha256', localSha]] : []);
    const stats = {};
    const fetchImpl = async () => {
        calls.push(['fetch']);
        if (fetchError) throw fetchError;
        return { ok: true, text: async () => remoteSha + '  AllPrintings.json' };
    };
    const transfers = {
        async run(name, label, operation) {
            calls.push(['transfer', name, label]);
            return operation(() => {});
        },
        end(name) { calls.push(['transfer-end', name]); },
    };
    const service = createMtgjsonSyncService({
        fetchImpl,
        apiUrl: 'https://example.test/all-printings',
        shaUrl: 'https://example.test/checksum',
        tempDir: '/tmp/mtgdb',
        backupDir: '/backups/mtgjson',
        formatBytes: (bytes) => bytes + ' B',
        todayStamp: () => '2026-12-14',
        now: () => 1234,
        transfers,
        downloadAtomic: async (url, destination, options) => {
            calls.push(['download', url, destination, options.timeoutMs]);
            return { bytes: 42, sha256: downloadSha };
        },
        archiveGzipped: async (source, destination) => {
            calls.push(['archive', source, destination]);
            if (archiveError) throw archiveError;
            return { bytes: 12 };
        },
        getSyncState: (key) => state.get(key) || null,
        setSyncState: (key, value) => { calls.push(['state', key, value]); state.set(key, value); },
        stats,
        updateUI: () => calls.push(['ui']),
        addHistory: (...args) => calls.push(['history', ...args]),
        log: (...args) => calls.push(['log', ...args]),
        auditLog: (...args) => calls.push(['audit', ...args]),
        withImportLock: async (name, callback) => {
            calls.push(['lock', name]);
            return callback();
        },
        ingestFile: async (...args) => {
            calls.push(['ingest', ...args]);
            if (ingestError) throw ingestError;
        },
        updateCounts: () => calls.push(['counts']),
        timeoutMs: 5000,
        rootDir: '/app',
        fs: {
            async mkdir(...args) { calls.push(['mkdir', ...args]); },
            async unlink(filePath) { calls.push(['unlink', filePath]); },
        },
        path,
    });
    return { check: service, calls, state, stats };
}

test('matching remote checksum skips download and leaves sync state unchanged', async () => {
    const { check, calls, stats } = createHarness({ localSha: 'sha-good' });
    await check();
    assert.equal(stats.mtgjsonState, 'Up to Date');
    assert.equal(calls.some(([type]) => type === 'download'), false);
    assert.equal(calls.some(([type]) => type === 'ingest'), false);
});

test('checksum mismatch removes the untrusted payload and refuses ingestion', async () => {
    const { check, calls, stats } = createHarness({ downloadSha: 'sha-wrong' });
    await check();
    assert.equal(stats.mtgjsonState, 'SHA Mismatch (Aborted)');
    assert.equal(calls.some(([type]) => type === 'ingest'), false);
    assert.equal(calls.some(([type]) => type === 'unlink'), true);
    assert.ok(calls.some(([type, level, tag]) => type === 'audit' && level === 'ERROR' && tag === 'MTGJSON_SHA_MISMATCH'));
});

test('verified payload is archived, ingested, and advances sync metadata', async () => {
    const { check, calls, state, stats } = createHarness();
    await check();
    assert.ok(calls.some(([type, name]) => type === 'lock' && name === 'mtgjson_ingest'));
    assert.ok(calls.some(([type]) => type === 'archive'));
    assert.ok(calls.some(([type]) => type === 'ingest'));
    assert.equal(state.get('mtgjson_sha256'), 'sha-good');
    assert.equal(state.get('mtgjson_last_sync'), '1234');
    assert.equal(stats.mtgjsonState, 'Idle (Synced)');
    assert.equal(stats.lastMtgjsonSyncAt, 1234);
    assert.ok(calls.some(([type]) => type === 'counts'));
});

test('archive failure is logged but does not block verified ingestion', async () => {
    const { check, calls, stats } = createHarness({ archiveError: new Error('disk full') });
    await check();
    assert.ok(calls.some(([type, tag]) => type === 'log' && tag === 'MTGJSON_ARCHIVE_ERR'));
    assert.ok(calls.some(([type]) => type === 'ingest'));
    assert.equal(stats.mtgjsonState, 'Idle (Synced)');
});

test('ingest failure removes the temporary payload and leaves checksum retryable', async () => {
    const { check, calls, state, stats } = createHarness({ ingestError: new Error('write failed') });
    await check();
    assert.equal(calls.some(([type]) => type === 'unlink'), true);
    assert.equal(state.has('mtgjson_sha256'), false);
    assert.equal(stats.mtgjsonState, 'Error (will retry)');
    assert.ok(calls.some(([type, name]) => type === 'transfer-end' && name === 'mtgjson'));
});

test('checksum request failure is reported and closes its transfer', async () => {
    const { check, calls, stats } = createHarness({ fetchError: new Error('offline') });
    await check();
    assert.equal(calls.some(([type]) => type === 'transfer-end'), true);
    assert.equal(stats.mtgjsonState, 'Error (will retry)');
});