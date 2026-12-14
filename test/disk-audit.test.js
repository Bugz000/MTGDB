'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { bytesOverBudget, createDiskAuditor } = require('../backend/disk-audit');

function makeStats() {
    return {
        diskCacheBytesUsed: 0,
        diskArchiveBytesUsed: 0,
        imagesCulledForSpace: 0,
        archiveItemsCulledForSpace: 0,
        bytesFreedForSpace: 0,
        lastDiskAuditAt: null,
        diskAuditStatus: 'Pending',
    };
}

function makeAuditor(overrides = {}) {
    const stats = overrides.stats || makeStats();
    const logs = [];
    const audits = [];
    const counts = { updates: 0 };
    const ui = { updates: 0 };
    const auditor = createDiskAuditor({
        getDb: () => null,
        withWriteLock: (fn) => fn(),
        imageCacheDir: '/cache/images',
        archiveSourceDirs: [],
        snapshotDir: '/backup/snapshots',
        cacheBudgetBytes: 1000,
        archiveBudgetBytes: 1000,
        targetFraction: 0.8,
        formatBytes: (value) => `${value}B`,
        listSnapshots: async () => [],
        dirTotalBytes: async () => 0,
        stats,
        log: (...args) => logs.push(args),
        auditLog: (...args) => audits.push(args),
        updateCounts: () => counts.updates++,
        updateUI: () => ui.updates++,
        fsPromises: { stat: async () => ({ size: 0 }), readdir: async () => [], unlink: async () => {}, rm: async () => {} },
        fsNative: { unlinkSync: () => {} },
        pathOps: { join: (...parts) => parts.join('/'), basename: (value) => value.split('/').at(-1) },
        now: () => 50,
        ...overrides,
    });
    return { auditor, stats, logs, audits, counts, ui };
}

function cacheDb(total, rows) {
    const deletes = [];
    return {
        deletes,
        prepare(sql) {
            if (sql.includes('SUM(bytes)')) return { get: () => ({ total }) };
            if (sql.includes('FROM image_cache') && sql.includes('ORDER BY')) return { all: () => rows };
            if (sql.startsWith('DELETE FROM image_cache')) return { run: (...values) => deletes.push(values) };
            throw new Error(`Unexpected SQL: ${sql}`);
        },
    };
}

test('budget reclaim keeps the configured hysteresis and does nothing under budget', () => {
    assert.equal(bytesOverBudget(90, 100, 0.8), 0);
    assert.equal(bytesOverBudget(100, 100, 0.8), 0);
    assert.equal(bytesOverBudget(101, 100, 0.8), 21);
});

test('image cache removes least-used rows first until below the hysteresis target', async () => {
    const db = cacheDb(1000, [
        { scryfall_id: 'never', type: 'normal', face: 'front', rel_path: 'never.jpg', bytes: 300, hit_count: 0 },
        { scryfall_id: 'rare', type: 'normal', face: 'front', rel_path: 'rare.jpg', bytes: 200, hit_count: 1 },
        { scryfall_id: 'popular', type: 'normal', face: 'front', rel_path: 'popular.jpg', bytes: 500, hit_count: 20 },
    ]);
    const paths = [];
    const state = makeAuditor({
        getDb: () => db,
        cacheBudgetBytes: 700,
        withWriteLock: async (fn) => fn(),
        fsNative: { unlinkSync: (file) => paths.push(file) },
    });
    const result = await state.auditor.auditImageCacheBudget();
    assert.deepEqual(result, { culled: 2, freedBytes: 500 });
    assert.deepEqual(db.deletes, [['never', 'normal', 'front'], ['rare', 'normal', 'front']]);
    assert.deepEqual(paths, ['/cache/images/never.jpg', '/cache/images/rare.jpg']);
    assert.equal(state.stats.diskCacheBytesUsed, 500);
});

test('archive candidates preserve the newest snapshot and newest date folder', async () => {
    const state = makeAuditor({
        archiveSourceDirs: ['/archives/mtgjson'],
        listSnapshots: async () => [
            { path: '/backup/snapshots/new.db.bak', mtimeMs: 30 },
            { path: '/backup/snapshots/old.db.bak', mtimeMs: 20 },
        ],
        fsPromises: {
            stat: async (file) => ({
                size: file.endsWith('old.db.bak') ? 100 : 700,
                mtimeMs: file.includes('2023') ? 10 : 30,
                isDirectory: () => file.includes('2023'),
            }),
            readdir: async () => ['2023-01-01', '2024-01-01'],
            unlink: async () => {},
            rm: async () => {},
        },
        dirTotalBytes: async () => 700,
    });
    const candidates = await state.auditor.collectArchiveCullCandidates();
    assert.deepEqual(candidates.map((item) => item.path), [
        '/backup/snapshots/old.db.bak',
        '/archives/mtgjson/2023-01-01',
    ]);
});

test('archive budget culls oldest eligible units and keeps one current recovery source', async () => {
    const deleted = [];
    const state = makeAuditor({
        archiveBudgetBytes: 100,
        archiveSourceDirs: ['/archives/mtgjson'],
        snapshotDir: '/backup/snapshots',
        listSnapshots: async () => [
            { path: '/backup/snapshots/new.db.bak', mtimeMs: 30 },
            { path: '/backup/snapshots/old.db.bak', mtimeMs: 20 },
        ],
        fsPromises: {
            stat: async (file) => ({
                size: file.endsWith('old.db.bak') ? 100 : 0,
                mtimeMs: file.includes('2023') ? 10 : 30,
                isDirectory: () => file.includes('2023'),
            }),
            readdir: async () => ['2023-01-01', '2024-01-01'],
            unlink: async (file) => deleted.push(['file', file]),
            rm: async (file) => deleted.push(['dir', file]),
        },
        dirTotalBytes: async (dir) => dir.includes('2023-01-01') ? 700 : (dir.includes('mtgjson') ? 900 : 200),
    });
    const result = await state.auditor.auditArchiveBudget();
    assert.deepEqual(result, { culled: 2, freedBytes: 800 });
    assert.deepEqual(deleted, [
        ['dir', '/archives/mtgjson/2023-01-01'],
        ['file', '/backup/snapshots/old.db.bak'],
    ]);
    assert.equal(state.stats.diskArchiveBytesUsed, 300);
});

test('disk audit skips overlap and updates health metrics after its active pass', async () => {
    let finishLock;
    const waitForLock = new Promise((resolve) => { finishLock = resolve; });
    const db = cacheDb(1500, []);
    const state = makeAuditor({
        getDb: () => db,
        cacheBudgetBytes: 1000,
        withWriteLock: async (fn) => { await waitForLock; return fn(); },
    });
    const running = state.auditor.runDiskSpaceAudit();
    await state.auditor.runDiskSpaceAudit();
    assert.ok(state.logs.some((entry) => entry[1].includes('already in progress')));
    finishLock();
    await running;
    assert.equal(state.stats.lastDiskAuditAt, 50);
    assert.equal(state.stats.diskAuditStatus, 'Within budget');
    assert.equal(state.ui.updates, 1);
});