'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { bytesOverBudget, createDiskAuditor } = require('../lib/disk-audit');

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
            if (sql.includes('FROM image_cache') && sql.includes('ORDER BY')) return { iterate: () => rows.slice()[Symbol.iterator]() };
            if (sql.startsWith('SELECT rel_path, hit_count')) return { get: (id) => rows.find((row) => row.scryfall_id === id) };
            if (sql.startsWith('DELETE FROM image_cache')) return { run: (...values) => { deletes.push(values); const i = rows.findIndex((row) => row.scryfall_id === values[0]); if (i >= 0) rows.splice(i, 1); } };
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
        fsPromises: { unlink: async (file) => paths.push(file) },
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
test('image eviction keeps metadata when a file cannot be removed', async () => {
    const db = cacheDb(1000, [
        { scryfall_id: 'locked', type: 'normal', face: 'front', rel_path: 'locked.jpg', bytes: 300 },
        { scryfall_id: 'missing', type: 'normal', face: 'front', rel_path: 'missing.jpg', bytes: 500 },
    ]);
    const state = makeAuditor({
        getDb: () => db, cacheBudgetBytes: 700,
        fsPromises: { unlink: async (file) => {
            throw Object.assign(new Error('cannot unlink'), { code: file.includes('locked') ? 'EACCES' : 'ENOENT' });
        } },
    });
    const result = await state.auditor.auditImageCacheBudget();
    assert.deepEqual(result, { culled: 1, freedBytes: 500 });
    assert.deepEqual(db.deletes, [['missing', 'normal', 'front']]);
});

test('image eviction stops when the database is replaced while waiting for the lock', async () => {
    const db = cacheDb(1000, [{ scryfall_id: 'card', type: 'normal', face: 'front', rel_path: 'card.jpg', bytes: 500 }]);
    let current = db, unlinks = 0;
    const state = makeAuditor({
        getDb: () => current, cacheBudgetBytes: 700,
        withWriteLock: async (fn) => { current = {}; return fn(); },
        fsPromises: { unlink: async () => { unlinks++; } },
    });
    assert.deepEqual(await state.auditor.auditImageCacheBudget(), { culled: 0, freedBytes: 0 });
    assert.equal(unlinks, 0);
    assert.deepEqual(db.deletes, []);
});

test('image eviction preserves a candidate updated after the snapshot', async () => {
    const rows = [{ scryfall_id: 'card', type: 'normal', face: 'front', rel_path: 'card.jpg', bytes: 500, hit_count: 0, cached_at: 1 }];
    const db = cacheDb(1000, rows);
    let unlinks = 0;
    const state = makeAuditor({
        getDb: () => db, cacheBudgetBytes: 700,
        withWriteLock: async (fn) => { rows[0] = { ...rows[0], hit_count: 1 }; return fn(); },
        fsPromises: { unlink: async () => { unlinks++; } },
    });
    assert.deepEqual(await state.auditor.auditImageCacheBudget(), { culled: 0, freedBytes: 0 });
    assert.equal(unlinks, 0);
    assert.deepEqual(db.deletes, []);
});

test('archive cleanup preserves today even when a future folder sorts first', async () => {
    const state = makeAuditor({
        now: () => Date.parse('2026-12-15T12:00:00Z'), archiveSourceDirs: ['/archives/source'],
        fsPromises: { readdir: async () => ['2026-12-14', '2026-12-15', '2026-12-16'],
            stat: async () => ({ isDirectory: () => true, mtimeMs: 1 }) },
    });
    const paths = (await state.auditor.collectArchiveCullCandidates()).map((entry) => entry.path);
    assert.deepEqual(paths, ['/archives/source/2026-12-14']);
});
