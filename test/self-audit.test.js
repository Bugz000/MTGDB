'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { REQUIRED_TABLES, createSelfAuditService } = require('../backend/self-audit');

function makeHarness(options = {}) {
    const calls = [];
    const stats = { cardsMissingScryfallData: 0, healActionsTaken: 0, lastAuditAt: 0, lastAuditStatus: '' };
    const tableNames = options.tableNames || REQUIRED_TABLES;
    const db = options.db === undefined ? {
        prepare: () => ({ all: () => tableNames.map((name) => ({ name })) }),
        pragma: (...args) => calls.push(['pragma', ...args]),
    } : options.db;
    const service = createSelfAuditService({
        getDb: () => db,
        initDatabase: options.initDatabase || (async () => { calls.push(['initialize']); return true; }),
        cardRepair: options.cardRepair || {
            purgeOrphans: () => 0,
            purgeMalformedCards: () => 0,
            reconcileImageCacheRows: () => 0,
        },
        runCardRepair: options.runCardRepair,
        checkIntegrity: options.checkIntegrity,
        withImportLock: options.withImportLock || ((_tag, task) => task()),
        auditManapoolCompleteness: options.auditManapoolCompleteness || (async () => ({ triggeredReimport: false })),
        updateCounts: () => calls.push(['counts']),
        trimAuditLog: () => calls.push(['trim']),
        stats,
        log: (...args) => calls.push(['log', ...args]),
        auditLog: (...args) => calls.push(['audit', ...args]),
        now: () => 1234,
    });
    return { ...service, calls, stats, db };
}

test('no database skips work and always refreshes counts', async () => {
    const harness = makeHarness({ db: null });
    await harness.runSelfAudit();
    assert.ok(harness.calls.some(([type, tag]) => type === 'log' && tag === 'AUDIT'));
    assert.deepEqual(harness.calls.filter(([type]) => type === 'counts'), [['counts']]);
});

test('lightweight audit checks schema and records a healthy result', async () => {
    const harness = makeHarness();
    await harness.runSelfAudit();
    assert.equal(harness.stats.lastAuditStatus, 'Schema OK (deep audit manual)');
    assert.equal(harness.stats.lastAuditAt, 1234);
    assert.ok(harness.calls.some(([type, , tag]) => type === 'audit' && tag === 'AUDIT_SUCCESS'));
    assert.ok(harness.calls.some(([type]) => type === 'trim'));
    assert.equal(harness.calls.filter(([type]) => type === 'counts').length, 2);
});

test('missing tables await schema repair and skip normal audit completion', async () => {
    let finishInitialization;
    let initialized = false;
    const harness = makeHarness({
        tableNames: ['cards'],
        initDatabase: () => new Promise((resolve) => { finishInitialization = () => { initialized = true; resolve(true); }; }),
    });
    const audit = harness.runSelfAudit();
    await new Promise(setImmediate);
    assert.equal(initialized, false);
    finishInitialization();
    await audit;
    assert.equal(initialized, true);
    assert.ok(harness.calls.some(([type, , tag]) => type === 'audit' && tag === 'AUDIT_SCHEMA_FAIL'));
    assert.ok(!harness.calls.some(([type, , tag]) => type === 'audit' && tag === 'AUDIT_SUCCESS'));
});

test('deep audit totals purge and ManaPool repair actions', async () => {
    const harness = makeHarness({
        cardRepair: {
            purgeOrphans: () => 1,
            purgeMalformedCards: () => 0,
            reconcileImageCacheRows: () => 1,
        },
        auditManapoolCompleteness: async () => ({ triggeredReimport: true }),
    });
    await harness.runSelfAudit({ deep: true });
    assert.equal(harness.stats.healActionsTaken, 3);
    assert.equal(harness.stats.lastAuditStatus, 'Healed (3 action(s))');
});

test('audit failures are recorded and counts still refresh', async () => {
    const harness = makeHarness({ db: { prepare: () => { throw new Error('database unavailable'); } } });
    await harness.runSelfAudit();
    assert.equal(harness.stats.lastAuditStatus, 'Audit failed; retry scheduled');
    assert.equal(harness.stats.lastAuditAt, 1234);
    assert.ok(harness.calls.some(([type, , tag]) => type === 'audit' && tag === 'AUDIT_ERR'));
    assert.equal(harness.calls.filter(([type]) => type === 'counts').length, 1);
});

test('overlapping audit requests are skipped while deep repair is running', async () => {
    let releaseLock;
    const lock = new Promise((resolve) => { releaseLock = resolve; });
    const harness = makeHarness({
        withImportLock: async (_tag, task) => { await lock; return task(); },
    });
    const first = harness.runSelfAudit({ deep: true });
    await new Promise(setImmediate);
    const beforeSecond = harness.calls.filter(([type]) => type === 'counts').length;
    await harness.runSelfAudit();
    assert.ok(harness.calls.some((entry) => entry[0] === 'log' && entry[2] === 'Self-audit already in progress; skipping overlapping run.'));
    assert.equal(harness.calls.filter(([type]) => type === 'counts').length, beforeSecond);
    releaseLock();
    await first;
});
test('deep audit waits for the repair worker result', async () => {
    let finish;
    const repair = new Promise((resolve) => { finish = resolve; });
    const harness = makeHarness({ runCardRepair: () => repair });
    const audit = harness.runSelfAudit({ deep: true });
    await new Promise(setImmediate);
    assert.equal(harness.stats.lastAuditAt, 0);
    finish(3);
    await audit;
    assert.equal(harness.stats.healActionsTaken, 3);
});

test('deep audit skips destructive repairs when SQLite integrity fails', async () => {
    let repaired = false;
    const harness = makeHarness({ checkIntegrity: async () => 'Freelist corruption', runCardRepair: async () => { repaired = true; return 1; } });
    await harness.runSelfAudit({ deep: true });
    assert.equal(repaired, false);
    assert.equal(harness.stats.lastAuditStatus, 'Database integrity failed; restore required');
    assert.ok(harness.calls.some(([type, level, tag]) => type === 'audit' && level === 'CRITICAL' && tag === 'AUDIT_INTEGRITY_FAIL'));
    assert.ok(!harness.calls.some(([type, , tag]) => type === 'audit' && tag === 'AUDIT_SUCCESS'));
});

test('a failed integrity worker prevents repair and records audit failure', async () => {
    let repaired = false;
    const harness = makeHarness({ checkIntegrity: async () => { throw Error('worker unavailable'); }, runCardRepair: async () => { repaired = true; return 1; } });
    await harness.runSelfAudit({ deep: true });
    assert.equal(repaired, false);
    assert.equal(harness.stats.lastAuditStatus, 'Audit failed; retry scheduled');
});
