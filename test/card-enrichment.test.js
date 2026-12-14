'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCardEnricher } = require('../backend/card-enrichment');

const CARD_ID = '00000000-0000-4000-8000-000000000001';
const CARD = { id: CARD_ID, name: 'Test Card', keywords: ['Flying'], set_type: 'core' };

function fakeDatabase({ failCardWrite = false } = {}) {
    const writes = [];
    return {
        writes,
        prepare(sql) {
            return {
                run(...args) {
                    if (failCardWrite && sql.includes('INSERT INTO cards')) throw new Error('database unavailable');
                    writes.push({ sql, args });
                    return { changes: 1 };
                },
            };
        },
    };
}

function createEnricher({ db = fakeDatabase(), fetchCard = async () => CARD } = {}) {
    const tagWrites = [];
    const logs = [];
    let lockCalls = 0;
    let enriched = 0;
    let countUpdates = 0;
    const enrich = createCardEnricher({
        fetchCard,
        getDb: () => db,
        async withWriteLock(task) { lockCalls++; return task(); },
        upsertCardTags: (...args) => tagWrites.push(args),
        onEnriched: () => { enriched++; },
        updateCounts: () => { countUpdates++; },
        log: (...args) => logs.push(args),
    });
    return { db, enrich, tagWrites, logs, get lockCalls() { return lockCalls; }, get enriched() { return enriched; }, get countUpdates() { return countUpdates; } };
}

test('successful Scryfall enrichment can replay as a stable card UPSERT with metadata tags', async () => {
    const state = createEnricher();

    assert.equal(await state.enrich(CARD_ID), true);
    assert.equal(await state.enrich(CARD_ID), true);

    assert.equal(state.db.writes.length, 2);
    assert.equal(state.db.writes[0].args[0].scryfall_id, CARD_ID);
    assert.equal(state.db.writes[1].args[0].scryfall_id, CARD_ID);
    assert.deepEqual(state.tagWrites, [
        [CARD_ID, ['keyword:flying', 'settype:core'], 'metadata'],
        [CARD_ID, ['keyword:flying', 'settype:core'], 'metadata'],
    ]);
    assert.equal(state.lockCalls, 2);
    assert.equal(state.enriched, 2);
    assert.equal(state.countUpdates, 2);
});

test('missing Scryfall cards receive the checked-absent sentinel without a successful-enrichment count', async () => {
    const state = createEnricher({ fetchCard: async () => null });

    assert.equal(await state.enrich(CARD_ID), false);

    assert.equal(state.db.writes.length, 1);
    assert.match(state.db.writes[0].sql, /UPDATE cards SET scryfall_synced_at = \?/);
    assert.deepEqual(state.db.writes[0].args, [-1, CARD_ID]);
    assert.equal(state.enriched, 0);
    assert.equal(state.countUpdates, 0);
});

test('Scryfall fetch failures are reported and do not write card state', async () => {
    const state = createEnricher({ fetchCard: async () => { throw new Error('HTTP 503'); } });

    assert.equal(await state.enrich(CARD_ID), false);

    assert.equal(state.db.writes.length, 0);
    assert.deepEqual(state.logs, [['ENRICH_ERR', `Failed to enrich ${CARD_ID}: HTTP 503`]]);
    assert.equal(state.lockCalls, 0);
});

test('Scryfall database failures stay retryable and do not advance enrichment counters', async () => {
    const state = createEnricher({ db: fakeDatabase({ failCardWrite: true }) });

    assert.equal(await state.enrich(CARD_ID), false);

    assert.equal(state.db.writes.length, 0);
    assert.equal(state.enriched, 0);
    assert.equal(state.countUpdates, 0);
    assert.match(state.logs[0][1], /database unavailable/);
});
