const { applyBenchmarkPageSize } = require('./sqlite-page-size');
const { ensureSearchRevision } = require('../lib/search-revision');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const Database = require('better-sqlite3');
const crypto = require('node:crypto');
const { DB_PRAGMAS, SCHEMA_SQL, FTS_TRIGGERS_SQL } = require('../lib/schema');
const { streamJsonlGz } = require('../lib/json-streams');
const { streamMtgjsonCards } = require('../lib/mtgjson-stream');
const { createMtgjsonBatchRun } = require('../lib/mtgjson-batch-run');
const { UUID_RE } = require('../lib/card-utils');
const { safeStringifyBounded } = require('../lib/safe-json');
const { mapMtgjsonCardToRow, mapScryfallCardToRow, UPSERT_FROM_MTGJSON_SQL, GUARDED_UPSERT_FROM_MTGJSON_SQL, UPSERT_FROM_SCRYFALL_SQL } = require('../lib/card-mapping');
const { MTGJSON_BATCH_SIZE } = require('../lib/config');

const [source, scryfall, size = '8000', step = '10', repeats = '3'] = process.argv.slice(2);
const limit = Number(size), stride = Number(step), runs = Number(repeats);
if (!source || !scryfall || ![limit, stride, runs].every(n => Number.isSafeInteger(n) && n > 0) || runs > 10) {
    throw new Error('Usage: node bench/mtgjson-lifecycle.js <AllPrintings.json.gz> <default-cards.jsonl.gz> [sample] [stride] [runs]');
}
function timed(fn) {
    const start = performance.now();
    const value = fn();
    return { value, ms: performance.now() - start };
}
function metric(ms, n) {
    return { ms: +ms.toFixed(2), microsecondsPerCard: +(ms * 1000 / n).toFixed(2) };
}
function median(values) { return values.slice().sort((a,b) => a-b)[Math.floor(values.length / 2)]; }
function cleanup(dir) {
    const target = fs.realpathSync(dir), root = fs.realpathSync(os.tmpdir());
    if (path.dirname(target).toLowerCase() !== root.toLowerCase() || !path.basename(target).startsWith('mtgdb-mtgjson-lifecycle-')) {
        throw new Error('Unexpected temporary directory');
    }
    fs.rmSync(target, { recursive: true, force: true });
}
function write(rows, base, mode) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-mtgjson-lifecycle-'));
    const db = new Database(path.join(dir, 'cards.db'));
    try {
        applyBenchmarkPageSize(db);
        for (const pragma of DB_PRAGMAS) db.pragma(pragma);
        db.exec(SCHEMA_SQL);
        ensureSearchRevision(db);
        db.exec("CREATE VIRTUAL TABLE cards_fts USING fts5(name, type_line, oracle_text, flavor_text, content='cards', content_rowid='rowid')");
        db.exec(FTS_TRIGGERS_SQL);
        const seed = db.prepare(UPSERT_FROM_SCRYFALL_SQL);
        db.transaction(() => { for (const row of base.values()) seed.run(row); })();
        const upsert = db.prepare(UPSERT_FROM_MTGJSON_SQL);
        const narrow = mode === 'guarded' ? db.prepare(GUARDED_UPSERT_FROM_MTGJSON_SQL) : null;
        const batchRun = mode === 'batch32' ? createMtgjsonBatchRun(db) : null;
        let fallbacks = 0;
        const batch = db.transaction((start, end) => {
            if (batchRun) { fallbacks += batchRun(rows.slice(start, end)); return; }
            for (let i = start; i < end; i++) {
                if (!narrow || !narrow.run(rows[i]).changes) { upsert.run(rows[i]); if (narrow) fallbacks++; }
            }
        });
        const writeMs = timed(() => {
            for (let i = 0; i < rows.length; i += MTGJSON_BATCH_SIZE) batch(i, Math.min(i + MTGJSON_BATCH_SIZE, rows.length));
        }).ms;
        const checkpointMs = timed(() => db.pragma('wal_checkpoint(TRUNCATE)')).ms;
        const count = db.prepare('SELECT count(*) n FROM cards').get().n;
        db.exec("INSERT INTO cards_fts(cards_fts, rank) VALUES ('integrity-check', 1)");
        const digest = crypto.createHash('sha256');
        for (const row of db.prepare('SELECT * FROM cards ORDER BY scryfall_id').iterate()) digest.update(JSON.stringify(row));
        return { writeMs, checkpointMs, count, fallbacks, digest: digest.digest('hex') };
    } finally { db.close(); cleanup(dir); }
}
async function collect() {
    const cards = [];
    let eligible = 0;
    const start = performance.now();
    const counts = await streamMtgjsonCards(source, card => {
        const id = card && card.identifiers && card.identifiers.scryfallId;
        if (id && UUID_RE.test(id) && eligible++ % stride === 0 && cards.length < limit) cards.push(card);
    }, { gunzip: source.toLowerCase().endsWith('.gz') });
    const inputMs = performance.now() - start;
    assert.equal(counts.errors, 0);
    assert.ok(cards.length);
    const ids = new Set(cards.map(c => c.identifiers.scryfallId));
    const base = new Map();
    const scryfallStart = performance.now();
    const sf = await streamJsonlGz(scryfall, (card, _stream, raw) => {
        if (ids.has(card.id)) base.set(card.id, mapScryfallCardToRow(card, 'benchmark', raw));
    });
    assert.equal(sf.callbackErrors + sf.malformed, 0);
    const baseMs = performance.now() - scryfallStart;
    const result = { cards, base, counts, eligible, inputMs, baseMs, sfProcessed: sf.processed };
    return result;
}
async function main() {
    const { cards, base, counts, eligible, inputMs, baseMs, sfProcessed } = await collect();
    const mapping = timed(() => cards.map(card => mapMtgjsonCardToRow(card, 'benchmark')));
    const raw = timed(() => cards.map(card => safeStringifyBounded(card, 48 * 1024)));
    assert.deepEqual(raw.value, mapping.value.map(row => row.mtgjson_data));
    const modes = ['full', 'guarded', 'batch32'];
    const results = Object.fromEntries(modes.map(mode => [mode, []]));
    for (let i = 0; i < runs; i++) {
        for (const mode of i % 2 ? modes.slice().reverse() : modes) results[mode].push(write(mapping.value, base, mode));
    }
    const digests = new Set(Object.values(results).flat().map(result => result.digest));
    assert.equal(digests.size, 1, 'All write strategies must produce identical card rows');
    const summarize = mode => ({
        write: metric(median(results[mode].map(x => x.writeMs)), cards.length),
        checkpoint: metric(median(results[mode].map(x => x.checkpointMs)), cards.length),
        writeSamplesMs: results[mode].map(x => +x.writeMs.toFixed(2)),
        finalCount: results[mode][0].count, fallbacks: results[mode][0].fallbacks,
    });
    console.log(JSON.stringify({
        benchmark: 'MTGJSON lifecycle', node: process.version, batchSize: MTGJSON_BATCH_SIZE, scanned: counts.scanned, eligible,
        sampled: cards.length, stride, runs, matchedScryfall: base.size,
        inputReadGunzipNativeJson: metric(inputMs, counts.scanned),
        scryfallSeedPreparation: metric(baseMs, sfProcessed),
        mapping: metric(mapping.ms, cards.length), boundedRawSerialization: metric(raw.ms, cards.length),
        strategies: Object.fromEntries(modes.map(mode => [mode, summarize(mode)])),
        notes: 'Input includes streaming and native JSON parsing. Samples are valid Scryfall IDs. Writes use real Scryfall rows where matched, and insert otherwise. Seed preparation is excluded. All strategies maintain FTS. Guarded updates fall back when indexed fields differ. Batch32 uses the production multi-row writer.',
    }, null, 2));
}
main().catch(e => { console.error(e.stack); process.exitCode = 1; });
