'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { BatchWriter } = require('../backend/batch-writer');
const { UUID_RE } = require('../backend/card-utils');
const { createBackupRehydrator } = require('../backend/backup-rehydration');

function makeDb({ liveSales = false } = {}) {
    const ids = new Set();
    const rows = [];
    return {
        ids,
        rows,
        cardIdScans: 0,
        cardPresenceChecks: 0,
        existenceLookups: 0,
        prepare(sql) {
            if (sql === 'SELECT scryfall_id FROM cards') {
                return { iterate: () => { this.cardIdScans++; return Array.from(ids, (scryfall_id) => ({ scryfall_id })); } };
            }
            if (sql.startsWith('SELECT 1 FROM cards')) {
                return { get: (id) => {
                    if (id === undefined) {
                        this.cardPresenceChecks++;
                        return ids.size ? { found: 1 } : undefined;
                    }
                    this.existenceLookups++;
                    return ids.has(id) ? { found: 1 } : undefined;
                } };
            }
            if (sql.startsWith('SELECT 1 FROM manapool_sales')) return { get: () => liveSales ? { id: 1 } : undefined };
            return {
                run(row) {
                    if (ids.has(row.scryfall_id)) return { changes: 0 };
                    ids.add(row.scryfall_id);
                    rows.push(row);
                    return { changes: 1 };
                },
            };
        },
        transaction(callback) { return (...args) => callback(...args); },
    };
}

function makeHarness(t, { sources = [], ledgerExists = false, liveSales = false, ledgerRestorePending = false, cardRestorePending = false, timeoutFailure = null, streamJsonImpl } = {}) {
    const root = fsSync.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-backup-rehydrate-'));
    t.after(() => fsSync.rmSync(root, { recursive: true, force: true }));
    const calls = [];
    const stats = { patchedFromBackup: 0 };
    const db = makeDb({ liveSales });
    let cardPending = cardRestorePending;
    const cardRestoreStates = [];
    const rehydrator = createBackupRehydrator({
        archiveSources: sources,
        getDb: () => db,
        fs,
        path,
        BatchWriterClass: BatchWriter,
        streamJson: streamJsonImpl,
        uuidRegex: UUID_RE,
        withTimeout: async (promise, _ms, label) => {
            calls.push(['timeout', label]);
            if (timeoutFailure === label) throw new Error('timeout');
            return promise;
        },
        timeoutMs: 1000,
        ledger: { exists: () => ledgerExists },
        restoreFromLedger: async () => { calls.push(['ledger']); return { restored: 2 }; },
        isLedgerRestorePending: () => ledgerRestorePending,
        isCardRestorePending: () => cardPending,
        setCardRestoreState: (state) => { cardPending = state === 'pending'; cardRestoreStates.push(state); },
        stats,
        log: (...args) => calls.push(['log', ...args]),
        auditLog: (...args) => calls.push(['audit', ...args]),
        updateCounts: () => calls.push(['counts']),
    });
    return { ...rehydrator, root, calls, stats, db, cardRestoreStates, isCardRestorePending: () => cardPending };
}

async function writeArchive(filePath, cards) {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, zlib.gzipSync(Buffer.from(JSON.stringify(cards))));
}
async function writeJsonlArchive(filePath, cards) {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const lines = cards.map((card) => JSON.stringify(card)).join('\n') + '\n';
    await fs.writeFile(filePath, zlib.gzipSync(Buffer.from(lines)));
}

function cardSource({ label = 'fixture', dir, batchSize = 2, ext = '.json.gz', fileName = null, format = 'json' } = {}) {
    return {
        label,
        dir,
        ext,
        fileName,
        format,
        jsonPath: '*',
        batchSize,
        sql: 'INSERT INTO cards',
        idOf: (card) => card && card.id,
        map: (card, syncId) => ({ scryfall_id: card.id, source_sync_id: syncId, source: card.source || label }),
    };
}

