'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { assertCompleteArchive, createScryfallBulkJobs } = require('../lib/scryfall-imports');
const { SCRYFALL_BIND_COLUMNS } = require('../lib/card-mapping');

const CARD_ID = '00000000-0000-4000-8000-000000000001';

function writeGzipFixture(t, input) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-scryfall-import-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const filePath = path.join(directory, 'fixture.jsonl.gz');
    fs.writeFileSync(filePath, Buffer.isBuffer(input) ? input : zlib.gzipSync(input));
    return filePath;
}

function fakeDatabase() {
    const inserts = [];
    const executions = [];
    const rulingIds = new Set();
    const db = {
        inserts,
        executions,
        prepare(sql) {
            return {
                run(row) {
                    if (Array.isArray(row) && sql.includes('INSERT INTO cards')) {
                        row = Object.fromEntries(SCRYFALL_BIND_COLUMNS.map((column, i) => [column, row[i]]));
                    }
                    inserts.push({ sql, row });
                    if (!sql.includes('INSERT INTO rulings')) return { changes: 1 };
                    if (rulingIds.has(row.id)) return { changes: 0 };
                    rulingIds.add(row.id);
                    return { changes: 1 };
                },
            };
        },
        transaction(callback) { return (...args) => callback(...args); },
        exec(sql) { executions.push(sql); },
    };
    return db;
}

function createJobs(db, overrides = {}) {
    const tagWrites = [];
    const logs = [];
    let countUpdates = 0;
    const jobs = createScryfallBulkJobs({
        getDb: () => db,
        upsertCardTags: (...args) => tagWrites.push(args),
        log: (...args) => logs.push(args),
        updateCounts: () => { countUpdates++; },
        cardBatchSize: 1,
        rulingsBatchSize: 10,
        tagBatchSize: 10,
        ...overrides,
    });
    return { jobs, tagWrites, logs, getCountUpdates: () => countUpdates };
}

test('Scryfall card bulk maps valid records, derives metadata tags, and skips invalid IDs', async (t) => {
    const input = [
        JSON.stringify({ id: CARD_ID, name: 'Test Card', keywords: ['Flying'], set_type: 'core' }),
        JSON.stringify({ id: 'bad-id', name: 'Invalid Card' }),
    ].join('\n');
    const filePath = writeGzipFixture(t, input);
    const db = fakeDatabase();
    const { jobs, tagWrites, logs, getCountUpdates } = createJobs(db);

    await jobs[0].ingest(filePath);

    const cardRows = db.inserts.filter(({ sql }) => sql.includes('INSERT INTO cards'));
    assert.equal(cardRows.length, 1);
    assert.equal(cardRows[0].row.scryfall_id, CARD_ID);
    assert.equal(cardRows[0].row.scryfall_data, input.split('\n')[0]);
    assert.deepEqual(tagWrites, [[CARD_ID, ['keyword:flying', 'settype:core'], 'metadata']]);
    assert.equal(getCountUpdates(), 2);
    assert.ok(logs.some(([tag, message]) => tag === 'SCRYFALL' && /Processed 2, skipped 1/.test(message)));
});

test('Scryfall rulings import keeps deterministic IDs and ignores replay duplicates', async (t) => {
    const ruling = {
        oracle_id: 'oracle-1',
        published_at: '2026-12-13',
        source: 'WOTC',
        comment: 'A ruling.',
    };
    const filePath = writeGzipFixture(t, `${JSON.stringify(ruling)}\n${JSON.stringify(ruling)}\n`);
    const db = fakeDatabase();
    const { jobs, logs } = createJobs(db);

    await jobs[1].ingest(filePath);

    const rulingRows = db.inserts.filter(({ sql }) => sql.includes('INSERT INTO rulings'));
    assert.equal(rulingRows.length, 2);
    assert.equal(rulingRows[0].row.id, rulingRows[1].row.id);
    assert.equal(rulingRows[0].row.comment, 'A ruling.');
    assert.ok(logs.some(([tag, message]) => tag === 'RULINGS' && /Processed 2, malformed 0/.test(message)));
});

