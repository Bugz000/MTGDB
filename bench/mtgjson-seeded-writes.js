'use strict';

// Compare write ordering on a full Scryfall-sized database. All files are temporary.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { DB_PRAGMAS, SCHEMA_SQL } = require('../lib/schema');
const { ensureSearchRevision } = require('../lib/search-revision');
const { beginInitialCardBuild, finishInitialCardBuild } = require('../lib/initial-card-indexes');
const { deferBulkWalCheckpoints } = require('../lib/bulk-wal');
const { streamJsonlGz } = require('../lib/json-streams');
const { streamMtgjsonCards } = require('../lib/mtgjson-stream');
const { mapScryfallCardToRow, mapMtgjsonCardToRow } = require('../lib/card-mapping');
const { createScryfallBatchRun } = require('../lib/scryfall-batch-run');
const { createMtgjsonBatchRun } = require('../lib/mtgjson-batch-run');
const { UUID_RE } = require('../lib/card-utils');

const [mtgjson, scryfall, size = '8000', step = '10', repeats = '3', rowGroups = '32'] = process.argv.slice(2);
const limit = Number(size), stride = Number(step), runs = Number(repeats);
const groupSizes = rowGroups.split(',').map(Number);
if (!mtgjson || !scryfall || ![limit, stride, runs].every(n => Number.isSafeInteger(n) && n > 0) || runs > 10 || !groupSizes.length || !groupSizes.every(n => Number.isSafeInteger(n) && n > 0) || new Set(groupSizes).size !== groupSizes.length) {
    throw Error('Usage: node bench/mtgjson-seeded-writes.js <AllPrintings.json.gz> <default-cards.jsonl.gz> [sample] [stride] [runs] [groupRows,...]');
}
const pageSize = Number(process.env.MTG_BENCH_PAGE_SIZE || 16384);
if (![4096, 8192, 16384, 32768].includes(pageSize)) throw Error('Invalid page size');

function open(file, fresh = false) {
    const db = new Database(file);
    if (fresh) db.pragma('page_size = ' + pageSize);
    for (const pragma of DB_PRAGMAS) db.pragma(pragma);
    return db;
}
async function seed(file) {
    const db = open(file, true);
    try {
        db.exec(SCHEMA_SQL);
        ensureSearchRevision(db);
        db.exec("CREATE VIRTUAL TABLE cards_fts USING fts5(name,type_line,oracle_text,flavor_text,content='cards',content_rowid='rowid')");
        assert.ok(beginInitialCardBuild(db));
        const finish = deferBulkWalCheckpoints(db);
        const insert = db.transaction(createScryfallBatchRun(db));
        let pending = [], count = 0;
        const result = await streamJsonlGz(scryfall, (card, _stream, raw) => {
            if (!card?.id || !UUID_RE.test(card.id)) return;
            pending.push({ row: mapScryfallCardToRow(card, 'seed', raw) });
            count++;
            if (pending.length === 2496) { insert(pending); pending = []; }
        });
        if (pending.length) insert(pending);
        assert.equal(result.callbackErrors + result.malformed, 0);
        assert.equal(result.truncated, false);
        finishInitialCardBuild(db);
        finish();
        db.pragma('wal_checkpoint(TRUNCATE)');
        return count;
    } finally { db.close(); }
}
async function collect() {
    const cards = [];
    let eligible = 0;
    const result = await streamMtgjsonCards(mtgjson, card => {
        const id = card?.identifiers?.scryfallId;
        if (id && UUID_RE.test(id) && eligible++ % stride === 0 && cards.length < limit) cards.push(card);
    });
    assert.equal(result.errors, 0);
    assert.ok(cards.length);
    return cards;
}
function write(seedFile, file, rows, sorted, groupRows) {
    fs.copyFileSync(seedFile, file);
    const db = open(file);
    try {
        const tx = db.transaction(createMtgjsonBatchRun(db, groupRows));
        const finish = deferBulkWalCheckpoints(db);
        const start = performance.now();
        let fallbacks = 0;
        for (let i = 0; i < rows.length; i += 2496) {
            const group = rows.slice(i, i + 2496);
            if (sorted) group.sort((a, b) => a.scryfall_id < b.scryfall_id ? -1 : a.scryfall_id > b.scryfall_id ? 1 : 0);
            fallbacks += tx(group);
        }
        const writeMs = performance.now() - start, checkpointStart = performance.now();
        finish();
        db.pragma('wal_checkpoint(TRUNCATE)');
        const checkpointMs = performance.now() - checkpointStart;
        const get = db.prepare('SELECT * FROM cards WHERE scryfall_id = ?');
        const hash = crypto.createHash('sha256');
        for (const row of rows) hash.update(JSON.stringify(get.get(row.scryfall_id)));
        db.exec("INSERT INTO cards_fts(cards_fts,rank) VALUES ('integrity-check',1)");
        return { groupRows, writeMs: +writeMs.toFixed(2), checkpointMs: +checkpointMs.toFixed(2),
            totalUsPerCard: +((writeMs + checkpointMs) * 1000 / rows.length).toFixed(2),
            fallbacks, digest: hash.digest('hex') };
    } finally { db.close(); }
}
async function main() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-seeded-writes-'));
    try {
        const cards = await collect();
        const rows = cards.map(card => mapMtgjsonCardToRow(card, 'bench'));
        const maxGroupSize = Math.floor(999 / Object.keys(rows[0]).length);
        if (groupSizes.some(groupRows => groupRows > maxGroupSize)) throw Error('Requested MTGJSON batch size exceeds portable bind limit');
        const seedFile = path.join(dir, 'seed.db'), file = path.join(dir, 'run.db');
        const seeded = await seed(seedFile);
        const results = Object.fromEntries(groupSizes.map(groupRows => [groupRows, { original: [], sorted: [] }]));
        let digest;
        for (let i = 0; i < runs; i++) for (const groupRows of i % 2 ? groupSizes.slice().reverse() : groupSizes) {
            for (const mode of i % 2 ? ['sorted', 'original'] : ['original', 'sorted']) {
                const result = write(seedFile, file, rows, mode === 'sorted', groupRows);
                if (digest) assert.equal(result.digest, digest);
                digest = result.digest;
                results[groupRows][mode].push(result);
            }
        }
        console.log(JSON.stringify({ benchmark: 'MTGJSON writes on full Scryfall seed', pageSize, seeded, sampled: rows.length, groupSizes, results }, null, 2));
    } finally {
        const target = fs.realpathSync(dir), root = fs.realpathSync(os.tmpdir());
        if (path.dirname(target).toLowerCase() !== root.toLowerCase() || !path.basename(target).startsWith('mtgdb-seeded-writes-')) {
            throw Error('Unexpected temporary directory');
        }
        fs.rmSync(target, { recursive: true, force: true });
    }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
