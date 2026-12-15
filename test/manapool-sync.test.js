'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { pipeline } = require('node:stream/promises');
const { createManapoolSyncService } = require('../backend/manapool-sync');

function makeHarness(t, { ingestError = null } = {}) {
    const root = fsSync.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-manapool-sync-'));
    t.after(() => fsSync.rmSync(root, { recursive: true, force: true }));
    const tempDir = path.join(root, 'tmp');
    const backupDir = path.join(root, 'backups');
    fsSync.mkdirSync(tempDir);
    const calls = [];
    const state = new Map();
    const audits = new Map();
    const controls = {};
    const stats = {};
    const service = createManapoolSyncService({
        path,
        fs,
        fsSync,
        zlib,
        pipeline,
        tempDir,
        backupDir,
        sourceUrl: 'https://example.test/singles.json.gz',
        timeoutMs: 5000,
        now: () => 1234,
        todayStamp: () => '2026-12-14',
        transfers: {
            async run(name, label, operation) {
                calls.push(['transfer', name, label]);
                return operation(() => {});
            },
            end(name) { calls.push(['transfer-end', name]); },
        },
        downloadAtomic: async (url, destination, options) => {
            calls.push(['download', url, destination, options.timeoutMs]);
            const payload = Buffer.from(JSON.stringify({ data: [{ id: 1 }] }));
            const gzipped = zlib.gzipSync(payload);
            await fs.writeFile(destination, gzipped);
            return { bytes: gzipped.length };
        },
        getSyncState: (key) => state.get(key) || null,
        setSyncState: (key, value) => { calls.push(['state', key, value]); state.set(key, value); },
        stats,
        updateUI: () => calls.push(['ui']),
        addHistory: (...args) => calls.push(['history', ...args]),
        formatBytes: (bytes) => bytes + ' B',
        log: (...args) => calls.push(['log', ...args]),
        auditLog: (...args) => calls.push(['audit', ...args]),
        ingestFile: async (...args) => {
            calls.push(['ingest', ...args]);
            controls.onIngest?.();
            if (ingestError || controls.ingestError) throw ingestError || controls.ingestError;
            return controls.result || { cardsScanned: 7, fileEntries: 7, cleanEnd: true, newSalesAdded: 2, dupesSkipped: 5, recordErrors: 0 };
        },
        countEntries: async (filePath) => {
            calls.push(['count', filePath]);
            return { count: 7, cleanEnd: true };
        },
        recordImportAudit: (date, count, result) => {
            calls.push(['import-audit', date, count, result]);
            if (controls.auditFailure) return false;
            audits.set(date, { file_entry_count: count, imported_count: result.cardsScanned });
            return true;
        },
        getCompletedImport: (date) => audits.get(date),
        updateCounts: () => calls.push(['counts']),
        rootDir: root,
    });
    return { ...service, root, backupDir, tempDir, calls, state, stats, audits, controls };
}

test('archive download atomically decompresses and removes both temporary files', async (t) => {
    const harness = makeHarness(t);
    const destination = path.join(harness.backupDir, '2026-12-14', 'singles.json');
    await fs.mkdir(path.dirname(destination), { recursive: true });
    const result = await harness.downloadArchive(destination);
    assert.equal(result.bytes > 0, true);
    assert.deepEqual(JSON.parse(await fs.readFile(destination, 'utf8')), { data: [{ id: 1 }] });
    assert.deepEqual(fsSync.readdirSync(harness.tempDir), []);
    assert.equal(fsSync.existsSync(destination + '.part'), false);
});

test('missing archive downloads, ingests, records audit, and advances sync metadata', async (t) => {
    const harness = makeHarness(t);
    await harness.runSync();
    assert.equal(harness.calls.filter(([type]) => type === 'download').length, 1);
    assert.ok(harness.calls.some(([type]) => type === 'ingest'));
    assert.ok(harness.calls.some(([type]) => type === 'import-audit'));
    assert.equal(harness.state.get('manapool_last_date'), '2026-12-14');
    assert.equal(harness.state.get('manapool_last_sync'), '1234');
    assert.equal(harness.stats.manapoolState, 'Idle (+2 today)');
    assert.equal(harness.stats.manapoolIntegrityStatus, 'OK');
    assert.equal(harness.stats.manapoolFileEntries, 7);
    assert.equal(harness.calls.filter(([type]) => type === 'count').length, 0);
});

test('non-trivial existing archive skips download but is still ingested', async (t) => {
    const harness = makeHarness(t);
    const archive = path.join(harness.backupDir, '2026-12-14', 'singles.json');
    fsSync.mkdirSync(path.dirname(archive), { recursive: true });
    fsSync.writeFileSync(archive, Buffer.alloc(1024 * 1024));
    await harness.runSync();
    assert.equal(harness.calls.filter(([type]) => type === 'download').length, 0);
    assert.ok(harness.calls.some(([type]) => type === 'ingest'));
});

