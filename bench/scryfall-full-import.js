'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { DB_PRAGMAS, FTS_TRIGGERS_SQL, SCHEMA_SQL } = require('../backend/schema');
const { createCardTagUpserter } = require('../backend/card-tags');
const { createScryfallBulkJobs } = require('../backend/scryfall-imports');
const { streamJsonlGz } = require('../backend/json-streams');

const archiveDir = path.resolve(process.argv[2] || 'backup/Scryfall/2026-12-14');
const cardBatchSize = Math.max(1, Math.trunc(Number(process.argv[3]) || 2500));
const archives = [
    { type: 'default_cards', fileName: 'default-cards.jsonl.gz' },
    { type: 'rulings', fileName: 'rulings.jsonl.gz' },
    { type: 'oracle_tags', fileName: 'oracle-tags.jsonl.gz' },
    { type: 'art_tags', fileName: 'art-tags.jsonl.gz' },
].map((archive) => ({ ...archive, path: path.join(archiveDir, archive.fileName) }));

for (const archive of archives) {
    if (!fs.statSync(archive.path).isFile()) throw new Error('Missing Scryfall archive: ' + archive.path);
}

const sqliteModule = process.env.MTG_BENCH_SQLITE_MODULE;
const Database = sqliteModule ? require(path.resolve(sqliteModule)) : require('better-sqlite3');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-scryfall-import-'));
const dbPath = path.join(tempDir, 'cards.db');
const metrics = { transactionMs: 0, outerTransactions: 0 };
const archiveReads = [];
let db;

function measureDatabase(database) {
    let transactionDepth = 0;
    return new Proxy(database, {
        get(target, key) {
            if (key === 'exec') return (sql) => target.exec(sql);
            if (key === 'transaction') return (...args) => {
                const transaction = target.transaction(...args);
                return (...params) => {
                    const depth = transactionDepth;
                    if (depth === 0) metrics.outerTransactions++;
                    const startedAt = performance.now();
                    transactionDepth++;
                    try {
                        return transaction(...params);
                    } finally {
                        transactionDepth = depth;
                        if (depth === 0) metrics.transactionMs += performance.now() - startedAt;
                    }
                };
            };
            if (key === 'prepare') return (...args) => target.prepare(...args);
            const value = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
        },
    });
}

async function measuredStreamJsonl(filePath, onRecord, options) {
    const startedAt = performance.now();
    let streamedRecords = 0;
    const result = await streamJsonlGz(filePath, (...args) => {
        onRecord(...args);
        streamedRecords++;
        if (streamedRecords % 50_000 === 0) {
            console.log(JSON.stringify({
                progressFile: path.basename(filePath),
                streamedRecords,
                elapsedSeconds: Number(((performance.now() - startedAt) / 1000).toFixed(1)),
            }));
        }
    }, options);
    archiveReads.push({
        fileName: path.basename(filePath),
        elapsedSeconds: Number(((performance.now() - startedAt) / 1000).toFixed(2)),
        ...result,
    });
    return result;
}

async function main() {
    const totalStartedAt = performance.now();
    const setupStartedAt = performance.now();
    db = new Database(dbPath);
    for (const pragma of DB_PRAGMAS) db.pragma(pragma);
    db.exec(SCHEMA_SQL);
    db.exec([
        'CREATE VIRTUAL TABLE IF NOT EXISTS cards_fts USING fts5(',
        '    name, type_line, oracle_text, flavor_text,',
        "    content='cards', content_rowid='rowid'",
        ');',
    ].join('\n'));
    db.exec(FTS_TRIGGERS_SQL);
    const setupMs = performance.now() - setupStartedAt;
    const measuredDb = measureDatabase(db);
    const jobs = createScryfallBulkJobs({
        getDb: () => measuredDb,
        upsertCardTags: createCardTagUpserter({ getDb: () => measuredDb, log: () => {} }),
        log: () => {},
        updateCounts: () => {},
        cardBatchSize,
        rulingsBatchSize: cardBatchSize,
        streamJsonl: measuredStreamJsonl,
    });

    const importStartedAt = performance.now();
    for (const archive of archives) {
        const job = jobs.find((candidate) => candidate.type === archive.type);
        console.log('Starting ' + archive.fileName);
        await job.ingest(archive.path);
        console.log('Completed ' + archive.fileName);
    }
    const importMs = performance.now() - importStartedAt;

    const countStartedAt = performance.now();
    const counts = Object.fromEntries([
        'cards', 'card_tags', 'rulings', 'oracle_tags', 'illustration_tags',
    ].map((table) => [table, db.prepare('SELECT COUNT(*) AS count FROM ' + table).get().count]));
    const countMs = performance.now() - countStartedAt;
    const sqliteVersion = db.prepare('SELECT sqlite_version() AS version').get().version;
    const sourceBytes = archives.reduce((total, archive) => total + fs.statSync(archive.path).size, 0);
    db.close();
    db = null;

    const databaseBytes = fs.statSync(dbPath).size;
    const elapsedMs = performance.now() - totalStartedAt;
    const recordsRead = archiveReads.reduce((total, result) => total + result.processed, 0);
    const malformedRecords = archiveReads.reduce((total, result) => total + result.malformed, 0);
    const callbackErrors = archiveReads.reduce((total, result) => total + result.callbackErrors, 0);
    console.log(JSON.stringify({
        benchmark: 'Scryfall production archive import to disposable SQLite database',
        archiveDir,
        sourceBytes,
        cardBatchSize,
        rulingsBatchSize: cardBatchSize,
        tagBatchSize: 5000,
        sqliteVersion,
        recordsRead,
        malformedRecords,
        callbackErrors,
        truncatedArchive: archiveReads.some((result) => result.truncated),
        archiveReads,
        counts,
        setupSeconds: Number((setupMs / 1000).toFixed(2)),
        importSeconds: Number((importMs / 1000).toFixed(2)),
        outerTransactions: metrics.outerTransactions,
        outerTransactionSeconds: Number((metrics.transactionMs / 1000).toFixed(2)),
        countValidationSeconds: Number((countMs / 1000).toFixed(2)),
        totalSeconds: Number((elapsedMs / 1000).toFixed(2)),
        temporaryDatabaseBytes: databaseBytes,
        note: 'Reads retained compressed archives and runs the production parser, card mapper, tag upserter, ruling importer, tag staging, FTS triggers, and schema indexes against a fresh disposable database. It excludes network download, live database traffic, and upstream request time.',
    }, null, 2));
    if (archiveReads.length !== archives.length || malformedRecords > 0 || callbackErrors > 0 ||
        archiveReads.some((result) => result.truncated) || counts.cards === 0 || counts.rulings === 0) {
        throw new Error('Scryfall import benchmark did not complete with valid archive and database counts.');
    }
}

main().catch((error) => {
    console.error(error.stack || error.message);
    process.exitCode = 1;
}).finally(() => {
    if (db) db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
});
