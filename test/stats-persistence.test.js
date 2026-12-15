'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { STATS_PERSIST_FIELDS, STATS_SNAPSHOT_KEY, SYNC_TIMESTAMP_FIELDS, createStatsPersistence } = require('../backend/stats-persistence');

function makeHarness({ stored = {}, logFailure = null, ready = true } = {}) {
    const logs = [];
    const writes = [];
    const stats = {
        totalRequests: 12,
        cacheHits: 8,
        cacheMisses: 4,
        snapshotsTaken: 2,
        rollbacksPerformed: 1,
        healActionsTaken: 5,
        patchedFromBackup: 3,
        cardsEnrichedThisSession: 7,
        lastAuditAt: 99,
        lastAuditStatus: 'Healthy',
        requestsPerSecond: 40,
    };
    const service = createStatsPersistence({
        getSyncState: (key) => stored[key] ?? null,
        setSyncState: (key, value) => { writes.push([key, value]); stored[key] = value; },
        stats,
        isReady: () => ready,
        log: (...args) => {
            logs.push(args);
            if (logFailure) throw new Error(logFailure);
        },
    });
    return { ...service, logs, writes, stats, stored };
}

test('persist writes only the stable allowlisted counters in one snapshot', () => {
    const harness = makeHarness();
    harness.persistStatsSnapshot();
    assert.equal(harness.writes.length, 1);
    assert.equal(harness.writes[0][0], STATS_SNAPSHOT_KEY);
    const snapshot = JSON.parse(harness.writes[0][1]);
    assert.deepEqual(Object.keys(snapshot), STATS_PERSIST_FIELDS);
    assert.equal(snapshot.totalRequests, 12);
    assert.equal(Object.hasOwn(snapshot, 'requestsPerSecond'), false);
});

test('load restores timestamps and allowlisted fields without overwriting live metrics', () => {
    const stored = {
        [STATS_SNAPSHOT_KEY]: JSON.stringify({ totalRequests: 1234, cacheHits: 900, lastAuditStatus: 'Healthy' }),
        ...Object.fromEntries(Object.keys(SYNC_TIMESTAMP_FIELDS).map((key, index) => [key, String(100 + index)])),
    };
    const harness = makeHarness({ stored });
    harness.stats.totalRequests = 0;
    harness.stats.cacheHits = 0;
    harness.stats.requestsPerSecond = 55;

    harness.loadStatsSnapshot();

    assert.equal(harness.stats.totalRequests, 1234);
    assert.equal(harness.stats.cacheHits, 900);
    assert.equal(harness.stats.requestsPerSecond, 55);
    for (const [key, field] of Object.entries(SYNC_TIMESTAMP_FIELDS)) assert.ok(Number.isInteger(harness.stats[field]), key);
});

test('missing snapshot preserves timestamp restoration and logs fresh counters', () => {
    const stored = { mtgjson_last_sync: '42' };
    const harness = makeHarness({ stored });
    harness.stats.totalRequests = 10;
    harness.loadStatsSnapshot();
    assert.equal(harness.stats.lastMtgjsonSyncAt, 42);
    assert.equal(harness.stats.totalRequests, 10);
    assert.ok(harness.logs.some(([tag]) => tag === 'BOOT'));
});

test('malformed snapshot is contained and logged', () => {
    const harness = makeHarness({ stored: { [STATS_SNAPSHOT_KEY]: '{broken' } });
    harness.loadStatsSnapshot();
    assert.ok(harness.logs.some(([tag]) => tag === 'STATS_PERSIST_ERR'));
});

test('snapshot serialization failures are logged without escaping', () => {
    const harness = makeHarness();
    harness.stats.totalRequests = 1n;
    assert.doesNotThrow(() => harness.persistStatsSnapshot());
    assert.ok(harness.logs.some(([tag]) => tag === 'STATS_PERSIST_ERR'));
});

test('snapshot persistence is a no-op while the database is unavailable', () => {
    const harness = makeHarness({ ready: false });
    harness.persistStatsSnapshot();
    assert.deepEqual(harness.writes, []);
});
test('in flight snapshots coalesce and asynchronous write failures are logged', async () => {
    let reject, writes = 0;
    const logs = [];
    const service = createStatsPersistence({
        stats: { totalRequests: 1 }, getSyncState: () => null,
        setSyncState: () => { writes++; return new Promise((resolve, fail) => { reject = fail; }); },
        log: (...args) => logs.push(args),
    });
    const first = service.persistStatsSnapshot();
    assert.equal(service.persistStatsSnapshot(), first);
    assert.equal(writes, 1);
    reject(new Error('writer unavailable'));
    await first;
    assert.ok(logs.some(([tag, message]) => tag === 'STATS_PERSIST_ERR' && message.includes('writer unavailable')));
    const next = service.persistStatsSnapshot();
    assert.equal(writes, 2);
    reject(new Error('closed'));
    await next;
});
