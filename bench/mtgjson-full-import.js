'use strict';

const { applyBenchmarkPageSize } = require('./sqlite-page-size');
const { ensureSearchRevision } = require('../lib/search-revision');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { DB_PRAGMAS, FTS_TRIGGERS_SQL, SCHEMA_SQL } = require('../lib/schema');
const { MTGJSON_API, MTGJSON_SHA_API, DEFAULT_OP_TIMEOUT_MS, MTGJSON_BATCH_SIZE, BACKUP_MTGJSON_DIR } = require('../lib/config');
const { findLatestArchiveFile } = require('./archive-path');
const { createAtomicDownloader } = require('../lib/atomic-download');
const { createMtgjsonImporter } = require('../lib/mtgjson-import');

const sourceArgument = process.argv[2] || null;
const downloadMode = sourceArgument === '--download';
const sourcePath = downloadMode ? null : sourceArgument
    ? path.resolve(sourceArgument)
    : findLatestArchiveFile(BACKUP_MTGJSON_DIR, ['AllPrintings.json.gz', 'AllPrintings.json']);
if (!downloadMode && !sourcePath) {
    throw new Error('No local MTGJSON AllPrintings archive found under ' + BACKUP_MTGJSON_DIR + '. Pass an archive path or --download.');
}
if (sourcePath && (!fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isFile())) {
    throw new Error('MTGJSON source archive does not exist: ' + sourcePath);
}
const batchSize = Math.max(1, Math.trunc(Number(process.argv[3]) || MTGJSON_BATCH_SIZE));
const sqliteModule = process.env.MTG_BENCH_SQLITE_MODULE;
const Database = sqliteModule ? require(path.resolve(sqliteModule)) : require('better-sqlite3');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-mtgjson-import-'));
const dbPath = path.join(tempDir, 'cards.db');
const downloadPath = path.join(tempDir, 'AllPrintings.json');
let db;

async function main() {
    const totalStartedAt = performance.now();
    let input = sourcePath;
    let downloadSummary = null;
    if (downloadMode) {
        const shaStartedAt = performance.now();
        const shaResponse = await fetch(MTGJSON_SHA_API, { signal: AbortSignal.timeout(Math.min(DEFAULT_OP_TIMEOUT_MS, 60_000)) });
        if (!shaResponse.ok) throw new Error('HTTP ' + shaResponse.status + ' fetching MTGJSON SHA256');
        const expectedSha256 = (await shaResponse.text()).trim().split(/\s+/)[0].toLowerCase();
        if (!/^[a-f0-9]{64}$/.test(expectedSha256)) throw new Error('Invalid MTGJSON SHA256');
        const shaSeconds = (performance.now() - shaStartedAt) / 1000;
        const downloadStartedAt = performance.now();
        let progressBucket = 0;
        const { downloadAtomic } = createAtomicDownloader();
        const downloaded = await downloadAtomic(MTGJSON_API, downloadPath, {
            expectedSha256,
            timeoutMs: DEFAULT_OP_TIMEOUT_MS,
            onProgress(bytes) {
                const bucket = Math.floor(bytes / (128 * 1024 * 1024));
                if (bucket > progressBucket) {
                    progressBucket = bucket;
                    console.log(JSON.stringify({ downloadedDecodedBytes: bytes }));
                }
            },
        });
        downloadSummary = {
            shaSeconds: Number(shaSeconds.toFixed(2)),
            downloadSeconds: Number(((performance.now() - downloadStartedAt) / 1000).toFixed(2)),
            bytes: downloaded.bytes,
            sha256: downloaded.sha256,
        };
        input = downloadPath;
    }

    const setupStartedAt = performance.now();
    db = new Database(dbPath);
    applyBenchmarkPageSize(db);
    for (const pragma of DB_PRAGMAS) db.pragma(pragma);
    db.exec(SCHEMA_SQL);
    ensureSearchRevision(db);
    db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS cards_fts USING fts5(name, type_line, oracle_text, flavor_text, content='cards', content_rowid='rowid')");
    db.exec(FTS_TRIGGERS_SQL);
    const setupMs = performance.now() - setupStartedAt;
    const importer = createMtgjsonImporter({
        getDb: () => db,
        batchSize,
        updateCounts: () => {},
        log(tag, message) {
            if (tag === 'PARSE_VERBOSE' || tag === 'MTGJSON') console.log(message);
            if (tag === 'MTGJSON_RECORD_ERR') console.error(message);
        },
    });

    const importStartedAt = performance.now();
    const result = await importer(input, 'bench_mtgjson');
    const importMs = performance.now() - importStartedAt;
    const countStartedAt = performance.now();
    const cards = db.prepare('SELECT COUNT(*) AS count FROM cards').get().count;
    const ftsRows = db.prepare('SELECT COUNT(*) AS count FROM cards_fts_docsize').get().count;
    const countMs = performance.now() - countStartedAt;
    const sqliteVersion = db.prepare('SELECT sqlite_version() AS version').get().version;
    const sourceBytes = fs.statSync(input).size;
    db.close();
    db = null;
    const databaseBytes = fs.statSync(dbPath).size;
    const output = {
        benchmark: 'MTGJSON production import into disposable SQLite with FTS triggers',
        source: downloadMode ? 'live AllPrintings.json' : sourcePath,
        sourceBytes,
        downloadSummary,
        node: process.version,
        sqliteVersion,
        peakRssBytes: process.resourceUsage().maxRSS * 1024,
        batchSize,
        setupSeconds: Number((setupMs / 1000).toFixed(2)),
        importSeconds: Number((importMs / 1000).toFixed(2)),
        countValidationSeconds: Number((countMs / 1000).toFixed(2)),
        totalSeconds: Number(((performance.now() - totalStartedAt) / 1000).toFixed(2)),
        ...result,
        cards,
        ftsRows,
        databaseBytes,
    };
    console.log(JSON.stringify(output, null, 2));
    if (result.malformed || !cards || cards !== ftsRows) {
        throw new Error('MTGJSON import did not produce matching card and FTS counts.');
    }
}

main().catch((error) => {
    console.error(error.stack || error.message);
    process.exitCode = 1;
}).finally(() => {
    if (db) db.close();
    const root = fs.realpathSync(os.tmpdir());
    const directory = fs.realpathSync(tempDir);
    if (path.dirname(directory).toLowerCase() !== root.toLowerCase() ||
        !path.basename(directory).startsWith('mtgdb-mtgjson-import-')) {
        throw new Error('Refusing to remove an unexpected benchmark directory: ' + directory);
    }
    const allowed = new Set(['AllPrintings.json', 'AllPrintings.json.part', 'cards.db', 'cards.db-wal',
        'cards.db-shm', 'cards.db-journal']);
    const entries = fs.readdirSync(directory, { withFileTypes: true });
    if (entries.some((entry) => !entry.isFile() || !allowed.has(entry.name))) {
        throw new Error('Unexpected entries in benchmark directory: ' + directory);
    }
    for (const entry of entries) fs.unlinkSync(path.join(directory, entry.name));
    fs.rmdirSync(directory);
});