test('Scryfall tag snapshots populate a staging table before one replacement transaction', async (t) => {
    const tagObject = {
        id: 'tag-1',
        slug: 'burn',
        label: 'Burn',
        taggings: [{ oracle_id: 'oracle-1' }, { oracle_id: 'oracle-2' }],
    };
    const filePath = writeGzipFixture(t, `${JSON.stringify(tagObject)}\n`);
    const db = fakeDatabase();
    const { jobs, logs } = createJobs(db);

    await jobs[2].ingest(filePath);

    const staged = db.inserts.filter(({ sql }) => sql.includes('_mtgdb_oracle_tags_stage'));
    assert.deepEqual(staged.map(({ row }) => row.link), ['oracle-1', 'oracle-2']);
    const publishIndex = db.executions.findIndex((sql) => sql.includes('INSERT INTO oracle_tags'));
    const deleteIndex = db.executions.findIndex((sql) => sql.includes('DELETE FROM oracle_tags'));
    assert.ok(deleteIndex >= 0 && publishIndex > deleteIndex);
    assert.ok(db.executions.some((sql) => sql.includes('DROP TABLE _mtgdb_oracle_tags_stage')));
    assert.ok(logs.some(([tag, message]) => tag === 'TAGS' && /1 tag objects processed/.test(message)));
});

test('truncated bulk archives fail and leave the active tag snapshot untouched', async (t) => {
    const filePath = writeGzipFixture(t, Buffer.from('not a gzip stream'));
    const db = fakeDatabase();
    const { jobs } = createJobs(db);

    await assert.rejects(jobs[0].ingest(filePath), /Scryfall default_cards import incomplete: truncated gzip stream/);
    await assert.rejects(jobs[1].ingest(filePath), /Scryfall rulings import incomplete: truncated gzip stream/);
    await assert.rejects(jobs[2].ingest(filePath), /Scryfall oracle_tags import incomplete: truncated gzip stream/);
    await assert.rejects(jobs[3].ingest(filePath), /Scryfall art_tags import incomplete: truncated gzip stream/);
    assert.ok(!db.executions.some((sql) => /DELETE FROM (oracle_tags|illustration_tags)/.test(sql)));
    assert.ok(db.executions.some((sql) => sql.includes('DROP TABLE IF EXISTS _mtgdb_oracle_tags_stage')));
});

test('bulk archive completion rejects write callback errors while allowing counted malformed lines', () => {
    assert.doesNotThrow(() => assertCompleteArchive({ truncated: false, callbackErrors: 0, malformed: 2 }, 'Scryfall test'));
    assert.throws(
        () => assertCompleteArchive({ truncated: false, callbackErrors: 1, malformed: 0 }, 'Scryfall test'),
        /Scryfall test import incomplete: 1 record callback error/,
    );
});

test('malformed tag snapshots never replace the active tags', async (t) => {
    const valid = JSON.stringify({ id: 'tag-1', slug: 'burn', label: 'Burn', taggings: [{ oracle_id: 'oracle-1', illustration_id: 'art-1' }] });
    const filePath = writeGzipFixture(t, valid + '\n{broken json}\n');
    const db = fakeDatabase();
    const { jobs } = createJobs(db);

    await assert.rejects(jobs[2].ingest(filePath), /oracle_tags import incomplete: 1 malformed line/);
    await assert.rejects(jobs[3].ingest(filePath), /art_tags import incomplete: 1 malformed line/);
    assert.ok(!db.executions.some((sql) => /DELETE FROM (oracle_tags|illustration_tags)/.test(sql)));
    assert.ok(db.executions.some((sql) => sql.includes('DROP TABLE IF EXISTS _mtgdb_oracle_tags_stage')));
    assert.ok(db.executions.some((sql) => sql.includes('DROP TABLE IF EXISTS _mtgdb_illustration_tags_stage')));
});
