'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createEnrichmentWorker } = require('../backend/enrichment-worker');

function makeWorker({
    candidates = [],
    stoppingAfter = 1,
    queryError = null,
    scheduled = [],
} = {}) {
    let stopping = false;
    let queryCount = 0;
    const calls = [];
    const stats = {};
    const db = {
        prepare(sql) {
            return {
                get(id) {
                    calls.push(['query', sql, id]);
                    if (sql.includes('WHERE scryfall_id = ?')) return { scryfall_synced_at: null };
                    queryCount++;
                    if (queryCount >= stoppingAfter) stopping = true;
                    if (queryError) throw queryError;
                    return candidates.shift() || null;
                },
            };
        },
    };
    const worker = createEnrichmentWorker({
        getDb: () => db,
        isStopping: () => stopping,
        enrichCard: async (id) => calls.push(['enrich', id]),
        stats,
        updateUI: () => calls.push(['ui']),
        log: (...args) => calls.push(['log', ...args]),
        trickleIntervalMs: 1000,
        idleStepMs: 250,
        setTimer(callback, ms) {
            scheduled.push(ms);
            const timer = { callback, cleared: false };
            queueMicrotask(() => { if (!timer.cleared) callback(); });
            return timer;
        },
        clearTimer(timer) { timer.cleared = true; },
    });
    return { worker, calls, stats, scheduled };
}

test('candidate is enriched and progress state is rendered', async () => {
    const harness = makeWorker({ candidates: [{ scryfall_id: '12345678-abc' }] });
    await harness.worker.run();
    assert.ok(harness.calls.some(([type, id]) => type === 'enrich' && id === '12345678-abc'));
    assert.equal(harness.stats.enrichmentState, 'Enriching 12345678...');
    assert.deepEqual(harness.scheduled, [1000]);
});

test('manual request skips the regular trickle delay', async () => {
    const harness = makeWorker({ candidates: [{ scryfall_id: 'abcdef12-abc' }] });
    harness.worker.request();
    await harness.worker.run();
    assert.deepEqual(harness.scheduled, []);
    assert.ok(harness.calls.some(([type]) => type === 'enrich'));
});

test('request during idle backoff wakes the worker without waiting for the timer', async () => {
    const scheduled = [];
    let resolveIdle;
    const idleStarted = new Promise((resolve) => { resolveIdle = resolve; });
    let queries = 0;
    const db = { prepare: () => ({ get: () => { queries++; return null; } }) };
    const worker = createEnrichmentWorker({
        getDb: () => db,
        isStopping: () => queries >= 2,
        enrichCard: async () => {},
        stats: {},
        updateUI: () => {},
        log: () => {},
        trickleIntervalMs: 1000,
        idleStepMs: 30000,
        setTimer(callback, ms) {
            scheduled.push(ms);
            const timer = { callback, cleared: false };
            if (ms === 1000 || ms === 60000) queueMicrotask(() => { if (!timer.cleared) callback(); });
            if (ms === 30000) resolveIdle();
            return timer;
        },
        clearTimer(timer) { timer.cleared = true; },
    });
    const running = worker.run();
    await idleStarted;
    worker.request();
    await running;
    assert.deepEqual(scheduled, [1000, 30000, 60000]);
    assert.equal(queries, 2);
});

test('image request wakes only for cards without synchronized Scryfall data', async () => {
    const harness = makeWorker({ candidates: [{ scryfall_id: 'feedbeef-abc' }] });
    harness.worker.queueIfMissing('feedbeef-abc');
    await harness.worker.run();
    assert.equal(harness.scheduled.length, 0);
    assert.ok(harness.calls.some(([type, , id]) => type === 'query' && id === 'feedbeef-abc'));
    assert.ok(harness.calls.some(([type]) => type === 'enrich'));
});

test('candidate query errors are logged and the loop backs off instead of terminating', async () => {
    const harness = makeWorker({ queryError: new Error('database busy') });
    await harness.worker.run();
    assert.equal(harness.stats.enrichmentState, 'Fully caught up');
    assert.ok(harness.calls.some(([type, tag]) => type === 'log' && tag === 'ENRICH_WORKER_ERR'));
    assert.deepEqual(harness.scheduled, [1000, 250]);
});