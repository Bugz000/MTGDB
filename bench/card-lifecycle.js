'use strict';

const { ensureSearchRevision } = require('../lib/search-revision');
const { deferBulkWalCheckpoints } = require('../lib/bulk-wal');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const readline = require('node:readline');
const { performance } = require('node:perf_hooks');
const Database = require('better-sqlite3');
const { applyBenchmarkPageSize } = require('./sqlite-page-size');
const { DB_PRAGMAS, SCHEMA_SQL, FTS_TRIGGERS_SQL } = require('../lib/schema');
const { mapScryfallCardToRow, deriveMetadataTags, UPSERT_FROM_SCRYFALL_SQL } = require('../lib/card-mapping');
const { createCardTagUpserter } = require('../lib/card-tags');
const { createScryfallBatchRun } = require('../lib/scryfall-batch-run');

const source = process.argv[2];
const limit = Number(process.argv[3] || 20000);
const stride = Number(process.argv[4] || 5);
const samples = Number(process.argv[5] || 3);
const tagStatementSize = Number(process.env.MTG_PROFILE_TAG_STATEMENT_SIZE || 256);
if (!Number.isSafeInteger(tagStatementSize) || tagStatementSize < 1 || tagStatementSize > 333) throw new Error('Invalid MTG_PROFILE_TAG_STATEMENT_SIZE');
const sqliteThreads = Number(process.env.MTG_PROFILE_SQLITE_THREADS || 0);
if (!Number.isSafeInteger(sqliteThreads) || sqliteThreads < 0 || sqliteThreads > 8) throw new Error('Invalid MTG_PROFILE_SQLITE_THREADS');
const cardTransactionSize = Number(process.env.MTG_PROFILE_CARD_TRANSACTION_SIZE || 2500);
const tagTableLayout = process.env.MTG_PROFILE_TAG_TABLE || 'rowid';
if (!Number.isSafeInteger(cardTransactionSize) || cardTransactionSize < 1 || cardTransactionSize > 10000) throw new Error('Invalid MTG_PROFILE_CARD_TRANSACTION_SIZE');
if (!['rowid', 'without-rowid'].includes(tagTableLayout)) throw new Error('Invalid MTG_PROFILE_TAG_TABLE');
if (!source || ![limit, stride, samples].every((n) => Number.isSafeInteger(n) && n > 0) || samples > 10) {
    throw new Error('Usage: node bench/card-lifecycle.js <default-cards.jsonl.gz> [sample cards] [stride] [runs]');
}

async function readSample() {
    const start = performance.now();
    const input = fs.createReadStream(source);
    const unzip = zlib.createGunzip();
    const reader = readline.createInterface({ input: input.pipe(unzip), crlfDelay: Infinity });
    const forward = (error) => reader.emit('error', error);
    input.on('error', forward);
    unzip.on('error', forward);
    const lines = [];
    let scanned = 0;
    try {
        for await (const line of reader) {
            if (scanned++ % stride === 0 && line) lines.push(line);
            if (lines.length >= limit) break;
        }
        return { lines, scanned, compressedBytes: input.bytesRead, ms: performance.now() - start };
    } finally {
        reader.close();
        input.destroy();
        unzip.destroy();
    }
}

function timed(fn) {
    const start = performance.now();
    const value = fn();
    return { value, ms: performance.now() - start };
}

