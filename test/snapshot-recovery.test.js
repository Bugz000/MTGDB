'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSnapshotRecovery } = require('../backend/snapshot-recovery');

function makeRecovery(options = {}) {
    const events = [];
    const stats = { rollbacksPerformed: 0, dbLockActive: 'None' };
    const copies = [];
    const sidecars = [];
    const opened = [];
    const liveDb = { closed: false, close() { this.closed = true; } };
    const dbRef = { value: liveDb };
    const results = (options.integrityResults || ['ok']).slice();
    const recovery = createSnapshotRecovery({
        snapshotDir: '/backup/snapshots',
        retentionCount: 2,
        dbPath: '/cache/cards.db',
        getDb: () => dbRef.value,
        setDb: (value) => { dbRef.value = value; },
        openDatabase: (file) => {
            opened.push(file);
            return {
                prepare: () => ({ get: () => ({ integrity_check: results.shift() || 'ok' }) }),
                close() { this.closed = true; },
            };
        },
        lock: { acquire: async () => () => events.push(['release']) },
        stats,
        log: (...args) => events.push(['log', ...args]),
        auditLog: (...args) => events.push(['audit', ...args]),
        listDir: async () => ['new.db.bak', 'old.db.bak', 'ignored.txt'],
        statFile: async (file) => ({ mtimeMs: file.includes('new') ? 20 : 10 }),
        unlinkFile: async (file) => events.push(['unlink', file]),
        copyFileSync: (from, to) => copies.push([from, to]),
        restoreSnapshot: options.restoreSnapshot,
        makeStagePath: () => '/cache/cards.db.restore.test',
        installSnapshot: (stage, target) => { sidecars.push([stage, target]); },
        cleanupStage: () => {},
        join: (...parts) => parts.join('/'),
        basename: (file) => file.split('/').at(-1),
        ...options,
    });
    return { recovery, events, stats, copies, sidecars, opened, liveDb, dbRef };
}

test('snapshot listing filters extensions, excludes paths, and sorts newest first', async () => {
    const state = makeRecovery();
    assert.deepEqual(await state.recovery.listSnapshots(), [
        { path: '/backup/snapshots/new.db.bak', mtimeMs: 20 },
        { path: '/backup/snapshots/old.db.bak', mtimeMs: 10 },
    ]);
    assert.deepEqual(await state.recovery.listSnapshots(['/backup/snapshots/new.db.bak']), [
        { path: '/backup/snapshots/old.db.bak', mtimeMs: 10 },
    ]);
});

test('snapshot pruning keeps the configured newest files', async () => {
    const state = makeRecovery({
        retentionCount: 1,
        listDir: async () => ['new.db.bak', 'old.db.bak'],
        statFile: async (file) => ({ mtimeMs: file.includes('new') ? 20 : 10 }),
    });
    await state.recovery.pruneOldSnapshots();
    assert.deepEqual(state.events.filter((entry) => entry[0] === 'unlink'), [['unlink', '/backup/snapshots/old.db.bak']]);
});

test('restore skips corrupt snapshots, validates the next candidate, and clears the live handle', async () => {
    const state = makeRecovery({ integrityResults: ['corrupt', 'ok'] });
    const restored = await state.recovery.restoreFromBestAvailableSnapshotLocked('test');
    assert.equal(restored, true);
    assert.equal(state.liveDb.closed, true);
    assert.equal(state.dbRef.value, null);
    assert.deepEqual(state.copies, [
        ['/backup/snapshots/new.db.bak', '/cache/cards.db.restore.test'],
        ['/backup/snapshots/old.db.bak', '/cache/cards.db.restore.test'],
    ]);
    assert.deepEqual(state.sidecars, [['/cache/cards.db.restore.test', '/cache/cards.db']]);
    assert.equal(state.stats.rollbacksPerformed, 1);
    assert.ok(state.events.some((entry) => entry[2] === 'RESTORE_CANDIDATE_FAIL'));
});

test('restore awaits worker validation and falls through to the next snapshot on failure', async () => {
    const calls = [];
    const state = makeRecovery({
        restoreSnapshot: async (source, destination) => {
            calls.push([source, destination]);
            await new Promise((resolve) => setImmediate(resolve));
            if (source.includes('new')) throw new Error('integrity check failed');
            return { ok: true, result: 'ok' };
        },
    });

    assert.equal(await state.recovery.restoreFromBestAvailableSnapshotLocked('worker-test'), true);
    assert.deepEqual(calls, [
        ['/backup/snapshots/new.db.bak', '/cache/cards.db.restore.test'],
        ['/backup/snapshots/old.db.bak', '/cache/cards.db.restore.test'],
    ]);
    assert.deepEqual(state.copies, []);
    assert.deepEqual(state.opened, []);
    assert.equal(state.stats.rollbacksPerformed, 1);
    assert.ok(state.events.some((entry) => entry[2] === 'RESTORE_CANDIDATE_FAIL'));
});

test('public restore path acquires and releases its lock when no snapshots exist', async () => {
    const state = makeRecovery({ listDir: async () => [] });
    assert.equal(await state.recovery.restoreFromBestAvailableSnapshot('manual'), false);
    assert.equal(state.stats.dbLockActive, 'None');
    assert.deepEqual(state.events.filter((entry) => entry[0] === 'release'), [['release']]);
});

test('invalid snapshots leave the live database open; valid snapshots replace it', async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const Database = require('better-sqlite3');
    const { createSnapshotRestorer } = require('../backend/snapshot-restorer');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-restore-test-'));
    const file = path.join(dir, 'cards.db');
    const snapshot = path.join(dir, 'good.db.bak');
    const invalid = path.join(dir, 'bad.db.bak');
    let live = new Database(file);
    let current = live;
    const restorer = createSnapshotRestorer({ workerPath: path.resolve(__dirname, '../backend/snapshot-restore-worker.js') });
    try {
        live.exec("CREATE TABLE example (value TEXT); INSERT INTO example VALUES ('old')");
        const backup = new Database(snapshot);
        backup.exec("CREATE TABLE example (value TEXT); INSERT INTO example VALUES ('new')");
        backup.close();
        fs.writeFileSync(invalid, 'not a database');
        const recovery = createSnapshotRecovery({
            snapshotDir: dir, dbPath: file, getDb: () => current, setDb: (db) => { current = db; },
            restoreSnapshot: restorer.restore, stats: { rollbacksPerformed: 0 },
        });
        await assert.rejects(recovery.restoreDatabaseFromExactSnapshot(invalid));
        assert.equal(current, live);
        assert.equal(live.prepare('SELECT value FROM example').get().value, 'old');
        await recovery.restoreDatabaseFromExactSnapshot(snapshot);
        assert.equal(current, null);
        live = new Database(file);
        assert.equal(live.prepare('SELECT value FROM example').get().value, 'new');
        assert.equal(fs.readdirSync(dir).some((name) => name.includes('.restore.') || name.includes('.pre-restore.')), false);
    } finally {
        if (live.open) live.close();
        await restorer.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});