test('latest archive selection scans newest dated folders first and skips empty folders', async (t) => {
    const harness = makeHarness(t);
    const dir = path.join(harness.root, 'source');
    await fs.mkdir(path.join(dir, '2026-12-12'), { recursive: true });
    await fs.mkdir(path.join(dir, '2026-12-13'), { recursive: true });
    await fs.writeFile(path.join(dir, '2026-12-12', 'cards.json.gz'), '');
    await fs.writeFile(path.join(dir, '2026-12-13', 'other.txt'), '');
    assert.equal(await harness.findLatestBackupFile(dir, '.json.gz'), path.join(dir, '2026-12-12', 'cards.json.gz'));
});

test('rehydration finds and parses the exact local Scryfall JSONL card archive', async (t) => {
    const id = '00000000-0000-4000-8000-000000000020';
    const harness = makeHarness(t);
    const sourceDir = path.join(harness.root, 'Scryfall');
    const source = cardSource({
        label: 'Scryfall',
        dir: sourceDir,
        ext: '.jsonl.gz',
        fileName: 'default-cards.jsonl.gz',
        format: 'jsonl',
    });
    const dateDir = path.join(sourceDir, '2026-12-14');
    const cardArchive = path.join(dateDir, source.fileName);
    await writeJsonlArchive(cardArchive, [{ id, name: 'Recovered Forest' }]);
    await writeJsonlArchive(path.join(dateDir, 'art-tags.jsonl.gz'), [{ id: 'not-the-card-file' }]);

    const rehydrator = createBackupRehydrator({
        archiveSources: [source],
        getDb: () => harness.db,
        fs,
        path,
        BatchWriterClass: BatchWriter,
        uuidRegex: UUID_RE,
        withTimeout: async (promise) => promise,
        timeoutMs: 1000,
        ledger: { exists: () => false },
        restoreFromLedger: async () => ({ restored: 0 }),
        stats: harness.stats,
        log: (...args) => harness.calls.push(['log', ...args]),
        auditLog: (...args) => harness.calls.push(['audit', ...args]),
        updateCounts: () => harness.calls.push(['counts']),
    });

    assert.equal(await rehydrator.rehydrateFromBackups(), 1);
    assert.deepEqual(harness.db.rows, [{ scryfall_id: id, source_sync_id: 'backup-patch', source: 'Scryfall' }]);
    assert.equal(harness.db.cardIdScans, 1);
    assert.ok(harness.calls.some(([type, tag, message]) => type === 'log' && tag === 'REHYDRATE' && message.includes('1 scanned, 1 patched')));
});

test('card recovery is retried when data is empty or an earlier archive restore is pending', async (t) => {
    const empty = makeHarness(t);
    assert.equal(empty.needsCardRehydration(), true);

    empty.db.ids.add('00000000-0000-4000-8000-000000000040');
    assert.equal(empty.needsCardRehydration(), false);

    const interrupted = makeHarness(t, { cardRestorePending: true });
    interrupted.db.ids.add('00000000-0000-4000-8000-000000000041');
    assert.equal(interrupted.needsCardRehydration(), true);
});

test('successful backup scan completes its card restore marker', async (t) => {
    const harness = makeHarness(t);
    await harness.rehydrateFromBackups();

    assert.deepEqual(harness.cardRestoreStates, ['pending', 'complete']);
    assert.equal(harness.isCardRestorePending(), false);
});

test('failed card archive replay leaves its marker pending for the next startup', async (t) => {
    const root = fsSync.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-card-retry-'));
    t.after(() => fsSync.rmSync(root, { recursive: true, force: true }));
    const source = cardSource({ dir: path.join(root, 'source') });
    const archive = path.join(source.dir, '2026-12-14', 'cards.json.gz');
    await writeArchive(archive, [{ id: '00000000-0000-4000-8000-000000000042' }]);

    const harness = makeHarness(t, {
        sources: [source],
        streamJsonImpl: async () => { throw new Error('archive read failed'); },
    });
    await harness.rehydrateFromBackups();

    assert.deepEqual(harness.cardRestoreStates, ['pending']);
    assert.equal(harness.isCardRestorePending(), true);
});