function writeSample(rows, tags, mode, deferWal = false, tagStatementSize = 256) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-card-lifecycle-'));
    const db = new Database(path.join(dir, 'cards.db'));
    try {
        applyBenchmarkPageSize(db);
        for (const pragma of DB_PRAGMAS) db.pragma(pragma);
        if (sqliteThreads) db.pragma('threads = ' + sqliteThreads);
        db.exec(SCHEMA_SQL);
        ensureSearchRevision(db);
        const withoutRowidTags = mode === 'deferred-tags-wor' || tagTableLayout === 'without-rowid';
        if (withoutRowidTags) db.exec("DROP TABLE card_tags; CREATE TABLE card_tags (scryfall_id TEXT, tag TEXT, source TEXT DEFAULT 'metadata', PRIMARY KEY(scryfall_id, tag)) WITHOUT ROWID; CREATE INDEX idx_card_tags_tag ON card_tags(tag);");
        const deferred = mode === 'deferred-indexes' || mode === 'deferred-both' || mode === 'sorted-both' || mode.startsWith('deferred-tags');
        const sorted = mode === 'sorted' || mode === 'sorted-both';
        const deferFts = mode === 'deferred-fts' || mode === 'deferred-both' || mode === 'sorted-both' || mode.startsWith('deferred-tags');
        const indexes = deferred ? db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'cards' AND sql IS NOT NULL ORDER BY name").all() : [];
        if (mode.startsWith('deferred-tags')) indexes.push(db.prepare("SELECT name, sql FROM sqlite_master WHERE name = 'idx_card_tags_tag'").get());
        for (const index of indexes) db.exec('DROP INDEX "' + index.name.replace(/"/g, '""') + '"');
        if (mode !== 'no-fts') {
            db.exec("CREATE VIRTUAL TABLE cards_fts USING fts5(name, type_line, oracle_text, flavor_text, content='cards', content_rowid='rowid')");
            if (!deferFts) db.exec(FTS_TRIGGERS_SQL);
        }
        const multi = mode === 'deferred-tags-batched-multi8' || mode === 'deferred-tags-batched-multi16' || mode === 'deferred-tags-batched-multi18';
        const positional = mode === 'deferred-tags-batched-positional' || multi;
        const batchRun = multi ? createScryfallBatchRun(db, Number(mode.match(/multi([0-9]+)$/)[1])) : null;
        const keys = positional ? [...UPSERT_FROM_SCRYFALL_SQL.matchAll(/@(\w+)/g)].map(match => match[1]) : null;
        const insert = db.prepare(positional ? UPSERT_FROM_SCRYFALL_SQL.replace(/@\w+/g, '?') : UPSERT_FROM_SCRYFALL_SQL);
        const upsertTags = createCardTagUpserter({ getDb: () => db, log() {}, statementBatchSize: tagStatementSize });
        const batch = cardTransactionSize;
        const writeCards = db.transaction((start, end, includeTags) => {
            const order = sorted ? Array.from({ length: end - start }, (_, i) => i + start).sort((a, b) => {
                const x = rows[a].scryfall_id, y = rows[b].scryfall_id;
                return x < y ? -1 : x > y ? 1 : 0;
            }) : null;
            for (let j = start; j < end; j++) {
                const i = order ? order[j - start] : j;
                if (!multi) insert.run(positional ? keys.map(key => rows[i][key]) : rows[i]);
                if (includeTags && !mode.startsWith('deferred-tags-batched')) upsertTags(rows[i].scryfall_id, tags[i], 'metadata');
            }
            if (mode.startsWith('deferred-tags-batched')) {
                const items = [];
                for (let j = start; j < end; j++) {
                    const i = order ? order[j - start] : j;
                    items.push({ row: rows[i], tags: tags[i] });
                }
                if (batchRun) batchRun(items);
                upsertTags.batch(items, 'metadata');
            }
        });
        const writeTags = db.transaction((start, end) => {
            for (let i = start; i < end; i++) upsertTags(rows[i].scryfall_id, tags[i], 'metadata');
        });
        const finishWal = deferWal ? deferBulkWalCheckpoints(db) : () => {};
        const cards = timed(() => {
            for (let i = 0; i < rows.length; i += batch) writeCards(i, Math.min(i + batch, rows.length), mode === 'combined' || sorted || deferred || deferFts);
        });
        const indexBuildByName = {};
        const indexBuild = timed(() => {
            for (const index of indexes) {
                const started = performance.now();
                db.exec(index.sql);
                indexBuildByName[index.name] = performance.now() - started;
            }
        }).ms;
        const ftsBuild = deferFts ? timed(() => {
            db.exec("INSERT INTO cards_fts(cards_fts) VALUES ('rebuild')");
            db.exec(FTS_TRIGGERS_SQL);
        }).ms : 0;
        const tagOnly = mode === 'fts-only' ? timed(() => {
            for (let i = 0; i < rows.length; i += batch) writeTags(i, Math.min(i + batch, rows.length));
        }).ms : null;
        const checkpoint = timed(() => { finishWal(); db.pragma('wal_checkpoint(TRUNCATE)'); }).ms;
        const count = db.prepare('SELECT count(*) AS n FROM cards').get().n;
        assert.equal(count, rows.length);
        if (mode === 'combined' || sorted || deferred || deferFts || mode === 'fts-only') {
            const tagCount = db.prepare('SELECT count(*) AS n FROM card_tags').get().n;
            assert.equal(tagCount, tags.reduce((n, values) => n + values.length, 0));
        }
        if (mode !== 'no-fts') db.exec("INSERT INTO cards_fts(cards_fts, rank) VALUES ('integrity-check', 1)");
        return { tagTableLayout: withoutRowidTags ? 'without-rowid' : 'rowid', writeMs: cards.ms, indexBuildMs: indexBuild, indexBuildByName, ftsBuildMs: ftsBuild, totalWriteMs: cards.ms + indexBuild + ftsBuild, tagOnlyMs: tagOnly, checkpointMs: checkpoint };
    } finally {
        db.close();
        const root = fs.realpathSync(os.tmpdir());
        const target = fs.realpathSync(dir);
        if (path.dirname(target).toLowerCase() !== root.toLowerCase() || !path.basename(target).startsWith('mtgdb-card-lifecycle-')) {
            throw new Error('Unexpected temporary directory');
        }
        fs.rmSync(target, { recursive: true, force: true });
    }
}

function median(values) {
    const sorted = values.slice().sort((a, b) => a - b);
    return Number(sorted[Math.floor(sorted.length / 2)].toFixed(3));
}
function metric(ms, count) {
    return { ms: Number(ms.toFixed(2)), microsecondsPerCard: Number((ms * 1000 / count).toFixed(2)) };
}

async function main() {
    const sample = await readSample();
    const parse = timed(() => sample.lines.map((line) => JSON.parse(line)));
    const cards = parse.value;
    assert.ok(cards.length && cards.every((card) => card.id));
    const mapping = timed(() => cards.map((card, i) => mapScryfallCardToRow(card, 'benchmark', sample.lines[i])));
    const tagging = timed(() => cards.map(deriveMetadataTags));
    if (process.env.MTG_PROFILE_WAL === '1') {
        const results = { automatic: [], deferred: [] };
        for (let i = 0; i < samples; i++) {
            for (const defer of i % 2 ? [true, false] : [false, true]) {
                results[defer ? 'deferred' : 'automatic'].push(writeSample(mapping.value, tagging.value, 'deferred-tags-batched-multi16', defer, tagStatementSize));
            }
        }
        const summarize = runs => ({ total: metric(median(runs.map(r => r.totalWriteMs + r.checkpointMs)), cards.length),
            checkpoint: metric(median(runs.map(r => r.checkpointMs)), cards.length), samplesMs: runs.map(r => +(r.totalWriteMs + r.checkpointMs).toFixed(2)) });
        console.log(JSON.stringify({ benchmark: 'Scryfall checkpoint lifecycle', cards: cards.length, results: { automatic: summarize(results.automatic), deferred: summarize(results.deferred) } }, null, 2));
        return;
    }
    const runs = { 'no-fts': [], 'fts-only': [], combined: [], 'deferred-indexes': [], 'deferred-fts': [], 'deferred-both': [], sorted: [], 'sorted-both': [], 'deferred-tags': [], 'deferred-tags-wor': [], 'deferred-tags-batched': [], 'deferred-tags-batched-positional': [], 'deferred-tags-batched-multi8': [], 'deferred-tags-batched-multi16': [], 'deferred-tags-batched-multi18': [] };
    const modes = process.env.MTG_PROFILE_MODES ? process.env.MTG_PROFILE_MODES.split(',') : process.env.MTG_PROFILE_WRITES_ONLY === '1' ? ['combined', 'sorted', 'deferred-both', 'sorted-both'] : ['no-fts', 'fts-only', 'combined', 'deferred-indexes', 'deferred-fts', 'deferred-both'];
    if (modes.some((mode) => !Object.hasOwn(runs, mode))) throw new Error('Unknown profile mode.');
    for (let i = 0; i < samples; i++) {
        for (const mode of i % 2 ? modes.slice().reverse() : modes) {
            runs[mode].push(writeSample(mapping.value, tagging.value, mode, false, tagStatementSize));
        }
    }
    const med = (mode, field) => median(runs[mode].map((run) => run[field]));
    if (process.env.MTG_PROFILE_WRITES_ONLY === '1' || process.env.MTG_PROFILE_MODES) {
        console.log(JSON.stringify({ benchmark: 'card write ordering', cards: cards.length, samples, tagStatementSize, sqliteThreads, cardTransactionSize, tagTableLayout, modes: Object.fromEntries(modes.map((mode) => [mode, {
            tagTableLayout: runs[mode][0].tagTableLayout, total: metric(med(mode, 'totalWriteMs'), cards.length), insert: metric(med(mode, 'writeMs'), cards.length),
            indexBuild: metric(med(mode, 'indexBuildMs'), cards.length), indexBuildByName: Object.fromEntries(Object.keys(runs[mode][0].indexBuildByName).map((name) => [name, metric(median(runs[mode].map((run) => run.indexBuildByName[name])), cards.length)])), ftsBuild: metric(med(mode, 'ftsBuildMs'), cards.length),
            samplesMs: runs[mode].map((run) => Number(run.totalWriteMs.toFixed(2))),
        }])) }, null, 2));
        return;
    }
    const base = med('no-fts', 'writeMs');
    const fts = med('fts-only', 'writeMs');
    console.log(JSON.stringify({
        benchmark: 'Scryfall card ingestion lifecycle', node: process.version, cards: cards.length, scanned: sample.scanned,
        stride, samples, compressedBytes: sample.compressedBytes,
        stages: {
            readGunzipAndLines: metric(sample.ms, sample.scanned),
            jsonParse: metric(parse.ms, cards.length),
            mapIncludingRawReuse: metric(mapping.ms, cards.length),
            deriveTags: metric(tagging.ms, cards.length),
            sqliteCardIndexesWithoutFts: metric(base, cards.length),
            sqliteCardIndexesWithFts: metric(fts, cards.length),
            estimatedFtsIncrement: metric(fts - base, cards.length),
            sqliteTagsAfterCards: metric(med('fts-only', 'tagOnlyMs'), cards.length),
            combinedCardAndTagWrite: metric(med('combined', 'writeMs'), cards.length),
            combinedCheckpoint: metric(med('combined', 'checkpointMs'), cards.length),
            deferredIndexInsert: metric(med('deferred-indexes', 'writeMs'), cards.length),
            deferredIndexBuild: metric(med('deferred-indexes', 'indexBuildMs'), cards.length),
            deferredIndexTotal: metric(med('deferred-indexes', 'totalWriteMs'), cards.length),
            deferredFtsBuild: metric(med('deferred-fts', 'ftsBuildMs'), cards.length),
            deferredFtsTotal: metric(med('deferred-fts', 'totalWriteMs'), cards.length),
            deferredBothTotal: metric(med('deferred-both', 'totalWriteMs'), cards.length),
        },
        notes: 'Input stage includes file I/O, gzip and line splitting, normalized over scanned records. Other stages use sampled cards. FTS increment is a difference between independent runs; combined write includes tags and FTS. Network and HTTP are excluded.',
    }, null, 2));
}
main().catch((error) => { console.error(error.stack); process.exitCode = 1; });
