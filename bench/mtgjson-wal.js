'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { SCHEMA_SQL, DB_PRAGMAS, FTS_TRIGGERS_SQL } = require('../lib/schema');
const { ensureSearchRevision } = require('../lib/search-revision');
const { mapMtgjsonCardToRow, mapScryfallCardToRow, UPSERT_FROM_SCRYFALL_SQL } = require('../lib/card-mapping');
const { createMtgjsonBatchRun } = require('../lib/mtgjson-batch-run');
const { streamMtgjsonCards } = require('../lib/mtgjson-stream');
const { streamJsonlGz } = require('../lib/json-streams');
const { UUID_RE } = require('../lib/card-utils');
const { applyBenchmarkPageSize } = require('./sqlite-page-size');
const { deferBulkWalCheckpoints } = require('../lib/bulk-wal');
process.env.MTG_BENCH_PAGE_SIZE ||= '16384';

async function sample(source, scryfall, limit, stride) {
    const cards = [];
    let eligible = 0;
    const counts = await streamMtgjsonCards(source, card => {
        const id = card?.identifiers?.scryfallId;
        if (id && UUID_RE.test(id) && eligible++ % stride === 0 && cards.length < limit) cards.push(card);
    }, { gunzip: source.endsWith('.gz') });
    assert.equal(counts.errors, 0);
    assert.ok(cards.length);
    const ids = new Set(cards.map(card => card.identifiers.scryfallId));
    const base = new Map();
    const sf = await streamJsonlGz(scryfall, (card, _stream, raw) => {
        if (ids.has(card.id)) base.set(card.id, mapScryfallCardToRow(card, 'benchmark', raw));
    });
    assert.equal(sf.callbackErrors + sf.malformed, 0);
    return { rows: cards.map(card => mapMtgjsonCardToRow(card, 'benchmark')), base };
}

function run({ rows, base }, deferred) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-wal-bench-'));
    const file = path.join(dir, 'cards.db');
    const db = new Database(file);
    try {
        applyBenchmarkPageSize(db);
        for (const pragma of DB_PRAGMAS) db.pragma(pragma);
        db.exec(SCHEMA_SQL);
        ensureSearchRevision(db);
        db.exec("CREATE VIRTUAL TABLE cards_fts USING fts5(name, type_line, oracle_text, flavor_text, content='cards', content_rowid='rowid')");
        db.exec(FTS_TRIGGERS_SQL);
        const seed = db.prepare(UPSERT_FROM_SCRYFALL_SQL);
        db.transaction(() => { for (const row of base.values()) seed.run(row); })();
        db.pragma('wal_checkpoint(TRUNCATE)');
        const finishWal = deferred ? deferBulkWalCheckpoints(db) : () => db.pragma('wal_checkpoint(TRUNCATE)');
        const batch = createMtgjsonBatchRun(db);
        const tx = db.transaction((start, end) => {
            for (let i = start; i < end; i += 32) batch(rows.slice(i, Math.min(i + 32, end)));
        });
        function write() {
            const start = performance.now();
            for (let i = 0; i < rows.length; i += 2496) tx(i, Math.min(i + 2496, rows.length));
            return performance.now() - start;
        }
        const firstMs = write();
        const walFile = file + '-wal';
        const walBytes = fs.existsSync(walFile) ? fs.statSync(walFile).size : 0;
        const checkpointStart = performance.now();
        finishWal();
        const checkpointMs = performance.now() - checkpointStart;
        const bytes = fs.statSync(file).size;
        const hash = crypto.createHash('sha256');
        for (const row of db.prepare('SELECT * FROM cards ORDER BY scryfall_id').iterate()) hash.update(JSON.stringify(row));
        db.exec("INSERT INTO cards_fts(cards_fts, rank) VALUES ('integrity-check', 1)");
        return { writeUs: +(firstMs * 1000 / rows.length).toFixed(2), checkpointMs: +checkpointMs.toFixed(2),
            totalUs: +((firstMs + checkpointMs) * 1000 / rows.length).toFixed(2), walBytes, bytes, digest: hash.digest('hex') };
    } finally {
        db.close();
        const target = fs.realpathSync(dir), root = fs.realpathSync(os.tmpdir());
        if (path.dirname(target).toLowerCase() !== root.toLowerCase() || !path.basename(target).startsWith('mtgdb-wal-bench-')) throw Error('Unexpected temporary directory');
        fs.rmSync(target, { recursive: true, force: true });
    }
}

async function main() {
    const [source, scryfall, size = '8000', step = '10'] = process.argv.slice(2);
    const limit = Number(size), stride = Number(step);
    if (!source || !scryfall || ![limit, stride].every(n => Number.isSafeInteger(n) && n > 0)) {
        throw Error('Usage: node bench/mtgjson-wal.js <AllPrintings.json.gz> <default-cards.jsonl.gz> [sample] [stride]');
    }
    const data = await sample(source, scryfall, limit, stride);
    const results = { automatic: [], deferred: [] };
    for (let i = 0; i < 3; i++) {
        for (const deferred of i % 2 ? [true, false] : [false, true]) {
            results[deferred ? 'deferred' : 'automatic'].push(run(data, deferred));
        }
    }
    assert.equal(new Set(Object.values(results).flat().map(r => r.digest)).size, 1);
    console.log(JSON.stringify({ cards: data.rows.length, matched: data.base.size, results }, null, 2));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
