'use strict';

const { applyBenchmarkPageSize } = require('./sqlite-page-size');
const { ensureSearchRevision } = require('../lib/search-revision');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { DB_PRAGMAS, FTS_TRIGGERS_SQL, SCHEMA_SQL } = require('../lib/schema');
const { createCardTagUpserter } = require('../lib/card-tags');
const { createScryfallBulkJobs } = require('../lib/scryfall-imports');
const { streamJsonlGz } = require('../lib/json-streams');
const { createAtomicDownloader } = require('../lib/atomic-download');
const { downloadScryfallArchives } = require('./scryfall-download');
const { SCRYFALL_BULK_LIST_API, DEFAULT_OP_TIMEOUT_MS, BACKUP_SCRYFALL_DIR } = require('../lib/config');
const { findLatestArchiveDirectory } = require('./scryfall-archive-path');

const downloadMode = process.argv[2] === '--download';
const cardBatchSize = Math.max(1, Math.trunc(Number(process.argv[3]) || 2500));
const archiveFiles = [
    { type: 'default_cards', fileName: 'default-cards.jsonl.gz' },
    { type: 'rulings', fileName: 'rulings.jsonl.gz' },
    { type: 'oracle_tags', fileName: 'oracle-tags.jsonl.gz' },
    { type: 'art_tags', fileName: 'art-tags.jsonl.gz' },
];
const retainedArchiveDir = downloadMode ? null : process.argv[2]
    ? path.resolve(process.argv[2])
    : findLatestArchiveDirectory(BACKUP_SCRYFALL_DIR, archiveFiles.map(archive => archive.fileName));
if (!downloadMode) {
    if (!retainedArchiveDir) throw new Error('No complete local Scryfall archive set found under ' + BACKUP_SCRYFALL_DIR + '. Pass an archive directory or use --download.');
    for (const archive of archiveFiles) {
        const archivePath = path.join(retainedArchiveDir, archive.fileName);
        if (!fs.statSync(archivePath).isFile()) throw new Error('Missing Scryfall archive: ' + archivePath);
    }
}
const sqliteModule = process.env.MTG_BENCH_SQLITE_MODULE;
const Database = sqliteModule ? require(path.resolve(sqliteModule)) : require('better-sqlite3');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-scryfall-import-'));
const dbPath = path.join(tempDir, 'cards.db');
const archiveDir = downloadMode ? path.join(tempDir, 'archives') : retainedArchiveDir;
const archives = archiveFiles.map((archive) => ({ ...archive, path: path.join(archiveDir, archive.fileName) }));
const { downloadAtomic } = createAtomicDownloader();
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
    let downloadSummary = null;
    if (downloadMode) {
        console.log('Downloading current Scryfall bulk archives into temporary storage.');
        const progressBuckets = new Map();
        downloadSummary = await downloadScryfallArchives({
            listingUrl: SCRYFALL_BULK_LIST_API,
            archives,
            downloadAtomic,
            timeoutMs: DEFAULT_OP_TIMEOUT_MS,
            onProgress(archive, bytes, totalBytes) {
                const bucket = Math.floor(bytes / (32 * 1024 * 1024));
                if (bucket > (progressBuckets.get(archive.type) || 0)) {
                    progressBuckets.set(archive.type, bucket);
                    console.log(JSON.stringify({
                        downloadProgress: archive.fileName,
                        downloadedBytes: bytes,
                        totalBytes: totalBytes || null,
                    }));
                }
            },
        });
        for (const item of downloadSummary.downloads) {
            console.log('Downloaded and hashed ' + item.fileName + ' (' + item.bytes + ' bytes).');
        }
    }

    const setupStartedAt = performance.now();
    db = new Database(dbPath);
    applyBenchmarkPageSize(db);
    for (const pragma of DB_PRAGMAS) db.pragma(pragma);
    db.exec(SCHEMA_SQL);
    ensureSearchRevision(db);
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
        source: downloadMode ? 'live Scryfall bulk-data listing and downloads' : 'retained local archives',
        archiveDir: downloadMode ? '(temporary downloads, removed at exit)' : archiveDir,
        downloadSummary,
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
        note: downloadMode
            ? 'Downloads the current four Scryfall JSONL bulk archives with the production atomic streaming downloader, streamed SHA256, and response content-length checks when available, then imports them with the production parser and writers into a disposable database. Gzip truncation and row counts are checked; temporary downloads and database are removed at exit.'
            : 'Reads retained compressed archives and runs the production parser, card mapper, tag upserter, ruling importer, tag staging, FTS triggers, and schema indexes against a fresh disposable database. It excludes network download, live database traffic, and upstream request time.',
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
