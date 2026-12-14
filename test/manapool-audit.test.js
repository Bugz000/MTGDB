'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createManapoolCompletenessAuditor } = require('../backend/manapool-audit');

function makeHarness(t, {
    row = { file_entry_count: 5, imported_count: 5 },
    countResult = { count: 5, cleanEnd: true },
    highWater = 0,
    salesCount = 5,
    lastSyncAt = 10,
    snapshotAt = 20,
    ingestError = null,
    archive = true,
} = {}) {
    const root = fsSync.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-manapool-audit-'));
    t.after(() => fsSync.rmSync(root, { recursive: true, force: true }));
    const backupDir = path.join(root, 'backups');
    const filePath = path.join(backupDir, '2026-12-14', 'singles.json');
    if (archive) {
        fsSync.mkdirSync(path.dirname(filePath), { recursive: true });
        fsSync.writeFileSync(filePath, 'fixture');
    }
    const calls = [];
    const state = new Map([['manapool_total_high_water_mark', String(highWater)]]);
    const stats = { salesCount, lastManapoolSyncAt: lastSyncAt };
    const audit = createManapoolCompletenessAuditor({
        path,
        fs,
        fsSync,
        backupDir,
        todayStamp: () => '2026-12-14',
        getDb: () => ({ prepare: () => ({ get: (...args) => { calls.push(['db', ...args]); return row; } }) }),
        getCountsSnapshotAt: () => snapshotAt,
        getSyncState: (key) => state.get(key) || null,
        setSyncState: (key, value) => { calls.push(['state', key, value]); state.set(key, value); },
        stats,
        countEntries: async (...args) => { calls.push(['count', ...args]); return countResult; },
        ingestFile: async (...args) => {
            calls.push(['ingest', ...args]);
            if (ingestError) throw ingestError;
            return { cardsScanned: 5, newSalesAdded: 0, dupesSkipped: 5, recordErrors: 0 };
        },
        recordImportAudit: (...args) => calls.push(['record', ...args]),
        log: (...args) => calls.push(['log', ...args]),
        auditLog: (...args) => calls.push(['audit', ...args]),
    });
    return { audit, calls, filePath, state, stats };
}

test('missing archive reports status without scanning or reimporting', async (t) => {
    const harness = makeHarness(t, { archive: false });
    assert.deepEqual(await harness.audit(), { triggeredReimport: false });
    assert.equal(harness.stats.manapoolIntegrityStatus, 'No archive for today yet');
    assert.equal(harness.calls.some(([type]) => type === 'count'), false);
});

test('truncated archive is deleted and requests a fresh import cycle', async (t) => {
    const harness = makeHarness(t, { countResult: { count: 2, cleanEnd: false, error: 'unexpected EOF' } });
    assert.deepEqual(await harness.audit(), { triggeredReimport: true });
    assert.equal(harness.stats.manapoolIntegrityStatus, 'CORRUPT/TRUNCATED (unexpected EOF)');
    assert.equal(fsSync.existsSync(harness.filePath), false);
    assert.ok(harness.calls.some(([type, level, tag]) => type === 'audit' && level === 'CRITICAL' && tag === 'MANAPOOL_AUDIT_CORRUPT'));
    assert.equal(harness.calls.some(([type]) => type === 'ingest'), false);
});

test('matching import and current row count updates high-water mark without reimport', async (t) => {
    const harness = makeHarness(t, { highWater: 4, salesCount: 8, snapshotAt: 21 });
    assert.deepEqual(await harness.audit(), { triggeredReimport: false });
    assert.equal(harness.stats.manapoolIntegrityStatus, 'OK');
    assert.equal(harness.state.get('manapool_total_high_water_mark'), '8');
    assert.equal(harness.calls.some(([type]) => type === 'ingest'), false);
});

test('stale count snapshot cannot trigger false data-loss reimport', async (t) => {
    const harness = makeHarness(t, { highWater: 100, salesCount: 40, lastSyncAt: 20, snapshotAt: 19 });
    assert.deepEqual(await harness.audit(), { triggeredReimport: false });
    assert.equal(harness.stats.manapoolIntegrityStatus, 'OK');
    assert.equal(harness.calls.some(([type]) => type === 'ingest'), false);
});

test('archive entry-count mismatch reimports and records the repaired result', async (t) => {
    const harness = makeHarness(t, { row: { file_entry_count: 4, imported_count: 4 } });
    assert.deepEqual(await harness.audit(), { triggeredReimport: true });
    assert.equal(harness.stats.manapoolIntegrityStatus, 'OK (re-ingested)');
    assert.ok(harness.calls.some(([type]) => type === 'ingest'));
    assert.ok(harness.calls.some(([type]) => type === 'record'));
});

test('sales total drop below a current high-water mark triggers reimport', async (t) => {
    const harness = makeHarness(t, { highWater: 100, salesCount: 50, snapshotAt: 30 });
    assert.deepEqual(await harness.audit(), { triggeredReimport: true });
    assert.equal(harness.stats.manapoolIntegrityStatus, 'OK (re-ingested)');
    assert.ok(harness.calls.some(([type, level, tag]) => type === 'audit' && level === 'ERROR' && tag === 'MANAPOOL_AUDIT_MISMATCH'));
});

test('missing import audit record triggers reimport from the saved archive', async (t) => {
    const harness = makeHarness(t, { row: null });
    assert.deepEqual(await harness.audit(), { triggeredReimport: true });
    assert.equal(harness.stats.manapoolImportedEntries, 0);
    assert.equal(harness.stats.manapoolIntegrityStatus, 'OK (re-ingested)');
});

test('failed reimport is contained and reflected in integrity status', async (t) => {
    const harness = makeHarness(t, { row: null, ingestError: new Error('locked') });
    assert.deepEqual(await harness.audit(), { triggeredReimport: true });
    assert.equal(harness.stats.manapoolIntegrityStatus, 'Re-ingest FAILED: locked');
    assert.ok(harness.calls.some(([type, level, tag]) => type === 'audit' && level === 'ERROR' && tag === 'MANAPOOL_REIMPORT_ERR'));
});