test('force flag and persisted redownload flag both replace an existing archive', async (t) => {
    const harness = makeHarness(t);
    const archive = path.join(harness.backupDir, '2026-12-14', 'singles.json');
    fsSync.mkdirSync(path.dirname(archive), { recursive: true });
    fsSync.writeFileSync(archive, Buffer.alloc(1024 * 1024));
    await harness.runSync(true);
    assert.equal(harness.calls.filter(([type]) => type === 'download').length, 1);

    harness.calls.length = 0;
    harness.state.set('manapool_force_redownload', '2026-12-14');
    await harness.runSync(false);
    assert.equal(harness.calls.filter(([type]) => type === 'download').length, 1);
    assert.equal(harness.state.get('manapool_force_redownload'), '');
});

test('suspiciously small existing archive is replaced', async (t) => {
    const harness = makeHarness(t);
    const archive = path.join(harness.backupDir, '2026-12-14', 'singles.json');
    fsSync.mkdirSync(path.dirname(archive), { recursive: true });
    fsSync.writeFileSync(archive, '{}');
    await harness.runSync();
    assert.equal(harness.calls.filter(([type]) => type === 'download').length, 1);
});

test('import failure retains retry state, reports error, and propagates to worker loop', async (t) => {
    const harness = makeHarness(t, { ingestError: new Error('simulated database failure') });
    await assert.rejects(harness.runSync(), /simulated database failure/);
    assert.equal(harness.stats.manapoolState, 'Error (will retry)');
    assert.ok(harness.calls.some(([type, name]) => type === 'transfer-end' && name === 'manapool'));
    assert.ok(harness.calls.some(([type, level, tag]) => type === 'audit' && level === 'ERROR' && tag === 'MANAPOOL_ERR'));
});
test('verified same-day archive skips replay; changes and missing audit require replay', async (t) => {
    const harness = makeHarness(t);
    const archive = path.join(harness.backupDir, '2026-12-14', 'singles.json');
    fsSync.mkdirSync(path.dirname(archive), { recursive: true });
    fsSync.writeFileSync(archive, Buffer.alloc(1024 * 1024));
    await harness.runSync();
    assert.ok(harness.state.get('manapool_archive_signature'));
    harness.calls.length = 0;
    await harness.runSync();
    assert.equal(harness.calls.some(([type]) => type === 'ingest'), false);
    assert.equal(harness.stats.manapoolState, 'Up to Date');
    assert.equal(harness.stats.lastManapoolSyncAt, 1234);
    fsSync.appendFileSync(archive, 'x');
    await harness.runSync();
    assert.equal(harness.calls.filter(([type]) => type === 'ingest').length, 1);
    harness.calls.length = 0;
    harness.audits.clear();
    await harness.runSync();
    assert.equal(harness.calls.filter(([type]) => type === 'ingest').length, 1);
});

test('failed forced sync invalidates the previous signature', async (t) => {
    const harness = makeHarness(t);
    const archive = path.join(harness.backupDir, '2026-12-14', 'singles.json');
    fsSync.mkdirSync(path.dirname(archive), { recursive: true });
    fsSync.writeFileSync(archive, Buffer.alloc(1024 * 1024));
    await harness.runSync();
    const original = harness.state.get('manapool_archive_signature');
    assert.ok(original);
    harness.controls.ingestError = new Error('interrupted');
    await assert.rejects(harness.runSync(true), /interrupted/);
    assert.equal(harness.calls.filter(([type]) => type === 'download').length, 1);
    assert.equal(harness.state.get('manapool_archive_signature'), '');
    delete harness.controls.ingestError;
    harness.calls.length = 0;
    await harness.runSync();
    assert.equal(harness.calls.filter(([type]) => type === 'ingest').length, 1);
});

test('incomplete imports and failed audit writes never create a reusable signature', async (t) => {
    const harness = makeHarness(t);
    harness.controls.result = { cardsScanned: 7, fileEntries: 7, cleanEnd: true, newSalesAdded: 2, dupesSkipped: 4, recordErrors: 1 };
    await harness.runSync();
    assert.ok(!harness.state.get('manapool_archive_signature'));
    delete harness.controls.result;
    harness.controls.auditFailure = true;
    await harness.runSync();
    assert.ok(!harness.state.get('manapool_archive_signature'));
});

test('an archive modified during ingestion cannot be marked reusable', async (t) => {
    const harness = makeHarness(t);
    const archive = path.join(harness.backupDir, '2026-12-14', 'singles.json');
    fsSync.mkdirSync(path.dirname(archive), { recursive: true });
    fsSync.writeFileSync(archive, Buffer.alloc(1024 * 1024));
    harness.controls.onIngest = () => fsSync.appendFileSync(archive, 'changed');
    await harness.runSync();
    assert.ok(!harness.state.get('manapool_archive_signature'));
});