test('archive patch skips existing and malformed IDs without per-card SQL lookups', async (t) => {
    const harness = makeHarness(t);
    const existing = '00000000-0000-4000-8000-000000000001';
    const missing = '00000000-0000-4000-8000-000000000002';
    harness.db.ids.add(existing);
    const source = cardSource({ dir: harness.root });
    const archive = path.join(harness.root, 'cards.json.gz');
    await writeArchive(archive, [{ id: existing }, { id: missing }, { id: 'bad-id' }, {}]);

    const patched = await harness.patchMissingCardsFromArchive(source, archive);

    assert.equal(patched, 1);
    assert.deepEqual(harness.db.rows, [{ scryfall_id: missing, source_sync_id: 'backup-patch', source: 'fixture' }]);
    assert.equal(harness.db.cardIdScans, 1);
    assert.equal(harness.db.existenceLookups, 0);
});

test('rehydration shares inserted IDs across ordered sources without overwriting the first source', async (t) => {
    const harness = makeHarness(t);
    const idA = '00000000-0000-4000-8000-000000000011';
    const idB = '00000000-0000-4000-8000-000000000012';
    const sourceA = cardSource({ label: 'A', dir: path.join(harness.root, 'a') });
    const sourceB = cardSource({ label: 'B', dir: path.join(harness.root, 'b') });
    await writeArchive(path.join(sourceA.dir, '2026-12-14', 'a.json.gz'), [{ id: idA }]);
    await writeArchive(path.join(sourceB.dir, '2026-12-14', 'b.json.gz'), [{ id: idA, source: 'from-B' }, { id: idB }]);
    const rehydrator = createBackupRehydrator({
        archiveSources: [sourceA, sourceB],
        getDb: () => harness.db,
        fs,
        path,
        BatchWriterClass: BatchWriter,
        uuidRegex: UUID_RE,
        withTimeout: async (promise, _ms, label) => { harness.calls.push(['timeout', label]); return promise; },
        timeoutMs: 1000,
        ledger: { exists: () => false },
        restoreFromLedger: async () => ({ restored: 0 }),
        stats: harness.stats,
        log: (...args) => harness.calls.push(['log', ...args]),
        auditLog: (...args) => harness.calls.push(['audit', ...args]),
        updateCounts: () => harness.calls.push(['counts']),
    });
    assert.equal(await rehydrator.rehydrateFromBackups(), 2);
    assert.deepEqual(harness.db.rows.map((row) => [row.scryfall_id, row.source]), [[idA, 'A'], [idB, 'B']]);
    assert.equal(harness.db.cardIdScans, 1);
    assert.equal(harness.db.existenceLookups, 0);
    assert.equal(harness.stats.patchedFromBackup, 2);
    assert.deepEqual(harness.calls.filter(([type]) => type === 'timeout').map(([, label]) => label), ['rehydrate-a', 'rehydrate-b']);
});

test('ManaPool ledger restore runs only when live sales are absent', async (t) => {
    const harness = makeHarness(t, { ledgerExists: true });
    assert.equal(await harness.restoreLedgerIfNeeded(), 2);
    assert.ok(harness.calls.some(([type]) => type === 'ledger'));
    assert.ok(harness.calls.some(([type, , tag]) => type === 'audit' && tag === 'LEDGER_RESTORE_SUCCESS'));

    const activeSales = makeHarness(t, { ledgerExists: true, liveSales: true });
    assert.equal(await activeSales.restoreLedgerIfNeeded(), 0);
    assert.ok(!activeSales.calls.some(([type]) => type === 'ledger'));

    const interruptedRestore = makeHarness(t, {
        ledgerExists: true,
        liveSales: true,
        ledgerRestorePending: true,
    });
    await interruptedRestore.restoreLedgerIfNeeded();
    assert.ok(interruptedRestore.calls.some(([type]) => type === 'ledger'));
});

test('ledger errors are contained and counts still refresh', async (t) => {
    const harness = makeHarness(t, { ledgerExists: true, timeoutFailure: 'rehydrate-manapool-ledger' });
    assert.equal(await harness.restoreLedgerIfNeeded(), 0);
    assert.ok(harness.calls.some(([type, tag]) => type === 'log' && tag === 'REHYDRATE_ERR'));
    assert.ok(harness.calls.some(([type]) => type === 'counts'));
});
