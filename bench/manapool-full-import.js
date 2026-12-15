'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { pipeline } = require('node:stream/promises');
const { performance } = require('node:perf_hooks');
const { DB_PRAGMAS, SCHEMA_SQL, SALES_LOOKUP_INDEX_SQL, SALES_SCRYFALL_INDEX_SQL } = require('../backend/schema');
const { JsonlLedger } = require('../backend/jsonl-ledger');
const { createManapoolImportService } = require('../backend/manapool-import');

const args = process.argv.slice(2);
const productionInitialIndexes = args.includes('--initial-sales-indexes');
const deferSalesIndexes = args.includes('--defer-sales-indexes');
const deferSalesIndex = deferSalesIndexes || args.includes('--defer-sales-index');
if (productionInitialIndexes && deferSalesIndex) throw new Error('Choose one index strategy');
const positional = args.filter((arg) => !['--defer-sales-index', '--defer-sales-indexes', '--initial-sales-indexes'].includes(arg));
if (positional.some((arg) => arg.startsWith('--'))) throw new Error('Unknown benchmark option');
const sourceArgument = positional[0];
if (!sourceArgument) throw new Error('Usage: node bench/manapool-full-import.js <raw-singles.json[.gz]> [batch-size] [source-date] [--defer-sales-index|--defer-sales-indexes|--initial-sales-indexes]');
const sourcePath = path.resolve(sourceArgument);
if (!fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isFile()) {
    throw new Error('ManaPool source archive does not exist: ' + sourcePath);
}
const batchSize = Math.max(1, Math.trunc(Number(positional[1]) || 25_000));
const stampedDate = path.basename(sourcePath).match(/manapool_raw_(\d{13})/);
const sourceDate = positional[2] ||
    (stampedDate ? new Date(Number(stampedDate[1])).toISOString().slice(0, 10)
        : new Date(fs.statSync(sourcePath).mtimeMs).toISOString().slice(0, 10));
const sqliteModule = process.env.MTG_BENCH_SQLITE_MODULE;
const Database = sqliteModule ? require(path.resolve(sqliteModule)) : require('better-sqlite3');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-manapool-import-'));
const databasePath = path.join(tempDir, 'cards.db');
const ledgerPath = path.join(tempDir, 'all_sales_ledger.jsonl');
const decompressedPath = path.join(tempDir, 'singles.json');
const metrics = { transactionMs: 0, transactions: 0 };
let db;

function measuredDatabase(database) {
    let transactionDepth = 0;
    return new Proxy(database, {
        get(target, key) {
            if (key === 'exec') return (sql) => target.exec(sql);
            if (key === 'transaction') return (...args) => {
                const transaction = target.transaction(...args);
                const measure = (run) => (...params) => {
                    const depth = transactionDepth;
                    if (depth === 0) metrics.transactions++;
                    const startedAt = performance.now();
                    transactionDepth++;
                    try {
                        return run(...params);
                    } finally {
                        transactionDepth = depth;
                        if (depth === 0) metrics.transactionMs += performance.now() - startedAt;
                    }
                };
                const wrapped = measure(transaction);
                for (const mode of ['deferred', 'immediate', 'exclusive']) {
                    wrapped[mode] = measure((...params) => transaction[mode](...params));
                }
                return wrapped;
            };
            if (key === 'prepare') return (...args) => target.prepare(...args);
            const value = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
        },
    });
}

