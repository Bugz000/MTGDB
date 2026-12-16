'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMtgjsonImporter } = require('../lib/mtgjson-import');
const { MTGJSON_BATCH_SIZE } = require('../lib/config');

const CARD_ID = '00000000-0000-4000-8000-000000000001';

function writeFixture(t, value) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-mtgjson-import-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const filePath = path.join(directory, 'AllPrintings.json');
    fs.writeFileSync(filePath, JSON.stringify(value));
    return filePath;
}

function fakeDatabase({ failOnceFor = null } = {}) {
    let failed = false;
    let transactionCount = 0;
    const rows = [];
    const ids = new Set();
    return {
        rows,
        ids,
        get transactionCount() { return transactionCount; },
        prepare(sql) {
            const run = (row) => {
                if (!failed && row.name === failOnceFor) { failed = true; throw new Error('simulated write failure'); }
                rows.push(row);
                ids.add(row.scryfall_id);
                return { changes: 1 };
            };
            if (!sql.includes('RETURNING scryfall_id')) return { run };
            const columns = sql.slice(sql.indexOf('INSERT INTO cards (') + 19, sql.indexOf(')')).split(',').map(c => c.trim());
            return { all(values) {
                const result = [];
                for (let i = 0; i < values.length; i += columns.length) {
                    const row = Object.fromEntries(columns.map((c, j) => [c, values[i + j]]));
                    run(row); result.push({ scryfall_id: row.scryfall_id });
                }
                return result;
            } };
        },
        transaction(callback) { return (...args) => { transactionCount++; return callback(...args); }; },
    };
}

function createImporter(db, { batchSize = 1 } = {}) {
    const logs = [];
    let countUpdates = 0;
    const ingest = createMtgjsonImporter({
        getDb: () => db,
        log: (...args) => logs.push(args),
        updateCounts: () => { countUpdates++; },
        batchSize,
    });
    return { ingest, logs, getCountUpdates: () => countUpdates };
}

test('MTGJSON importer maps valid cards, skips missing UUIDs, and refreshes counts after batches', async (t) => {
    const filePath = writeFixture(t, {
        data: [{ cards: [
            { identifiers: { scryfallId: CARD_ID }, uuid: 'mtgjson-1', name: 'Card One' },
            { identifiers: { scryfallId: 'invalid' }, uuid: 'mtgjson-2', name: 'Bad ID' },
            { name: 'No identifiers' },
        ] }],
    });
    const db = fakeDatabase();
    const { ingest, logs, getCountUpdates } = createImporter(db);

    const result = await ingest(filePath, 'sync-1');

    assert.deepEqual(result, { ingested: 1, skipped: 2, malformed: 0 });
    assert.equal(db.rows.length, 1);
    assert.equal(db.rows[0].scryfall_id, CARD_ID);
    assert.equal(db.rows[0].mtgjson_uuid, 'mtgjson-1');
    assert.equal(db.rows[0].source_sync_id, 'sync-1');
    assert.equal(getCountUpdates(), 2);
    assert.ok(logs.some(([tag, message]) => tag === 'MTGJSON' && /Ingested 1, skipped 2/.test(message)));
});

test("MTGJSON importer uses the configured default transaction size", async (t) => {
    const cards = Array.from({ length: MTGJSON_BATCH_SIZE + 1 }, (_, index) => ({
        identifiers: { scryfallId: "00000000-0000-4000-8000-" + String(index + 1).padStart(12, "0") },
        uuid: 'mtgjson-' + (index + 1),
        name: 'Card ' + (index + 1),
    }));
    const filePath = writeFixture(t, { data: [{ cards }] });
    const db = fakeDatabase();
    const ingest = createMtgjsonImporter({ getDb: () => db, log() {}, updateCounts() {} });

    const result = await ingest(filePath, 'sync-default-batch');

    assert.deepEqual(result, { ingested: cards.length, skipped: 0, malformed: 0 });
    assert.equal(db.rows.length, cards.length);
    assert.equal(db.transactionCount, 2);
});

test('replaying the same MTGJSON archive repeats stable UPSERT keys without growing the card set', async (t) => {
    const filePath = writeFixture(t, {
        data: [{ cards: [
            { identifiers: { scryfallId: CARD_ID }, uuid: 'mtgjson-1', name: 'Card One' },
            { identifiers: { scryfallId: '00000000-0000-4000-8000-000000000002' }, uuid: 'mtgjson-2', name: 'Card Two' },
        ] }],
    });
    const db = fakeDatabase();
    const { ingest } = createImporter(db, { batchSize: 2 });

    const first = await ingest(filePath, 'sync-1');
    const replay = await ingest(filePath, 'sync-2');

    assert.deepEqual(first, { ingested: 2, skipped: 0, malformed: 0 });
    assert.deepEqual(replay, first);
    assert.equal(db.rows.length, 4);
    assert.equal(db.ids.size, 2);
    assert.deepEqual([...db.ids].sort(), [CARD_ID, '00000000-0000-4000-8000-000000000002']);
});

test('MTGJSON importer propagates archive read failures so the sync state cannot advance', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-mtgjson-missing-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const db = fakeDatabase();
    const { ingest } = createImporter(db);

    await assert.rejects(ingest(path.join(directory, 'missing.json'), 'sync-1'), /ENOENT/);
    assert.equal(db.rows.length, 0);
});

test('MTGJSON write callback failures prevent sync completion and replay fills remaining rows', async (t) => {
    const filePath = writeFixture(t, {
        data: [{ cards: [
            { identifiers: { scryfallId: CARD_ID }, uuid: 'mtgjson-1', name: 'Card One' },
            { identifiers: { scryfallId: '00000000-0000-4000-8000-000000000002' }, uuid: 'mtgjson-2', name: 'Card Two' },
        ] }],
    });
    const db = fakeDatabase({ failOnceFor: 'Card One' });
    const { ingest } = createImporter(db, { batchSize: 1 });

    await assert.rejects(ingest(filePath, 'sync-1'), /MTGJSON import incomplete: 1 record processing error/);
    assert.equal(db.ids.size, 1);
    const replay = await ingest(filePath, 'sync-2');
    assert.deepEqual(replay, { ingested: 2, skipped: 0, malformed: 0 });
    assert.equal(db.ids.size, 2);
});
test('MTGJSON restores the WAL policy when the source fails', async () => {
    const db = fakeDatabase();
    const calls = [];
    db.pragma = (sql, options) => {
        calls.push(sql);
        if (options?.simple) return ({ journal_mode: 'wal', page_size: 16384, wal_autocheckpoint: 1000, busy_timeout: 15000 })[sql];
        if (sql === 'wal_checkpoint(PASSIVE)') return [{ busy: 1, log: 10, checkpointed: 5 }];
    };
    const ingest = createMtgjsonImporter({ getDb: () => db, log() {}, updateCounts() {},
        streamJson: async () => { throw Error('source failed'); } });
    await assert.rejects(ingest('unused', 'sync'), /source failed/);
    assert.ok(calls.includes('wal_autocheckpoint = 16384'));
    assert.ok(calls.includes('wal_autocheckpoint = 1000'));
    assert.ok(!calls.includes('wal_checkpoint(TRUNCATE)'));
});