async function main() {
    const totalStartedAt = performance.now();
    const sourceBytes = fs.statSync(sourcePath).size;
    let jsonPath = sourcePath;
    let decompressMs = 0;

    if (sourcePath.toLowerCase().endsWith('.gz')) {
        const tempJsonPath = decompressedPath + '.part';
        const decompressStartedAt = performance.now();
        try {
            await pipeline(
                fs.createReadStream(sourcePath),
                zlib.createGunzip(),
                fs.createWriteStream(tempJsonPath)
            );
            await fs.promises.rename(tempJsonPath, decompressedPath);
        } catch (error) {
            await fs.promises.unlink(tempJsonPath).catch(() => {});
            throw error;
        }
        decompressMs = performance.now() - decompressStartedAt;
        jsonPath = decompressedPath;
    }

    const decompressedBytes = fs.statSync(jsonPath).size;
    const setupStartedAt = performance.now();
    db = new Database(databasePath);
    for (const pragma of DB_PRAGMAS) db.pragma(pragma);
    db.exec(SCHEMA_SQL);
    if (deferSalesIndex) db.exec('DROP INDEX IF EXISTS idx_sales_scryfall');
    if (deferSalesIndexes) db.exec('DROP INDEX IF EXISTS idx_sales_lookup');
    const lookupPlan = db.prepare('EXPLAIN QUERY PLAN SELECT date, price FROM manapool_sales WHERE scryfall_id = ? ORDER BY date DESC LIMIT 500').all('benchmark').map((row) => row.detail);
    if (deferSalesIndex && !deferSalesIndexes && !lookupPlan.some((detail) => detail.includes('idx_sales_lookup'))) {
        throw new Error('Deferred index would remove the card sales lookup plan.');
    }
    const setupMs = performance.now() - setupStartedAt;
    const database = measuredDatabase(db);
    const ledgerFile = new JsonlLedger(ledgerPath);
    const append = ledgerFile.append.bind(ledgerFile);
    let scheduledLedgerRows = 0;
    let ledgerErrors = 0;
    let ledgerStartedAt = null;
    let ledgerFinishedAt = null;
    ledgerFile.append = (rows, onError) => {
        scheduledLedgerRows += rows.length;
        if (ledgerStartedAt === null) ledgerStartedAt = performance.now();
        return append(rows, (error, count) => {
            ledgerErrors++;
            if (onError) onError(error, count);
        }).then(() => { ledgerFinishedAt = performance.now(); });
    };

    let lastProgress = 0;
    let indexBuildStartedAt = null;
    let productionIndexBuildMs = 0;
    const importer = createManapoolImportService({
        getDb: () => database,
        getLedger: () => ledgerFile,
        withImportLock: (_tag, task) => task(),
        updateCounts: () => {},
        log(tag, message) {
            if (tag === 'PARSE_VERBOSE') {
                const match = message.match(/Scanned (\d+)/);
                const cards = match ? Number(match[1]) : 0;
                if (cards - lastProgress >= 100_000) {
                    lastProgress = cards;
                    console.log(JSON.stringify({ progressCards: cards }));
                }
            } else if (tag === 'MANAPOOL_INDEX' && message.includes('Building')) {
                indexBuildStartedAt = performance.now();
            } else if (tag === 'MANAPOOL_INDEX' && message.includes('ready') && indexBuildStartedAt !== null) {
                productionIndexBuildMs += performance.now() - indexBuildStartedAt;
            } else if (tag === 'LEDGER_ERR') {
                console.error(message);
            } else if (tag === 'MANAPOOL_PARSE') {
                console.log(message);
            }
        },
        batchSize,
        deferInitialSalesIndexes: productionInitialIndexes,
    });

    const importStartedAt = performance.now();
    const result = await importer.ingestFile(jsonPath, sourceDate);
    const importMs = performance.now() - importStartedAt - productionIndexBuildMs;
    const manualIndexBuildStartedAt = performance.now();
    if (deferSalesIndexes) db.exec(SALES_LOOKUP_INDEX_SQL);
    if (deferSalesIndex) db.exec(SALES_SCRYFALL_INDEX_SQL);
    const finalLookupPlan = db.prepare('EXPLAIN QUERY PLAN SELECT date, price FROM manapool_sales WHERE scryfall_id = ? ORDER BY date DESC LIMIT 500').all('benchmark').map((row) => row.detail);
    if (!finalLookupPlan.some((detail) => detail.includes('idx_sales_lookup'))) throw new Error('Final card sales lookup plan is missing.');
    const indexBuildMs = productionIndexBuildMs + (deferSalesIndex ? performance.now() - manualIndexBuildStartedAt : 0);

    const databaseRows = db.prepare('SELECT COUNT(*) AS count FROM manapool_sales').get().count;
    const pendingOutboxRows = db.prepare('SELECT COUNT(*) AS count FROM manapool_ledger_outbox').get().count;
    let ledgerRows = 0;
    const ledgerReplay = await ledgerFile.replay(() => { ledgerRows++; });
    const sqliteVersion = db.prepare('SELECT sqlite_version() AS version').get().version;
    db.close();
    db = null;

    const elapsedMs = performance.now() - totalStartedAt;
    const databaseBytes = fs.statSync(databasePath).size;
    const ledgerBytes = fs.existsSync(ledgerPath) ? fs.statSync(ledgerPath).size : 0;
    const output = {
        benchmark: 'ManaPool raw catalog production import into disposable SQLite and JSONL ledger',
        sourcePath,
        sourceDate,
        node: process.version,
        sqliteVersion,
        peakRssBytes: process.resourceUsage().maxRSS * 1024,
        sourceBytes,
        decompressedBytes,
        batchSize,
        deferSalesIndex,
        deferSalesIndexes,
        productionInitialIndexes,
        lookupPlan,
        finalLookupPlan,
        salesIndexBuildSeconds: Number((indexBuildMs / 1000).toFixed(2)),
        decompressionSeconds: Number((decompressMs / 1000).toFixed(2)),
        setupSeconds: Number((setupMs / 1000).toFixed(2)),
        importAndLedgerSeconds: Number((importMs / 1000).toFixed(2)),
        ledgerAppendSeconds: ledgerStartedAt === null || ledgerFinishedAt === null
            ? 0
            : Number(((ledgerFinishedAt - ledgerStartedAt) / 1000).toFixed(2)),
        outerTransactions: metrics.transactions,
        outerTransactionSeconds: Number((metrics.transactionMs / 1000).toFixed(2)),
        totalSeconds: Number((elapsedMs / 1000).toFixed(2)),
        cardsScanned: result.cardsScanned,
        fileEntries: result.fileEntries,
        cleanEnd: result.cleanEnd,
        newSalesAdded: result.newSalesAdded,
        duplicatesSkipped: result.dupesSkipped,
        malformedRecords: result.recordErrors,
        databaseRows,
        pendingOutboxRows,
        ledgerRows,
        malformedLedgerLines: ledgerReplay.malformed,
        ledgerErrors,
        scheduledLedgerRows,
        databaseBytes,
        ledgerBytes,
        note: 'Uses the production ManaPool parser, mapper, BatchWriter, SQLite schema/indexes, and JSONL ledger against a disposable database and ledger. Includes gzip decompression when given a .gz source. The input archive is read only.',
    };
    console.log(JSON.stringify(output, null, 2));

    if (!result.cleanEnd || result.recordErrors > 0 || ledgerErrors > 0 || ledgerReplay.malformed > 0 ||
        pendingOutboxRows !== 0 || databaseRows !== result.newSalesAdded || ledgerRows !== result.newSalesAdded) {
        throw new Error('ManaPool benchmark did not finish with matching import, database, and ledger counts.');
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
        !path.basename(directory).startsWith('mtgdb-manapool-import-')) {
        throw new Error('Refusing to remove an unexpected benchmark directory: ' + directory);
    }
    const allowed = new Set(['singles.json', 'singles.json.part', 'cards.db', 'cards.db-wal',
        'cards.db-shm', 'cards.db-journal', 'all_sales_ledger.jsonl']);
    const entries = fs.readdirSync(directory, { withFileTypes: true });
    if (entries.some((entry) => !entry.isFile() || !allowed.has(entry.name))) {
        throw new Error('Unexpected entries in benchmark directory: ' + directory);
    }
    for (const entry of entries) fs.unlinkSync(path.join(directory, entry.name));
    fs.rmdirSync(directory);
});
