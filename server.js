/**
 * MTGDB backend — refactor in progress.
 *
 * Preserve the current frontend and its API contract. Keep startup free of
 * full-file scans, large database copies, and aggregation work. SQLite WAL
 * and FTS5 remain the store: benchmarked card lookups are already fast, while
 * exact sales counts and full database snapshots were the measured costs.
 *
 * Bulk imports use transactional batches and archived source replay. Exact
 * dashboard counts run in a throttled read-only worker. The process
 * supervisor remains responsible for crash recovery. See TODO.md and
 * COMPLETED.md for the current rewrite status.
 */
'use strict';

// ============================================================================
// SECTION 0: SUPERVISOR / WORKER SPLIT
// ============================================================================
// Node wraps every CommonJS module body in a function, so a top-level
// `return` here is legal and simply means "the supervisor process does not
// execute anything below this block." The worker (forked with
// MTG_SUPERVISED=1) falls through and runs the entire rest of the file
// exactly as it would have without a supervisor at all.
const IS_SUPERVISED = process.env.MTG_SUPERVISED === '1';

if (!IS_SUPERVISED) {
    const { Supervisor } = require('./lib/supervisor');
    const supervisor = new Supervisor(__filename, process.argv.slice(2), { env: { MTG_SUPERVISED: '1' } });

    process.on('SIGINT', () => {
        supervisor.log('SIGINT received — requesting graceful worker shutdown...');
        supervisor.requestShutdown('SIGINT');
    });
    process.on('SIGTERM', () => supervisor.requestShutdown('SIGTERM'));
    process.on('message', (message) => {
        if (message?.type === 'shutdown') supervisor.requestShutdown(message.signal || 'IPC shutdown');
    });
    process.on('uncaughtException', (err) => {
        supervisor.log(`Supervisor itself hit an uncaught exception (this should never happen): ${err && err.stack}`);
    });

    supervisor.log('MTG Oracle Daemon supervisor starting. The worker will be auto-restarted on any crash or detected hang, indefinitely.');
    supervisor.start();
    return;
}
// Everything below this line runs ONLY inside the supervised worker process.
// ============================================================================

const express = require('express');
const fsSync = require('fs');
const fs = require('fs/promises');
const path = require('path');
const os = require('os');
const v8 = require('v8');
const Database = require('better-sqlite3');
const { isMainThread, parentPort } = require('node:worker_threads');
const { closeHttpServer, runShutdownSteps } = require('./lib/shutdown');
const { shouldEnableTui } = require('./lib/terminal-ui');
const { createCardTagUpserter } = require('./lib/card-tags');
const { createSnapshotRecovery } = require('./lib/snapshot-recovery');
const { createSnapshotRestorer } = require('./lib/snapshot-restorer');
const { createDiskAuditor } = require('./lib/disk-audit');
const ENABLE_TUI = shouldEnableTui({ isMainThread, headless: process.env.MTG_HEADLESS === '1', isTTY: process.stdout.isTTY });
const blessed = ENABLE_TUI ? require('blessed') : null;
const { createCountsClient } = require('./lib/counts-client');
const { createSqliteSearchPool } = require('./lib/sqlite-search-pool');
const { createCoalescedSearch } = require('./lib/coalesced-search');
const { createFtsRebuilder } = require('./lib/fts-rebuilder');
const { createWorkerTask } = require('./lib/worker-task');
const { cardIndexesNeedMaintenance } = require('./lib/card-index-maintenance');
const { initialCardBuildPending } = require('./lib/initial-card-indexes');
const { createRestartingWorker } = require('./lib/restarting-worker');
const { configureCardDocuments } = require('./lib/card-document-store');
const { registerSearchRoute } = require('./lib/routes/search');
const { registerCardRoutes } = require('./lib/routes/cards');
const { schemaForStartup, createSalesIndexReadGuard } = require('./lib/sales-indexes');
const { registerAdminRoutes } = require('./lib/routes/admin');
const { createAdminGuard } = require('./lib/admin-guard');
const { registerStatusRoutes } = require('./lib/routes/status');
const { createReadinessReader } = require('./lib/readiness');
const { registerImageCacheRoute } = require('./lib/routes/images');
const { registerLogRoutes } = require('./lib/routes/log');
const { streamJsonlGz } = require('./lib/json-streams');
const { expandManapoolEntryToRows } = require('./lib/manapool-rows');
const { createManapoolImportService } = require('./lib/manapool-import');
const { createManapoolSyncService } = require('./lib/manapool-sync');
const { createManapoolCompletenessAuditor } = require('./lib/manapool-audit');
const { UPSERT_FROM_MTGJSON_SQL, UPSERT_FROM_SCRYFALL_SQL, mapMtgjsonCardToRow, mapScryfallCardToRow, deriveMetadataTags } = require('./lib/card-mapping');
const { createScryfallBulkJobs } = require('./lib/scryfall-imports');
const { createScryfallBulkSyncService } = require('./lib/scryfall-sync');
const { createMtgjsonImporter } = require('./lib/mtgjson-import');
const { createMtgjsonSyncService } = require('./lib/mtgjson-sync');
const { createCardEnricher } = require('./lib/card-enrichment');
const { createEnrichmentWorker } = require('./lib/enrichment-worker');
const { createScryfallCardClient } = require('./lib/scryfall-card-client');
const { createColdScryfallService } = require('./lib/cold-scryfall');
const { JsonlLedger } = require('./lib/jsonl-ledger');
const { createDatabaseMigrations } = require('./lib/migrations');
const { waitForDatabase } = require('./lib/startup-retry');
const { createDatabaseManager } = require('./lib/database-manager');
const { createBackupRehydrator } = require('./lib/backup-rehydration');
const { createAtomicDownloader } = require('./lib/atomic-download');
const { createPeriodicWorker } = require('./lib/periodic-worker');
const { createSelfAuditService } = require('./lib/self-audit');
const { createStatsPersistence } = require('./lib/stats-persistence');
const { createAuditLogWriter, applyAuditChanges } = require('./lib/audit-log-writer');
const { downloadAtomic } = createAtomicDownloader();
const { createGzipArchiver } = require('./lib/gzip-archive');
const { archiveGzipped } = createGzipArchiver();
const { RateLimiter } = require('./lib/rate-limiter');
const { createLogRing } = require('./lib/log-ring');
const { createTransferMonitor } = require('./lib/transfer-monitor');
const { createImageCacheService } = require('./lib/image-cache');
const {
    FTS_TRIGGERS_SQL,
    DB_PRAGMAS,
    registerManaMatchFunction,
} = require('./lib/schema');
const { UUID_RE, readCardId, parseJsonColumns } = require('./lib/card-utils');
const { createActionQueue } = require('./lib/action-queue');
const { ScryfallQuery } = require('./lib/search-query');
const { AsyncMutex } = require('./lib/async-mutex');
const { addHistoryEntry, mergeWorkerStats } = require('./lib/worker-state');

function sendToSupervisor(msg) {
    try { if (typeof process.send === 'function') process.send(msg); } catch (e) { /* no IPC channel — fine, running unsupervised */ }
}

// ============================================================================
// SECTION 1: CONFIGURATION
// ============================================================================
const {
    PORT,
    BIND_HOST,
    DISK_BUDGET_GB,
    STORAGE_DIR,
    CACHE_DIR,
    IMG_CACHE_DIR,
    TMP_DIR,
    BACKUP_DIR,
    BACKUP_MTGJSON_DIR,
    BACKUP_MANAPOOL_DIR,
    MANAPOOL_LEDGER_PATH,
    BACKUP_SCRYFALL_DIR,
    BACKUP_SNAPSHOT_DIR,
    PUBLIC_DIR,
    DB_PATH,
    SNAPSHOT_MANIFEST_PATH,
    MTGJSON_API,
    MTGJSON_SHA_API,
    MANAPOOL_SINGLES_GZ,
    SCRYFALL_BULK_LIST_API,
    SCRYFALL_IMG_BASE,
    MTGJSON_SYNC_INTERVAL_MS,
    MANAPOOL_SYNC_INTERVAL_MS,
    SCRYFALL_SYNC_INTERVAL_MS,
    SELF_HEAL_INTERVAL_MS,
    STATS_PERSIST_INTERVAL_MS,
    DUMP_RESPONSE_BUDGET_BYTES,
    ENRICHMENT_TRICKLE_INTERVAL_MS,
    HEARTBEAT_INTERVAL_MS,
    SNAPSHOT_RETENTION_COUNT,
    AUDIT_LOG_RETENTION_ROWS,
    MTGJSON_BATCH_SIZE,
    MANAPOOL_BATCH_SIZE,
    SCRYFALL_BATCH_SIZE,
    MAX_DEBUG_SAMPLE_BYTES,
    IMG_MAX_CONCURRENT_FETCHES,
    IMG_MIN_INTERVAL_MS,
    SCRYFALL_API_MIN_INTERVAL_MS,
    SCRYFALL_API_MAX_CONCURRENT,
    REQUEST_RING_SIZE,
    MAX_HISTORY,
    DEFAULT_OP_TIMEOUT_MS,
    BOOT_REHYDRATE_TIMEOUT_MS,
    DISK_BUDGET_TOTAL_BYTES,
    DISK_BUDGET_CACHE_PERCENT,
    DISK_BUDGET_CACHE_BYTES,
    DISK_BUDGET_ARCHIVE_BYTES,
    DISK_AUDIT_INTERVAL_MS,
    DISK_AUDIT_TARGET_FRACTION,
    TAG_BATCH_SIZE,
    MANAPOOL_RETRY_DELAY_MS,
    ENRICH_IDLE_STEP_MS,
    LOG_BUFFER_MAX
} = require('./lib/config');

// SECTION 1B: GENERIC TOOLBOX (pure, portable, no project knowledge)
// ============================================================================
// Everything in this section is deliberately free of MTG/daemon specifics:
// arguments in, value out, no reads of `stats`/`db`/config. Each one is
// written to be lifted straight into an unrelated project. Where a helper
// genuinely benefits from reporting progress it takes an OPTIONAL callback
// rather than reaching for this file's logger — that single extra parameter
// is what keeps it portable (see retryAsync/streamJsonlGz).
//
// Before adding anything here, walk the ponytail ladder. Most of what you
// might want is already below.
// ----------------------------------------------------------------------------

/** Promise-based delay. */
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

/** Human-readable byte size. */
function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

/** Today as YYYY-MM-DD (UTC). Rung 3: Date does this, no date library needed. */
function todayStamp() { return new Date().toISOString().split('T')[0]; }

/** Rejects an operation after a deadline and clears its timer on settlement. */
function withTimeout(promise, ms, label) {
    let timer = null;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Operation timed out after ${ms}ms: ${label}`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Retry with exponential backoff for transient failures (network blips,
 * "terminated" socket errors on large downloads, momentary upstream 5xx).
 * `onRetry` is optional purely so this stays portable — this project passes
 * its logger, another project can pass nothing.
 */
async function retryAsync(fn, { retries = 3, baseDelayMs = 3000, label = 'operation', onRetry = null } = {}) {
    let lastErr;
    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            return await fn(attempt);
        } catch (err) {
            lastErr = err;
            if (attempt >= retries) break;
            const delay = baseDelayMs * Math.pow(2, attempt - 1);
            if (onRetry) onRetry(`${label} failed (attempt ${attempt}/${retries}): ${err.message}. Retrying in ${delay}ms...`);
            await sleep(delay);
        }
    }
    throw lastErr;
}

/** Total bytes of a directory tree. Entries that vanish mid-scan (a
 *  concurrent write or cull) are skipped rather than throwing. */
async function dirTotalBytes(dir) {
    let total = 0;
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch (e) { return 0; }
    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        try {
            total += entry.isDirectory() ? await dirTotalBytes(full) : (await fs.stat(full)).size;
        } catch (e) { /* vanished mid-scan — not fatal */ }
    }
    return total;
}

/**
 * Shared JSON file streaming lives in lib/json-streams.js. Keeping it
 * in one place ensures record handler errors reject import promises instead
 * of silently leaving a stream operation pending.
 */

// ============================================================================
// SECTION 2: GLOBAL STATE & METRICS
// ============================================================================
const stats = {
    dbStatus: 'Initializing',
    cardCount: 0,
    salesCount: 0,
    cachedImages: 0,
    uncachedImages: 0,
    cacheHits: 0,
    cacheMisses: 0,
    mtgjsonState: 'Idle',
    manapoolState: 'Waiting',
    scryfallState: 'Idle',
    rulingsState: 'Idle',
    tagsState: 'Idle',
    enrichmentState: 'Idle',
    dbSize: '0 MB',
    totalRequests: 0,
    rps: 0,
    peakRps: 0,
    status2xx: 0,
    status4xx: 0,
    status5xx: 0,
    lastAuditStatus: 'Pending',
    lastAuditAt: null,
    lastMtgjsonSyncAt: null,
    lastManapoolSyncAt: null,
    lastScryfallSyncAt: null,
    rollbacksPerformed: 0,
    snapshotsTaken: 0,
    healActionsTaken: 0,
    patchedFromBackup: 0,
    cardsMissingScryfallData: 0,
    cardsEnrichedThisSession: 0,
    manapoolFileEntries: 0,
    manapoolImportedEntries: 0,
    manapoolIntegrityStatus: 'Unknown',
    dbLockQueueDepth: 0,
    dbLockActive: 'None',
    importLockQueueDepth: 0,
    importLockActive: 'None',
    restartNotice: null,
    diskCacheBytesUsed: 0,
    diskCacheBudgetBytes: DISK_BUDGET_CACHE_BYTES,
    diskArchiveBytesUsed: 0,
    diskArchiveBudgetBytes: DISK_BUDGET_ARCHIVE_BYTES,
    diskAuditStatus: 'Pending',
    lastDiskAuditAt: null,
    imagesCulledForSpace: 0,
    archiveItemsCulledForSpace: 0,
    bytesFreedForSpace: 0,
};

let reqsThisSecond = 0;
const fileHistory = [];
const requestRing = [];
let db = null;
let dbGeneration = 0;
let ftsRebuildRequired = false;
let ftsSearchReady = true;
let ftsRecoveryEpoch = 0;
const searchReadPool = isMainThread ? createSqliteSearchPool({
    workerPath: path.join(__dirname, 'lib', 'sqlite-search-worker.js'),
    dbPath: DB_PATH,
    size: 4,
}) : null;
const dumpReadPool = isMainThread ? createSqliteSearchPool({
    workerPath: path.join(__dirname, 'lib', 'sqlite-card-dump-worker.js'),
    // Keep a bounded backlog of IDs while one worker serializes large dumps.
    dbPath: DB_PATH, size: 1, maxPending: 64,
}) : null;
const detailReadPool = isMainThread ? createSqliteSearchPool({
    workerPath: path.join(__dirname, 'lib', 'sqlite-card-details-worker.js'),
    dbPath: DB_PATH, size: 2, maxPending: 64, stallTimeoutMs: 7000,
}) : null;
const imageAuditReadPool = isMainThread ? createSqliteSearchPool({
    workerPath: path.join(__dirname, 'lib', 'sqlite-image-audit-worker.js'),
    dbPath: DB_PATH, size: 1, maxPending: 1,
}) : null;
// Deep audits run in the importer worker; its repair pool must also be available there.
const repairPool = createSqliteSearchPool({
    workerPath: path.join(__dirname, 'lib', 'sqlite-repair-worker.js'),
    dbPath: DB_PATH, size: 1, maxPending: 1,
});
const writePool = isMainThread ? createSqliteSearchPool({
    workerPath: path.join(__dirname, 'lib', 'sqlite-write-worker.js'),
    dbPath: DB_PATH, size: 1, maxPending: 2,
}) : null;
const readCoalescedSearch = searchReadPool ? createCoalescedSearch((search, options) => searchReadPool.query(search, options)) : undefined;
const ftsRebuilder = isMainThread ? createFtsRebuilder({
    workerPath: path.join(__dirname, 'lib', 'fts-rebuild-worker.js'),
    dbPath: DB_PATH,
}) : null;
const cardIndexTask = isMainThread ? createWorkerTask({
    workerPath: path.join(__dirname, 'lib', 'card-index-worker.js'), dbPath: DB_PATH, label: 'Card index maintenance',
}) : null;
let cardIndexEpoch = 0;
let statsCountsSnapshotAt = 0;
const countsClient = isMainThread ? createCountsClient({
    workerPath: path.join(__dirname, 'lib', 'sqlite-counts-worker.js'),
    dbPath: DB_PATH,
    onCounts: (counts) => {
        const { snapshotAt, ...values } = counts;
        Object.assign(stats, values);
        statsCountsSnapshotAt = snapshotAt || Date.now();
        stats.uncachedImages = Math.max(0, stats.cardCount - stats.cachedImages);
        stats.dbSize = formatBytes(dbFileBytes());
        updateUI();
    },
    onError: (err) => vLog('DB_STATS_ERR', 'Background stats refresh failed: ' + err.message),
}) : { request: () => false, close: () => {} };
async function quiesceDatabaseReaders() {
    ftsRecoveryEpoch++;
    cardIndexEpoch++;
    imageCacheService.resetImageHits();
    auditWriter.reset();
    await Promise.all([searchReadPool?.reset(), dumpReadPool?.reset(), detailReadPool?.reset(), imageAuditReadPool?.reset(), repairPool?.reset(), writePool?.reset(), countsClient.reset?.(), ftsRebuilder?.cancel(), cardIndexTask?.cancel()]);
}
let shuttingDown = false;
let ingestRestartSuppressed = false;
let backgroundTransfers = [];
const backgroundActionQueue = createActionQueue(postBackgroundAction);

// Manual-trigger flags, set by the TUI keybinds and the admin API and
// consumed by the relevant background worker on its next tick. Objects
// rather than bare booleans so a closure can mutate them by reference.
const manapoolForceFlag = { force: false };

// ----------------------------------------------------------------------------
// The one place every Section 1C primitive is instantiated and wired to this
// project. Everything above this line is generic; everything below it is the
// daemon. If you need a limiter/batcher/ledger, take it from here rather than
// building another one (ponytail rung 2).
// ----------------------------------------------------------------------------
const dbWriteLock = new AsyncMutex((depth) => { stats.dbLockQueueDepth = depth; });
const transfers = createTransferMonitor({ formatBytes, onChange: () => updateUI() });
let lastWorkerStateAt = 0;
const logRing = createLogRing({ capacity: LOG_BUFFER_MAX });
const manapoolLedger = new JsonlLedger(MANAPOOL_LEDGER_PATH);
async function runCardRepair() {
    const { actions, messages } = await repairPool.query({ imageCacheDir: IMG_CACHE_DIR });
    for (const [tag, message] of messages) vLog(tag, message);
    return actions;
}

const snapshotRestorer = createSnapshotRestorer({
    workerPath: path.join(__dirname, 'lib', 'snapshot-restore-worker.js'),
});
const snapshotRecovery = createSnapshotRecovery({
    snapshotDir: BACKUP_SNAPSHOT_DIR,
    retentionCount: SNAPSHOT_RETENTION_COUNT,
    dbPath: DB_PATH,
    getDb: () => db,
    setDb: (value) => { db = value; },
    openDatabase: (file) => new Database(file),
    restoreSnapshot: snapshotRestorer.restore,
    lock: dbWriteLock,
    stats,
    log: vLog,
    auditLog,
});
const {
    listSnapshots,
    pruneOldSnapshots,
    restoreDatabaseFromExactSnapshot,
    restoreFromBestAvailableSnapshotLocked,
    restoreFromBestAvailableSnapshot,
} = snapshotRecovery;

const diskAuditor = createDiskAuditor({
    getDb: () => db,
    deleteImageRows: writePool ? (rows) => writePool.query({ operation: 'delete', rows }) : undefined,
    readImageAudit: imageAuditReadPool ? async (options) => {
        if (options.budget != null) await imageCacheService.flushImageHits();
        return imageAuditReadPool.query(options);
    } : undefined,
    withWriteLock,
    imageCacheDir: IMG_CACHE_DIR,
    archiveSourceDirs: [BACKUP_MTGJSON_DIR, BACKUP_MANAPOOL_DIR, BACKUP_SCRYFALL_DIR],
    snapshotDir: BACKUP_SNAPSHOT_DIR,
    cacheBudgetBytes: DISK_BUDGET_CACHE_BYTES,
    archiveBudgetBytes: DISK_BUDGET_ARCHIVE_BYTES,
    targetFraction: DISK_AUDIT_TARGET_FRACTION,
    formatBytes,
    listSnapshots,
    dirTotalBytes,
    stats,
    log: vLog,
    auditLog,
    updateCounts,
    updateUI,
});
const { runDiskSpaceAudit } = diskAuditor;

// Outbound politeness limits. Scryfall's single-card API and its image CDN
// are rate-limited independently, so they get one limiter each.
const scryfallApiLimiter = new RateLimiter({
    maxConcurrent: SCRYFALL_API_MAX_CONCURRENT,
    minIntervalMs: SCRYFALL_API_MIN_INTERVAL_MS,
});
// Two lanes: an opportunistic background preload only gets a slot once no
// on-demand request is waiting, so live traffic is never queued behind it.
const imageLimiter = new RateLimiter({
    maxConcurrent: IMG_MAX_CONCURRENT_FETCHES,
    minIntervalMs: IMG_MIN_INTERVAL_MS,
    lanes: ['urgent', 'background'],
});

// ============================================================================
// SECTION 3: BLESSED TUI
// ============================================================================
const screen = ENABLE_TUI ? blessed.screen({ smartCSR: true, title: 'MTG Oracle Daemon v4.0 (Bedrock)' }) : { append() {}, key() {}, render() {} };

const leftColWidth = '38%';
const rightColWidth = '62%';

// Six panels previously repeated the same border/tags/scrollbar/style block
// verbatim. One factory, six call sites that now say only what differs.
const PANEL_BASE = { border: { type: 'line' }, tags: true };
const PANEL_SCROLL = { scrollable: true, scrollbar: { ch: ' ', inverse: true } };
function panel(kind, { color = 'cyan', textColor = 'white', scroll = false, ...opts }) {
    if (!ENABLE_TUI) return { setContent() {}, log() {} };
    return blessed[kind]({
        ...PANEL_BASE,
        ...(scroll ? PANEL_SCROLL : {}),
        ...opts,
        style: { border: { fg: color }, text: { fg: textColor } },
    });
}

const statsBox = panel('box', {
    top: 0, left: 0, width: leftColWidth, height: '54%',
    label: ' SYSTEM STATS & METRICS ', scroll: true,
});
const historyBox = panel('box', {
    top: '54%', left: 0, width: leftColWidth, height: '14%',
    label: ' FILE HISTORY ',
});
const downloadsBox = panel('box', {
    top: '68%', left: 0, width: leftColWidth, height: '18%',
    label: ' ACTIVE DOWNLOADS ', scroll: true,
});
const trafficBox = panel('log', {
    top: '86%', left: 0, width: leftColWidth, height: '14%',
    label: ' INCOMING TRAFFIC (live) ', scroll: true, color: 'magenta',
});
const logBox = panel('log', {
    top: 0, left: leftColWidth, width: rightColWidth, height: '92%',
    label: ' VERBOSE LIVE EVENT LOG (FULL TRACE) ', scroll: true,
});
const footerBox = panel('box', {
    top: '92%', left: leftColWidth, width: rightColWidth, height: '8%',
    color: 'grey', textColor: 'grey',
    content: ' {bold}[q/C-c]{/bold} quit  {bold}[s]{/bold} Scryfall resync  {bold}[r]{/bold} MTGJSON resync  {bold}[m]{/bold} ManaPool resync  {bold}[h]{/bold} self-heal  {bold}[e]{/bold} enrich now  {bold}[b]{/bold} restore snapshot  {bold}[d]{/bold} disk audit',
});

for (const box of [statsBox, historyBox, downloadsBox, trafficBox, logBox, footerBox]) screen.append(box);

// Keybinds as data: every one was "log a line, then kick off an action, then
// swallow the rejection into a tagged log". Declared once, applied in a loop.
const TUI_ACTIONS = [
    {
        keys: ['escape', 'q', 'C-c'], errTag: 'SYSTEM',
        announce: 'Shutdown key pressed. Terminating gracefully...',
        run: () => gracefulShutdown('user-quit', true),
    },
    {
        keys: ['s', 'S'], errTag: 'SCRYFALL_ERR',
        announce: 'Manual Scryfall bulk resync triggered from TUI.',
        run: () => dispatchBackgroundAction('scryfall'),
    },
    {
        keys: ['r', 'R'], errTag: 'MTGJSON_ERR',
        announce: 'Manual MTGJSON resync triggered from TUI.',
        run: () => dispatchBackgroundAction('mtgjson'),
    },
    {
        keys: ['m', 'M'], errTag: 'MANAPOOL_ERR',
        announce: 'Manual ManaPool resync triggered from TUI.',
        run: () => dispatchBackgroundAction('manapool'),
    },
    {
        keys: ['h', 'H'], errTag: 'AUDIT_ERR',
        announce: 'Manual self-heal triggered from TUI.',
        run: () => dispatchBackgroundAction('heal'),
    },
    {
        keys: ['e', 'E'], errTag: 'ENRICH_ERR',
        announce: 'Manual enrichment sweep triggered from TUI.',
        run: () => dispatchBackgroundAction('enrich'),
    },
    {
        keys: ['b', 'B'], errTag: 'RESTORE_ERR',
        announce: 'Manual snapshot restore triggered from TUI.',
        run: () => restoreDatabaseWithWorkerStopped('manual-tui-request'),
    },
    {
        keys: ['d', 'D'], errTag: 'DISK_AUDIT_ERR',
        announce: 'Manual disk space audit triggered from TUI.',
        run: () => dispatchBackgroundAction('diskspace'),
    },
];

for (const { keys, announce, run, errTag } of TUI_ACTIONS) {
    screen.key(keys, () => {
        vLog('SYSTEM', announce);
        try {
            const result = run();
            if (result && typeof result.catch === 'function') result.catch((e) => vLog(errTag, e.message));
        } catch (e) {
            vLog(errTag, e.message);
        }
    });
}

function addHistory(name, detail) {
    const item = { name, detail, time: new Date().toLocaleTimeString() };
    addHistoryEntry(fileHistory, item, MAX_HISTORY);
    if (!isMainThread && parentPort) parentPort.postMessage({ type: 'history', item });
}

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

const BACKGROUND_STATS_FIELDS = [
    'mtgjsonState', 'manapoolState', 'scryfallState', 'rulingsState', 'tagsState',
    'enrichmentState', 'lastMtgjsonSyncAt', 'lastManapoolSyncAt', 'lastScryfallSyncAt',
    'manapoolFileEntries', 'manapoolImportedEntries', 'manapoolIntegrityStatus',
    'lastAuditStatus', 'lastAuditAt',
    'healActionsTaken', 'patchedFromBackup', 'cardsEnrichedThisSession',
    'diskCacheBytesUsed', 'diskArchiveBytesUsed', 'diskAuditStatus',
];

function publishWorkerState(force = false) {
    if (isMainThread || !parentPort) return;
    const now = Date.now();
    if (!force && now - lastWorkerStateAt < 1000) return;
    lastWorkerStateAt = now;
    const state = {};
    for (const field of BACKGROUND_STATS_FIELDS) state[field] = stats[field];
    state.importLockActive = stats.dbLockActive;
    state.importLockQueueDepth = stats.dbLockQueueDepth;
    parentPort.postMessage({
        type: 'state',
        stats: state,
        transfers: [...transfers.entries()].map(([key, value]) => ({ key, ...value })),
    });
}

function updateUI() {
    if (!isMainThread) { publishWorkerState(); return; }
    if (!ENABLE_TUI) return;
    const visibleTransfers = [...backgroundTransfers, ...[...transfers.entries()].map(([key, value]) => ({ key, ...value }))];
    const barLen = 12;
    const spinner = SPINNER_FRAMES[Math.floor(Date.now() / 200) % SPINNER_FRAMES.length];

    let historyHtml = fileHistory.length === 0 ? ' {grey-fg}No completed files{/grey-fg}\n' : '';
    for (const item of fileHistory) {
        historyHtml += ` {green-fg}✔{/green-fg} ${item.name} {grey-fg}(${item.detail}) [${item.time}]{/grey-fg}\n`;
    }

    let downloadsHtml = visibleTransfers.length === 0 ? ' {grey-fg}No active downloads{/grey-fg}\n' : '';
    for (const dl of visibleTransfers) {
        if (dl.totalBytes > 0) {
            const filled = Math.max(0, Math.min(barLen, Math.round((dl.percent / 100) * barLen)));
            downloadsHtml += ` {bold}${dl.name}{/bold}\n [${'█'.repeat(filled)}${'-'.repeat(barLen - filled)}] ${dl.percent}% (${dl.detail})\n`;
        } else {
            downloadsHtml += ` {bold}${dl.name}{/bold}\n {yellow-fg}${spinner}{/yellow-fg} STREAM (${dl.detail})\n`;
        }
    }

    const uptimeSec = Math.floor(process.uptime());
    const uptimeStr = `${Math.floor(uptimeSec / 3600)}h ${Math.floor((uptimeSec % 3600) / 60)}m ${uptimeSec % 60}s`;

    const mem = process.memoryUsage();
    const maxHeapMB = (v8.getHeapStatistics().heap_size_limit / 1024 / 1024).toFixed(0);
    const heapStr = `${(mem.heapUsed / 1024 / 1024).toFixed(1)} / ${maxHeapMB} MB`;
    const rssStr = `${(mem.rss / 1024 / 1024).toFixed(1)} MB`;
    const cpuLoad = os.loadavg().map((n) => n.toFixed(2)).join(' / ');
    const sysMemStr = `${((os.totalmem() - os.freemem()) / 1024 / 1024 / 1024).toFixed(1)} / ${(os.totalmem() / 1024 / 1024 / 1024).toFixed(1)} GB`;
    const cpuCount = os.cpus().length;

    const asTime = (ts) => (ts ? new Date(ts).toLocaleTimeString() : 'never');
    const asDateTime = (ts) => (ts ? new Date(ts).toLocaleString() : 'never');

    statsBox.setContent(
        ` {bold}SYSTEM & RUNTIME{/bold}\n` +
        ` Uptime:        {yellow-fg}${uptimeStr}{/yellow-fg}   Supervised: {yellow-fg}${typeof process.send === 'function' ? 'yes' : 'no'}{/yellow-fg}\n` +
        ` CPU Load(1/5/15m): {yellow-fg}${cpuLoad}{/yellow-fg} (${cpuCount} cores)\n` +
        ` Sys RAM Used:  {yellow-fg}${sysMemStr}{/yellow-fg}\n` +
        ` Node Heap:     {yellow-fg}${heapStr}{/yellow-fg}   RSS: {yellow-fg}${rssStr}{/yellow-fg}\n` +
        ` {bold}DATABASE & CACHE{/bold}\n` +
        ` DB Status:     {green-fg}${stats.dbStatus}{/green-fg}   Size: {yellow-fg}${stats.dbSize}{/yellow-fg}\n` +
        ` API DB Lock:   {cyan-fg}${stats.dbLockActive}{/cyan-fg}  Queue: {yellow-fg}${stats.dbLockQueueDepth}{/yellow-fg}\n` +
        ` Import Lock:   {cyan-fg}${stats.importLockActive}{/cyan-fg}  Queue: {yellow-fg}${stats.importLockQueueDepth}{/yellow-fg}\n` +
        ` Total Cards:   {cyan-fg}${stats.cardCount.toLocaleString()}{/cyan-fg}\n` +
        ` Sales Logged:  {magenta-fg}${stats.salesCount.toLocaleString()}{/magenta-fg}\n` +
        ` Img Cached:    {cyan-fg}${stats.cachedImages.toLocaleString()}{/cyan-fg}  Uncached: {red-fg}${stats.uncachedImages.toLocaleString()}{/red-fg}\n` +
        ` Img Hit/Miss:  {green-fg}${stats.cacheHits}{/green-fg} / {red-fg}${stats.cacheMisses}{/red-fg}\n` +
        ` Scry Missing:  {red-fg}${stats.cardsMissingScryfallData.toLocaleString()}{/red-fg}  Enriched(session): {green-fg}${stats.cardsEnrichedThisSession.toLocaleString()}{/green-fg}\n` +
        ` MP File Rows:  {cyan-fg}${stats.manapoolFileEntries.toLocaleString()}{/cyan-fg}  Imported: {cyan-fg}${stats.manapoolImportedEntries.toLocaleString()}{/cyan-fg}  {yellow-fg}${stats.manapoolIntegrityStatus}{/yellow-fg}\n` +
        ` Self-Audit:    {green-fg}${stats.lastAuditStatus}{/green-fg} {grey-fg}(${asTime(stats.lastAuditAt)}){/grey-fg}\n` +
        ` Snapshots:     {cyan-fg}${stats.snapshotsTaken}{/cyan-fg}  Rollbacks: {red-fg}${stats.rollbacksPerformed}{/red-fg}  Heals: {yellow-fg}${stats.healActionsTaken}{/yellow-fg}\n` +
        ` Backup-Patched:{cyan-fg}${stats.patchedFromBackup}{/cyan-fg}\n` +
        ` Disk (cache):  {cyan-fg}${formatBytes(stats.diskCacheBytesUsed)}{/cyan-fg} / {yellow-fg}${formatBytes(stats.diskCacheBudgetBytes)}{/yellow-fg}\n` +
        ` Disk (archive):{cyan-fg}${formatBytes(stats.diskArchiveBytesUsed)}{/cyan-fg} / {yellow-fg}${formatBytes(stats.diskArchiveBudgetBytes)}{/yellow-fg}  {grey-fg}(${stats.diskAuditStatus}){/grey-fg}\n` +
        ` {bold}SOURCES{/bold}\n` +
        ` MTGJSON:       {yellow-fg}${stats.mtgjsonState}{/yellow-fg} {grey-fg}(${asDateTime(stats.lastMtgjsonSyncAt)}){/grey-fg}\n` +
        ` ManaPool:      {yellow-fg}${stats.manapoolState}{/yellow-fg} {grey-fg}(${asDateTime(stats.lastManapoolSyncAt)}){/grey-fg}\n` +
        ` Scryfall:      {yellow-fg}${stats.scryfallState}{/yellow-fg} {grey-fg}(${asDateTime(stats.lastScryfallSyncAt)}){/grey-fg}\n` +
        ` Rulings:       {yellow-fg}${stats.rulingsState}{/yellow-fg}\n` +
        ` Tagger Tags:   {yellow-fg}${stats.tagsState}{/yellow-fg}\n` +
        ` Enrichment:    {yellow-fg}${stats.enrichmentState}{/yellow-fg}\n` +
        ` {bold}HTTP TRAFFIC{/bold}\n` +
        ` RPS (peak):    {green-fg}${stats.rps}{/green-fg} ({magenta-fg}${stats.peakRps}{/magenta-fg})  Total: ${stats.totalRequests.toLocaleString()}\n` +
        ` 2xx/4xx/5xx:   {green-fg}${stats.status2xx}{/green-fg} / {yellow-fg}${stats.status4xx}{/yellow-fg} / {red-fg}${stats.status5xx}{/red-fg}\n` +
        ` Active DLs:    {cyan-fg}${visibleTransfers.length}{/cyan-fg}` +
        (stats.restartNotice ? `\n {bold}{red-fg}${stats.restartNotice}{/red-fg}{/bold}` : '')
    );

    historyBox.setContent(historyHtml);
    downloadsBox.setContent(downloadsHtml);
    screen.render();
}

// Tag -> colour buckets, in priority order (first match wins). Previously an
// if/else-if chain inside vLog; as data it stays readable as it grows, and
// the SAME bucket feeds both the blessed TUI and the web log view so the two
// can never drift apart.
const LOG_TAG_COLORS = [
    { color: 'red-fg', match: (t) => t.includes('ERR') || t.includes('CRITICAL') || t.includes('FAIL') },
    { color: 'yellow-fg', match: (t) => ['DL', 'SNAPSHOT', 'RESTORE', 'MIGRATE', 'HEAL', 'PARSE', 'STREAM'].some((k) => t.includes(k)) },
    { color: 'green-fg', match: (t) => t.includes('SUCCESS') || t === 'DB' || t === 'SYSTEM' || t === 'AUDIT' },
    { color: 'magenta-fg', match: (t) => t.startsWith('STAGE') || ['QUERY', 'CACHE', 'INSPECT'].includes(t) },
];
function logTagColor(tag) {
    const hit = LOG_TAG_COLORS.find((bucket) => bucket.match(tag));
    return hit ? hit.color : 'cyan-fg';
}

function vLog(tag, msg) {
    if (!isMainThread && parentPort) {
        parentPort.postMessage({ type: 'log', tag, message: String(msg) });
        return;
    }
    const time = new Date().toISOString().replace('T', ' ').substring(11, 19);
    const tagColor = logTagColor(tag);

    if (ENABLE_TUI) {
        try {
            logBox.log(`{grey-fg}[${time}]{/grey-fg} {bold}{${tagColor}}[${tag}]{/${tagColor}}{/bold} ${msg}`);
            screen.render();
        } catch (e) { /* TUI must never crash the process */ }
    }

    if (process.env.MTG_HEADLESS === '1' || !process.stdout.isTTY) {
        console.log(`[${time}] [${tag}] ${msg}`);
    }
    // The web log view is best-effort and is never the reason vLog throws.
    try { logRing.push({ tag, msg: String(msg), color: tagColor }); } catch (e) { /* noop */ }
}

function tLog(method, urlPath, status, durationMs) {
    if (!ENABLE_TUI) return;
    const color = status >= 500 ? 'red-fg' : status >= 400 ? 'yellow-fg' : 'green-fg';
    try {
        trafficBox.log(`{${color}}${method}{/${color}} ${urlPath} {grey-fg}[${status} | ${durationMs}ms]{/grey-fg}`);
        screen.render();
    } catch (e) { /* ignore TUI errors */ }
}

if (isMainThread) setInterval(updateUI, 1000);

// Heartbeat to the supervisor: as long as this fires, the event loop is
// alive and not deadlocked. If it stops, the supervisor's watchdog notices
// within its timeout and force-restarts the whole worker.
if (isMainThread) setInterval(() => sendToSupervisor({
    type: 'heartbeat', ts: Date.now(), rssBytes: process.memoryUsage.rss(),
}), HEARTBEAT_INTERVAL_MS);

// ============================================================================
// SECTION 4: AUDIT LOG (persisted, DB-backed)
// ============================================================================
// Two independent one-job functions. They do NOT become a class: neither
// calls the other and neither holds state, so a wrapper would add a layer
// and buy nothing (house rule c). Left exactly as they are on purpose.
const auditWriter = createAuditLogWriter({
    getDb: () => db, withWriteLock, log: vLog,
    writeRows: (rows) => writePool ? writePool.query({ operation: 'audit-rows', rows }) : applyAuditChanges(db, { operation: 'audit-rows', rows }),
});

function auditLog(level, tag, message) {
    vLog(tag, message);
    auditWriter.record(level, tag, message);
}

async function trimAuditLog() {
    const originalDb = db;
    if (!originalDb) return;
    try {
        await auditWriter.drain();
        const result = await withWriteLock(() => {
            if (db !== originalDb) return null;
            const change = { operation: 'audit-maintenance', retention: AUDIT_LOG_RETENTION_ROWS };
            return writePool ? writePool.query(change) : applyAuditChanges(db, change);
        });
        if (!result) return;
        if (result.checkpointError) vLog('AUDIT_ERR', 'WAL checkpoint failed: ' + result.checkpointError);
        if (result.trimmed) vLog('AUDIT', 'Trimmed ' + result.trimmed + ' old audit_log rows (retention cap ' + AUDIT_LOG_RETENTION_ROWS + ').');
    } catch (error) { vLog('AUDIT_ERR', 'Audit maintenance failed: ' + error.message); }
}

// ============================================================================
// SECTION 5: DIRECTORY BOOTSTRAP
// ============================================================================
const REQUIRED_DIRS = [
    CACHE_DIR, IMG_CACHE_DIR, TMP_DIR,
    ...(path.dirname(DB_PATH) === CACHE_DIR ? [] : [path.dirname(DB_PATH)]),
    BACKUP_DIR, BACKUP_MTGJSON_DIR, BACKUP_MANAPOOL_DIR, BACKUP_SCRYFALL_DIR, BACKUP_SNAPSHOT_DIR,
    PUBLIC_DIR,
];

async function ensureDirectories() {
    vLog('BOOT', 'Verifying directory structures across cache, backup, and public assets...');
    for (const dir of REQUIRED_DIRS) {
        try {
            await fs.mkdir(dir, { recursive: true });
            vLog('BOOT', `Directory verified: ${path.relative(STORAGE_DIR, dir)}`);
        } catch (err) {
            // A single unwritable directory should not prevent boot entirely —
            // log loudly and let downstream code fail (and self-heal / retry)
            // at the point it actually needs that specific directory.
            vLog('BOOT_ERR', `Could not create/verify directory ${dir}: ${err.message}`);
        }
    }
}

// ============================================================================
// SECTION 6: DATABASE — SCHEMA, MIGRATIONS, FTS5, SNAPSHOTS, CASCADING RESTORE
// ============================================================================
const { migrateAllTables, runStructuralMigrations, ensureFtsIndex } = createDatabaseMigrations({
    getDb: () => db,
    log: vLog,
    auditLog,
});
const databaseManager = createDatabaseManager({
    Database,
    dbPath: DB_PATH,
    pragmas: DB_PRAGMAS,
    registerFunctions: (dbHandle) => registerManaMatchFunction(dbHandle, vLog),
    schemaSql: schemaForStartup,
    runStructuralMigrations,
    migrateAllTables,
    ensureFtsIndex: () => {
        ftsRebuildRequired = ensureFtsIndex({ rebuild: !isMainThread });
        if (isMainThread) {
            ftsSearchReady = !ftsRebuildRequired;
            if (ftsRebuildRequired) vLog('DB_MIGRATE', 'The FTS index needs rebuilding; scheduling a background rebuild.');
        }
    },
    getDb: () => db,
    setDb: (value) => { db = value; },
    incrementGeneration: () => {
        dbGeneration++;
        searchReadPool?.reset();
        dumpReadPool?.reset();
        detailReadPool?.reset();
        imageAuditReadPool?.reset();
    },
    beforeRestore: quiesceDatabaseReaders,
    stats,
    log: vLog,
    auditLog,
    updateUI,
    updateCounts,
    restoreFromBestAvailableSnapshot,
    fsSync,
});
const { initDatabase: openDatabase, dbFileBytes } = databaseManager;
async function initDatabase(...args) {
    const ready = await openDatabase(...args);
    if (ready && isMainThread) initializeColdBulkState();
    if (ready && !isMainThread) {
        const cardStore = process.env.MTG_CARD_STORE || 'sqlite';
        if (!['sqlite', 'lmdb'].includes(cardStore)) throw new Error('MTG_CARD_STORE must be sqlite or lmdb.');
        if (cardStore === 'lmdb') {
            try { require('lmdb'); } catch (error) { throw new Error('MTG_CARD_STORE=lmdb requires the optional lmdb package.', { cause: error }); }
        }
        configureCardDocuments(db, cardStore === 'lmdb');
    }
    if (ready && isMainThread && ftsRebuildRequired) {
        try {
            const result = await ftsRebuilder.rebuild();
            ftsRebuildRequired = false;
            ftsSearchReady = true;
            vLog('DB_MIGRATE', `Rebuilt the full-text index in a worker (${result.elapsedMs} ms).`);
        } catch (error) {
            vLog('DB_FTS_ERR', 'Full-text index rebuild failed; retrying in the background: ' + error.message);
            scheduleFtsRecovery(dbGeneration, ftsRecoveryEpoch);
        }
    }
    if (ready && isMainThread) scheduleCardIndexMaintenance();
    return ready;
}

function scheduleCardIndexMaintenance() {
    if (!cardIndexTask || !db || shuttingDown || ftsRebuildRequired || initialCardBuildPending(db) || !cardIndexesNeedMaintenance(db)) return;
    const current = db, epoch = cardIndexEpoch;
    void cardIndexTask.run().then(result => {
        if (db === current && epoch === cardIndexEpoch) vLog('DB_MIGRATE', 'Card indexes maintained (' + result.elapsedMs + ' ms).');
    }).catch(error => {
        if (shuttingDown || db !== current || epoch !== cardIndexEpoch) return;
        vLog('DB_INDEX_ERR', 'Card index maintenance failed; retrying: ' + error.message);
        const timer = setTimeout(scheduleCardIndexMaintenance, 30000);
        timer.unref?.();
    });
}

function scheduleFtsRecovery(generation, epoch) {
    const stopped = () => shuttingDown || generation !== dbGeneration || epoch !== ftsRecoveryEpoch || !ftsRebuildRequired;
    void (async () => {
        await sleep(30000);
        if (stopped()) return;
        await waitForDatabase({
            initialize: async () => {
                const result = await ftsRebuilder.rebuild();
                if (stopped()) return false;
                ftsRebuildRequired = false;
                ftsSearchReady = true;
                vLog('DB_MIGRATE', 'Recovered the full-text index (' + result.elapsedMs + ' ms).');
                scheduleCardIndexMaintenance();
                startIngestWorker();
                return true;
            },
            isStopping: stopped,
            wait: sleep,
            initialDelayMs: 60000,
            maxDelayMs: 300000,
            onRetry: ({ delay, error }) => vLog('DB_FTS_ERR', 'FTS rebuild retry in ' + delay + 'ms: ' + (error?.message || 'not ready')),
        });
    })().catch((error) => vLog('DB_FTS_ERR', error.message));
}
function updateCounts() {
    if (!db) return;
    stats.dbSize = formatBytes(dbFileBytes());
    countsClient.request();
}

// Two independent accessors, deliberately not a class (house rule c).
function getSyncState(key) {
    try {
        const row = db.prepare('SELECT value FROM sync_state WHERE key = ?').get(key);
        return row ? row.value : null;
    } catch (e) { return null; }
}

function setSyncState(key, value) {
    try {
        db.prepare(`
            INSERT INTO sync_state (key, value, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        `).run(key, String(value), Date.now());
        if (key === 'scryfall_bulk_updated_at') db.prepare('DELETE FROM sync_state WHERE key = ?').run('scryfall_bootstrap_pending');
    } catch (e) {
        vLog('DB_ERR', `Failed to persist sync_state[${key}]: ${e.message}`);
    }
}

/**
 * STATS PERSISTENCE — addresses the documented "reboot forgets everything"
 * gap: sync timestamps and cumulative counters used to live purely in the
 * in-memory `stats` object and reset to zero on every restart even though
 * nothing about the underlying history actually changed. Two mechanisms:
 *   1. The three "last synced" timestamps were ALREADY being written to
 *      sync_state on every successful sync but never read back into `stats`
 *      at boot — loadStatsSnapshot() does it from those existing keys.
 *   2. Everything else (counters that increment continuously rather than
 *      once per sync) is persisted as one JSON blob under a single
 *      sync_state key, written periodically — not on every increment, which
 *      would mean a DB write per HTTP request — and once more on shutdown.
 * rps/peakRps/status2xx/4xx/5xx/requestRing are deliberately NOT persisted:
 * those describe live traffic right now, not history, and resetting them on
 * restart is correct, not a bug.
 */
const { persistStatsSnapshot, loadStatsSnapshot } = createStatsPersistence({
    getSyncState,
    setSyncState: (key, value) => {
        const originalDb = db;
        return withWriteLock(async () => {
            if (!originalDb || db !== originalDb) return;
            if (!writePool) return setSyncState(key, value);
            return writePool.query({ operation: 'sync-state', values: [key, value, Date.now()] });
        });
    },
    stats,
    log: vLog,
    isReady: () => Boolean(db),
});
// ============================================================================
// SECTION 7: SNAPSHOTS, MUTEX-GUARDED MUTATIONS, CASCADING RESTORE
// ============================================================================

/**
 * Serializes bulk pipelines. Each BatchWriter flush commits one SQLite
 * transaction; failed imports keep completed batches and replay their
 * archived, idempotent source data on retry.
 */
let initialCardsReady = null;
let resolveInitialCards = null;
function finishInitialCards() {
    if (!resolveInitialCards) return;
    resolveInitialCards();
    resolveInitialCards = null;
    initialCardsReady = null;
}

async function withImportLock(tag, fn, { timeoutMs = DEFAULT_OP_TIMEOUT_MS } = {}) {
    // Downloads may run in parallel, but initial card ingestion gets the write lock first.
    if (initialCardsReady && !['scryfall_bulk_ingest', 'rulings_ingest', 'oracle_tags_ingest', 'art_tags_ingest'].includes(tag)) {
        await initialCardsReady;
    }
    const release = await dbWriteLock.acquire();
    stats.dbLockActive = tag;
    let operation = null;
    try {
        operation = Promise.resolve().then(fn);
        return await withTimeout(operation, timeoutMs, tag);
    } catch (err) {
        // Each batch transaction is durable and imports are idempotent. Keep
        // committed batches and replay the archive instead of copying a full DB.
        if (operation) await operation.catch(() => {});
        auditLog('ERROR', tag + '_FAILED', 'Import failed; committed batches remain available for idempotent replay: ' + err.message);
        throw err;
    } finally {
        stats.dbLockActive = 'None';
        release();
    }
}
// ============================================================================
// SECTION 8: SELF-AUDIT / SELF-HEAL
// ============================================================================
/** Lightweight, mutex-only (no full snapshot) guard for small, cheap,
 * idempotent single-row writes — see the AsyncMutex note for why heavy
 * pipelines get a full snapshot but single-row upserts do not: taking a
 * whole-database file copy on every image-cache row or per-card enrichment
 * write would be enormously wasteful of disk I/O for something that is
 * trivially safe to just retry if it's ever lost. The mutex acquisition
 * alone is still essential, though: without it, a single-row write could
 * land in the middle of a bulk pipeline's restoreDatabaseFromExactSnapshot
 * (which closes and overwrites the underlying file), throwing a confusing
 * low-level error or silently writing into a file that's about to vanish. */
async function withWriteLock(fn) {
    const release = await dbWriteLock.acquire();
    try { return await fn(); } finally { release(); }
}

// SECTION 9: BACKUP-DRIVEN REHYDRATION
// ============================================================================

const upsertCardTags = createCardTagUpserter({
    getDb: () => db,
    log: vLog,
});

// ============================================================================
// SECTION 10: MTGJSON SYNC PIPELINE
// ============================================================================
const ingestMtgJsonFile = createMtgjsonImporter({
    getDb: () => db,
    log: vLog,
    updateCounts,
    batchSize: MTGJSON_BATCH_SIZE,
});

const checkMtgJsonSync = createMtgjsonSyncService({
    apiUrl: MTGJSON_API,
    shaUrl: MTGJSON_SHA_API,
    tempDir: TMP_DIR,
    backupDir: BACKUP_MTGJSON_DIR,
    formatBytes,
    todayStamp,
    transfers,
    downloadAtomic,
    archiveGzipped,
    getSyncState,
    setSyncState,
    stats,
    updateUI,
    addHistory,
    log: vLog,
    auditLog,
    withImportLock,
    ingestFile: ingestMtgJsonFile,
    updateCounts,
    timeoutMs: DEFAULT_OP_TIMEOUT_MS,
    rootDir: STORAGE_DIR,
});

// ============================================================================
// SECTION 11: MANAPOOL SYNC PIPELINE + IMPORT COMPLETENESS AUDIT
// ============================================================================



/** Independent, cheap, count-only pass over an archived singles.json file.
 * Never rejects — always resolves with whatever it managed to count plus a
 * `cleanEnd` flag, so callers can tell "the file is fine, here's its count"
 * apart from "the file is truncated/corrupt, here's how far we got." This
 * is intentionally a SEPARATE code path from the real ingest, so a bug in
 * one can never mask a bug in the other — true independent verification. */
/**
 * The direct answer to "audit how many rows we have vs. how many were
 * actually imported, and make sure they match": independently re-counts
 * today's archived file and compares against what the last ingest run for
 * TODAY recorded.
 *
 * BUGFIX (found via live testing): this used to also compare live
 * manapool_sales rows WHERE source_date = today against an expected total,
 * flagging "rows went missing" whenever that came up short. That
 * comparison was simply wrong: ManaPool's recent_sales window overlaps
 * across days, so a sale first recorded yesterday keeps yesterday's
 * source_date forever (ON CONFLICT DO NOTHING never touches it) even
 * though today's file legitimately contains it again — that's dedup
 * working correctly, not data loss, and it triggered a full false-alarm
 * re-ingest on every single audit cycle. Real data loss (e.g. an unrelated
 * rollback wiping rows) is now detected the correct way: total
 * manapool_sales rows should only ever grow or hold steady over time, so a
 * meaningful DROP below the highest total ever recorded is the actual
 * signal, tracked via a simple high-water-mark in sync_state.
 */
const manapoolImportService = createManapoolImportService({
    getDb: () => db,
    getLedger: () => manapoolLedger,
    withImportLock: (tag, task) => withImportLock(tag, task),
    updateCounts,
    log: vLog,
    batchSize: MANAPOOL_BATCH_SIZE,
    deferInitialSalesIndexes: true,
});
const {
    countEntries: countManapoolEntries,
    restoreFromLedger: restoreManapoolFromLedger,
    recoverLedgerWrites: recoverManapoolLedgerWrites,
    recoverSalesIndexes: recoverManapoolSalesIndexes,
    ingestFile: ingestManapoolFile,
    recordImportAudit: recordManapoolImportAudit,
} = manapoolImportService;

const archiveSources = [
    {
        label: 'MTGJSON',
        dir: BACKUP_MTGJSON_DIR,
        ext: '.json.gz',
        jsonPath: 'data.*.cards.*',
        batchSize: MTGJSON_BATCH_SIZE,
        sql: UPSERT_FROM_MTGJSON_SQL,
        idOf: (card) => card && card.identifiers && card.identifiers.scryfallId,
        map: mapMtgjsonCardToRow,
    },
    {
        label: 'Scryfall',
        dir: BACKUP_SCRYFALL_DIR,
        ext: '.jsonl.gz',
        fileName: 'default-cards.jsonl.gz',
        format: 'jsonl',
        jsonPath: '*',
        batchSize: SCRYFALL_BATCH_SIZE,
        sql: UPSERT_FROM_SCRYFALL_SQL,
        idOf: (card) => card && card.id,
        map: mapScryfallCardToRow,
    },
];
const { rehydrateFromBackups, needsCardRehydration, restoreLedgerIfNeeded: restoreManapoolLedgerIfNeeded } = createBackupRehydrator({
    archiveSources,
    getDb: () => db,
    uuidRegex: UUID_RE,
    withTimeout,
    timeoutMs: BOOT_REHYDRATE_TIMEOUT_MS,
    ledger: manapoolLedger,
    restoreFromLedger: restoreManapoolFromLedger,
    isLedgerRestorePending: () => getSyncState('manapool_ledger_restore_state') === 'pending',
    isCardRestorePending: () => getSyncState('card_archive_restore_state') === 'pending',
    setCardRestoreState: (state) => setSyncState('card_archive_restore_state', state),
    stats,
    log: vLog,
    auditLog,
    updateCounts,
    rootDir: STORAGE_DIR,
});

const manapoolSyncService = createManapoolSyncService({
    tempDir: TMP_DIR,
    backupDir: BACKUP_MANAPOOL_DIR,
    sourceUrl: MANAPOOL_SINGLES_GZ,
    timeoutMs: DEFAULT_OP_TIMEOUT_MS,
    transfers,
    downloadAtomic,
    todayStamp,
    getSyncState,
    setSyncState,
    stats,
    updateUI,
    addHistory,
    formatBytes,
    log: vLog,
    auditLog,
    ingestFile: ingestManapoolFile,
    recordImportAudit: recordManapoolImportAudit,
    getCompletedImport: (date) => db.prepare(
        "SELECT file_entry_count, imported_count FROM import_audit WHERE date = ? AND source = 'manapool' AND status = 'complete' AND skipped_count = 0"
    ).get(date),
    updateCounts,
    rootDir: STORAGE_DIR,
});
const {
    downloadArchive: downloadManapoolArchive,
    runSync: runManapoolSync,
} = manapoolSyncService;

const auditManapoolCompleteness = createManapoolCompletenessAuditor({
    backupDir: BACKUP_MANAPOOL_DIR,
    todayStamp,
    getDb: () => db,
    getCountsSnapshotAt: () => statsCountsSnapshotAt,
    getSyncState,
    setSyncState,
    stats,
    countEntries: countManapoolEntries,
    ingestFile: ingestManapoolFile,
    recordImportAudit: recordManapoolImportAudit,
    log: vLog,
    auditLog,
});



const { runSelfAudit } = createSelfAuditService({
    getDb: () => db,
    initDatabase,
    runCardRepair,
    checkIntegrity: () => repairPool.query({ operation: 'integrity' }),
    withImportLock,
    auditManapoolCompleteness,
    updateCounts,
    trimAuditLog,
    stats,
    log: vLog,
    auditLog,
});
// ============================================================================
// SECTION 12: SCRYFALL BULK DATA + RULINGS + TAGGER (oracle_tags/art_tags)
// ============================================================================
// BUGFIX (found via live testing): Scryfall bulk-data listing entries do NOT
// have a `download_uri` field — the real field is `jsonl_download_uri`, and
// critically, every bulk file is GZIP-COMPRESSED NEWLINE-DELIMITED JSON
// (JSONL), not a plain JSON array as originally assumed. `downloadAtomic`
// was calling `fetch(undefined)` (hence "Failed to parse URL from
// undefined") and, had the URL been right, would still have handed a
// JSON-array parser a `.jsonl.gz` file it can't read. Fixed with the
// dedicated gzip+JSONL streaming helper in Section 1B.
//
// ALSO FIXED: Tagger tag data does NOT come from an unofficial GraphQL
// endpoint (confirmed to no longer exist / never reliably did) — it is
// published as two OFFICIAL bulk-data types, `oracle_tags` and `art_tags`,
// each a JSONL stream of Tag Objects with a `taggings` array linking the
// tag to cards via `oracle_id` (oracle_tags) or `illustration_id`
// (art_tags). That's what's implemented here; the old GraphQL-guessing
// code has been removed entirely.
//
// STRUCTURE: all four bulk types followed an identical nine-step recipe
// (check listing -> compare updated_at -> skip or download with progress ->
// record history -> transactional ingest -> record updated_at -> set
// status -> audit-log -> swallow errors into a status field). That recipe
// now lives once in syncScryfallBulk(); each type below declares only what
// is genuinely different about it, which is its ingest step and its labels.
const SCRYFALL_BULK_JOBS = createScryfallBulkJobs({
    getDb: () => db,
    upsertCardTags,
    log: vLog,
    updateCounts,
    deferInitialCardIndexes: true,
    cardBatchSize: SCRYFALL_BATCH_SIZE,
    rulingsBatchSize: SCRYFALL_BATCH_SIZE,
    tagBatchSize: TAG_BATCH_SIZE,
});
const scryfallBulkSyncService = createScryfallBulkSyncService({
    listingUrl: SCRYFALL_BULK_LIST_API,
    jobs: SCRYFALL_BULK_JOBS,
    retryAsync,
    backupDir: BACKUP_SCRYFALL_DIR,
    todayStamp,
    transfers,
    downloadAtomic,
    timeoutMs: DEFAULT_OP_TIMEOUT_MS,
    addHistory,
    formatBytes,
    log: vLog,
    rootDir: STORAGE_DIR,

    withImportLock,
    getSyncState,
    setSyncState,
    stats,
    updateUI,
    auditLog,
    updateCounts,
});
const runScryfallBulkSync = (force = false) => scryfallBulkSyncService.runAll(force);
// ============================================================================
// SECTION 13: LAZY SCRYFALL ENRICHMENT + PERMANENT LOW-RATE TRICKLE WORKER
// ============================================================================
const fetchSingleCardFromScryfall = createScryfallCardClient({
    limiter: scryfallApiLimiter,
    sleepImpl: sleep,
});
// Cold searches and card details stay available until the first bulk import completes.
const pendingColdCards = new Set();
let coldBulkDb = null;
let coldBulkReady = false;
function isLocalFtsReady() {
    return ftsSearchReady && (coldBulkReady || !db || getSyncState('fts_rebuild_state') !== 'pending');
}
function initializeColdBulkState() {
    if (coldBulkDb === db) return;
    coldBulkDb = db;
    coldBulkReady = false;
    if (db) {
        // Existing databases remain local-first even when they predate sync markers.
        try {
            coldBulkReady = !!getSyncState('scryfall_bulk_updated_at') || (!getSyncState('scryfall_bootstrap_pending') && !!db.prepare('SELECT 1 FROM cards LIMIT 1').get());
        } catch { /* retry on the next check */ }
    }
}
const coldScryfall = createColdScryfallService({
    isReady() {
        if (coldBulkDb !== db) initializeColdBulkState();
        if (!coldBulkReady && db) coldBulkReady = !!getSyncState('scryfall_bulk_updated_at');
        return coldBulkReady;
    },
    enabled: process.env.MTG_SCRYFALL_LIVE_SEARCH !== '0',
    limiter: scryfallApiLimiter,
    fetchCard: fetchSingleCardFromScryfall,
    cacheCard(card) {
        if (pendingColdCards.size >= 128 || pendingColdCards.has(card.id) || ingestRestartSuppressed) return;
        if (ingestWorkerHost.postMessage({ type: 'cache-card', card })) pendingColdCards.add(card.id);
    },
    onError: (error) => vLog('SCRYFALL_LIVE_ERR', error.message),
});

async function cacheScryfallCard(card) {
    if (!card || !UUID_RE.test(card.id)) return false;
    await withWriteLock(() => {
        if (!db) throw new Error('Database is unavailable');
        const row = mapScryfallCardToRow(card, 'live');
        const tags = deriveMetadataTags(card);
        db.transaction(() => {
            db.prepare(UPSERT_FROM_SCRYFALL_SQL).run(row);
            if (tags.length) upsertCardTags(row.scryfall_id, tags, 'metadata');
        })();
    });
    updateCounts();
    return true;
}
const enrichCardById = createCardEnricher({
    fetchCard: fetchSingleCardFromScryfall,
    getDb: () => db,
    withWriteLock,
    upsertCardTags,
    onEnriched: () => { stats.cardsEnrichedThisSession++; },
    updateCounts,
    log: vLog,
});

const enrichmentWorker = createEnrichmentWorker({
    getDb: () => db,
    isStopping: () => shuttingDown,
    enrichCard: enrichCardById,
    stats,
    updateUI,
    log: vLog,
    trickleIntervalMs: ENRICHMENT_TRICKLE_INTERVAL_MS,
    idleStepMs: ENRICH_IDLE_STEP_MS,
});
const runEnrichmentTrickleWorker = enrichmentWorker.run;
const queueForEnrichmentIfMissing = enrichmentWorker.queueIfMissing;
const imageCacheService = createImageCacheService({
    imageCacheDir: IMG_CACHE_DIR,
    writeImageChanges: writePool ? (change) => writePool.query(change) : undefined,
    imageBaseUrl: SCRYFALL_IMG_BASE,
    imageLimiter,
    transfers,
    getDb: () => db,
    withWriteLock,
    addHistory,
    formatBytes,
    log: vLog,
    updateCounts,
});
const {
    ensureGenericCardBack,
    ensureGenericCardBackPhoto,
    genericCardBackAssetPath,
    recordImageHit,
    fetchAndCacheImage,
    queueImagePreload,
} = imageCacheService;
// ============================================================================
// SECTION 16: EXPRESS HTTP SERVER & ROUTING
// ============================================================================
const app = express();
app.use(express.json());

// Resolve mounted URLs by their route or public-file suffix, without mount configuration.
app.use((req, res, next) => {
    const queryAt = req.url.indexOf('?');
    const pathname = queryAt < 0 ? req.url : req.url.slice(0, queryAt);
    const query = queryAt < 0 ? '' : req.url.slice(queryAt);
    for (const root of ['/api/', '/cache/', '/log']) {
        const position = pathname.lastIndexOf(root);
        if (position > 0) { req.url = pathname.slice(position) + query; return next(); }
    }
    if (pathname !== '/' && !pathname.startsWith('/api/') && !pathname.startsWith('/cache/')) {
        for (let position = pathname.indexOf('/', 1); position > 0; position = pathname.indexOf('/', position + 1)) {
            let relative;
            try { relative = decodeURIComponent(pathname.slice(position + 1)); }
            catch { return res.status(400).end(); }
            const candidate = path.resolve(PUBLIC_DIR, relative);
            if (candidate.startsWith(path.resolve(PUBLIC_DIR) + path.sep) && fsSync.existsSync(candidate) && fsSync.statSync(candidate).isFile()) {
                req.url = pathname.slice(position) + query;
                break;
            }
        }
    }
    next();
});

// --- route helpers ----------------------------------------------------------
// Every handler previously repeated the same try/catch -> 500 JSON, the same
// UUID validation, and the same "parse these TEXT columns as JSON, null on
// failure" loop. Three helpers, applied at each call site.

const jsonError = (res, status, error) => res.status(status).json({ success: false, error });

/** Wraps a handler so any throw becomes a logged 500 instead of an unhandled
 *  rejection that the supervisor would have to catch by restarting us. */
function route(handler) {
    return async (req, res) => {
        try {
            await handler(req, res);
        } catch (err) {
            vLog('API_ERR', `${req.method} ${req.path} failed: ${err.message}`);
            if (!res.headersSent) jsonError(res, 500, err.message);
        }
    };
}

// --- middleware -------------------------------------------------------------
app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
});

app.use((req, res, next) => {
    reqsThisSecond++;
    stats.totalRequests++;
    const startNano = process.hrtime.bigint();
    res.on('finish', () => {
        const durationMs = Number(process.hrtime.bigint() - startNano) / 1_000_000;
        if (res.statusCode >= 500) stats.status5xx++;
        else if (res.statusCode >= 400) stats.status4xx++;
        else stats.status2xx++;
        requestRing.push({ method: req.method, path: req.path, status: res.statusCode, ms: durationMs, ts: Date.now() });
        if (requestRing.length > REQUEST_RING_SIZE) requestRing.shift();
        tLog(req.method, req.path, res.statusCode, durationMs.toFixed(2));
    });
    next();
});

app.use('/api/admin', createAdminGuard(process.env.MTG_ADMIN_TOKEN));

// Keep the interface and in-memory diagnostics available while SQLite starts or recovers.
const databaseIndependentRoutes = new Set(['/api/health', '/api/stats', '/api/log']);
app.use((req, res, next) => {
    const requestPath = req.path.toLowerCase();
    const needsDb = (requestPath.startsWith('/api/') && !databaseIndependentRoutes.has(requestPath)) || requestPath.startsWith('/cache/');
    if (!db && needsDb) {
        res.set('Retry-After', '5');
        const message = 'Database temporarily unavailable. Please retry shortly.';
        if (requestPath === '/api/search') return res.status(503).json({ object: 'error', code: 'search_unavailable', details: message });
        return jsonError(res, 503, message);
    }
    next();
});

if (isMainThread) setInterval(() => {
    stats.rps = reqsThisSecond;
    stats.peakRps = Math.max(stats.peakRps, reqsThisSecond);
    reqsThisSecond = 0;
    updateUI();
}, 1000);

app.use(express.static(PUBLIC_DIR));

// --- routes -----------------------------------------------------------------
registerStatusRoutes(app, {
    stats, requestRing, getGeneration: () => dbGeneration,
    getReadiness: createReadinessReader({ getDb: () => db, isFtsReady: isLocalFtsReady, isLiveSearchAvailable: coldScryfall.available, stats }),
});

registerCardRoutes(app, {
    getDb: () => db, route, readCardId, parseJsonColumns, jsonError, queueForEnrichmentIfMissing,
    withSalesIndexes: createSalesIndexReadGuard(),
    readDump: dumpReadPool ? (cardId, options) => dumpReadPool.query({ cardId }, options) : undefined,
    dumpResponseMaxBytes: DUMP_RESPONSE_BUDGET_BYTES,
    readDetail: detailReadPool ? (cardId, { signal, salesLimit }) => detailReadPool.query({ cardId, salesLimit }, { signal }) : undefined,
    readSales: detailReadPool ? (cardId, { signal, limit, offset }) => detailReadPool.query({ cardId, operation: 'sales', limit, offset }, { signal }) : undefined,
    coldDetail: coldScryfall.detail,
    coldDump: coldScryfall.dump,
    log: vLog,
});

registerAdminRoutes(app, { route, jsonError, log: vLog, restore: () => restoreDatabaseWithWorkerStopped('manual-api-request'), dispatch: dispatchBackgroundAction });


registerImageCacheRoute(app, {
    getDb: () => db,
    route,
    readCardId,
    jsonError,
    log: vLog,
    stats,
    imageCacheDir: IMG_CACHE_DIR,
    imageCache: imageCacheService,
    queueForEnrichmentIfMissing,
});

registerSearchRoute(app, {
    getDb: () => db,
    ScryfallQuery,
    readSearch: readCoalescedSearch,
    isFtsSearchReady: isLocalFtsReady,
    coldSearch: (query, page) => coldScryfall.search(ScryfallQuery.extractModifiers(query), page),
    log: vLog,
});

registerLogRoutes(app, { logRing });

const indexPath = path.join(PUBLIC_DIR, 'index.html');
const hasFrontend = fsSync.existsSync(indexPath);

app.get(/.*/, (req, res) => {
    const originalPath = req.originalUrl.split('?')[0];
    if (hasFrontend && req.method === 'GET' && req.accepts('html') && originalPath !== '/' &&
        !originalPath.endsWith('/') && !path.extname(originalPath) && !originalPath.includes('/api/') && !originalPath.includes('/cache/')) {
        const query = req.originalUrl.slice(originalPath.length);
        return res.redirect(308, originalPath + '/' + query);
    }
    if (!hasFrontend) {
        res.send('<h1>MTG Oracle Daemon v4.0 (Bedrock)</h1><p>API is active. Drop your frontend in ./public/index.html</p>');
    } else {
        res.sendFile(indexPath);
    }
});

// ============================================================================
// SECTION 17: BOOTSTRAP & LIFECYCLE
// ============================================================================
const runForever = createPeriodicWorker({ isStopping: () => shuttingDown, sleep, log: vLog });

const startMtgJsonWorker = () => runForever('MTGJSON', () => checkMtgJsonSync(), { intervalMs: MTGJSON_SYNC_INTERVAL_MS });
const startScryfallWorker = () => runForever('SCRYFALL', () => runScryfallBulkSync(), { intervalMs: SCRYFALL_SYNC_INTERVAL_MS });
const startDiskAuditWorker = () => runForever('DISK_AUDIT', () => runDiskSpaceAudit(), { intervalMs: DISK_AUDIT_INTERVAL_MS, leading: true });
const startManapoolWorker = () => runForever('MANAPOOL', async () => {
    await runManapoolSync(manapoolForceFlag.force);
    manapoolForceFlag.force = false;
}, {
    intervalMs: MANAPOOL_SYNC_INTERVAL_MS,
    leading: true,
    retryDelayMs: MANAPOOL_RETRY_DELAY_MS,
    onSleep: () => vLog('MANAPOOL_SLEEP', `Sync cycle complete. Sleeping ${MANAPOOL_SYNC_INTERVAL_MS / 3600000}h until next run.`),
});

function postBackgroundAction(action) {
    const sent = ingestWorkerHost.postMessage({ type: 'action', action });
    if (!sent) vLog('IMPORT_WORKER_ERR', 'Could not dispatch ' + action + ': importer worker is unavailable.');
    return sent;
}

function dispatchBackgroundAction(action) {
    if (!ingestWorkerHost.hasWorker || ingestRestartSuppressed) {
        vLog('IMPORT_WORKER_ERR', 'Background importer is not ready for action: ' + action);
        return false;
    }
    return backgroundActionQueue.dispatch(action);
}

const ingestWorkerHost = createRestartingWorker({
    workerPath: path.join(__dirname, 'lib', 'ingest-worker.js'),
    options: { env: { ...process.env, MTG_SUPERVISED: '1', MTG_HEADLESS: '1' } },
    onMessage(message) {
        if (message.type === 'state') {
            mergeWorkerStats(stats, message.stats);
            backgroundTransfers = message.transfers || [];
            updateUI();
        } else if (message.type === 'history' && message.item) {
            addHistoryEntry(fileHistory, message.item, MAX_HISTORY);
            updateUI();
        } else if (message.type === 'log') {
            vLog(message.tag || 'IMPORT_WORKER', message.message || '');
        } else if (message.type === 'cached-card') {
            pendingColdCards.delete(message.id);
        } else if (message.type === 'ready') {
            backgroundActionQueue.start();
            vLog('IMPORT_WORKER', 'Background imports are running in a worker thread.');
        } else if (message.type === 'fatal') {
            vLog('IMPORT_WORKER_ERR', message.error || 'Importer worker failed.');
        }
    },
    onError(error) { vLog('IMPORT_WORKER_ERR', error.message); },
    onExit(code) {
        pendingColdCards.clear();
        backgroundActionQueue.stop();
        backgroundTransfers = [];
        updateUI();
        if (!shuttingDown && !ingestRestartSuppressed) {
            vLog('IMPORT_WORKER_ERR', 'Importer worker exited with code ' + code + '; retrying.');
        }
    },
});

function startIngestWorker() {
    if (!isMainThread || ingestWorkerHost.shouldRun || shuttingDown || ingestRestartSuppressed || ftsRebuildRequired) return;
    backgroundActionQueue.stop();
    ingestWorkerHost.start();
}

async function restoreDatabaseWithWorkerStopped(reason) {
    ingestRestartSuppressed = true;
    backgroundActionQueue.stop();
    await ingestWorkerHost.stop({ message: { type: 'shutdown' }, timeoutMs: 2000 });
    await quiesceDatabaseReaders();
    let restored = false;
    try {
        if (db) {
            try { db.close(); } finally { db = null; }
        }
        restored = await restoreFromBestAvailableSnapshot(reason);
    } finally {
        let ready = Boolean(db);
        if (!ready) ready = await initDatabase();
        if (ready) {
            loadStatsSnapshot();
            updateCounts();
        }
        ingestRestartSuppressed = false;
        if (ready) startIngestWorker();
        else vLog('DB_ERR', 'Database did not reopen after restore; importer remains stopped.');
    }
    return restored;
}

async function runImportWorker() {
    await ensureDirectories();
    ensureGenericCardBack();
    const databaseReady = await initDatabase(0, { recover: false, migrate: false });
    if (!databaseReady || !db) throw new Error('Importer worker could not open the initialized database.');
    if (!getSyncState('scryfall_bulk_updated_at') && !db.prepare('SELECT 1 FROM cards LIMIT 1').get()) {
        setSyncState('scryfall_bootstrap_pending', '1');
    }
    loadStatsSnapshot();
    const stateTimer = setInterval(publishWorkerState, 1000);
    if (stateTimer.unref) stateTimer.unref();
    const auditTimer = setInterval(() => {
        runSelfAudit().catch((error) => vLog('AUDIT_ERR', error.message));
    }, SELF_HEAL_INTERVAL_MS);
    if (auditTimer.unref) auditTimer.unref();

    ensureGenericCardBackPhoto().catch((error) => vLog('CACHE_ERR', error.message));
    // Give all initial Scryfall imports priority over peripheral writes.
    initialCardsReady = new Promise((resolve) => { resolveInitialCards = resolve; });
    const initialScryfall = runScryfallBulkSync()
        .then(() => vLog('SYSTEM', 'Initial Scryfall bulk check complete.'))
        .catch((error) => vLog('SCRYFALL_ERR', error.message))
        .finally(() => {
            finishInitialCards();
            void startScryfallWorker().catch((error) => vLog('SCRYFALL_ERR', error.message));
        });
    // Local archives are a fallback if Scryfall could not populate the card table.
    void initialScryfall.then(async () => {
        if (needsCardRehydration()) {
            await withImportLock('card_archive_rehydrate', () => withTimeout(rehydrateFromBackups(), BOOT_REHYDRATE_TIMEOUT_MS, 'boot-rehydrate'));
        }
    }).catch((error) => vLog('BOOT_WARN', 'Background card recovery failed: ' + error.message));
    // Recover sales under the write lock after the first card import has priority.
    void (async () => {
        if (initialCardsReady) await initialCardsReady;
        await recoverManapoolSalesIndexes();
        try { await recoverManapoolLedgerWrites(); }
        catch (error) { vLog('LEDGER_ERR', 'Pending ManaPool ledger recovery failed: ' + error.message); }
        await withImportLock('manapool_ledger_restore', () => restoreManapoolLedgerIfNeeded());
    })().catch((error) => vLog('MANAPOOL_ERR', 'Background sales recovery failed: ' + error.message));

    checkMtgJsonSync()
        .then(() => vLog('SYSTEM', 'Initial MTGJSON check complete.'))
        .catch((error) => vLog('MTGJSON_ERR', error.message))
        .finally(() => startMtgJsonWorker());
    startManapoolWorker().catch((error) => vLog('MANAPOOL_ERR', error.message));
    void initialScryfall.then(() => runEnrichmentTrickleWorker()).catch((error) => vLog('ENRICH_ERR', error.message));
    startDiskAuditWorker().catch((error) => vLog('DISK_AUDIT_ERR', error.message));

    if (parentPort) parentPort.postMessage({ type: 'ready' });
    publishWorkerState(true);
    vLog('SYSTEM', 'Background subsystems started in importer worker.');
}

function triggerBackgroundAction(action) {
    switch (action) {
        case 'mtgjson':
            checkMtgJsonSync(true).catch((error) => vLog('MTGJSON_ERR', error.message));
            return true;
        case 'manapool':
            manapoolForceFlag.force = true;
            return true;
        case 'scryfall':
            runScryfallBulkSync(true).catch((error) => vLog('SCRYFALL_ERR', error.message));
            return true;
        case 'heal':
            runSelfAudit({ deep: true }).catch((error) => vLog('AUDIT_ERR', error.message));
            return true;
        case 'diskspace':
            runDiskSpaceAudit().catch((error) => vLog('DISK_AUDIT_ERR', error.message));
            return true;
        case 'enrich':
            enrichmentWorker.request();
            return true;
        default:
            return false;
    }
}

let httpServer = null;

async function start() {
    vLog('SYSTEM', 'Starting MTGDB HTTP service.');
    httpServer = app.listen(...(BIND_HOST ? [PORT, BIND_HOST] : [PORT]), () => {
        vLog('SYSTEM', 'Express HTTP server listening on port ' + PORT + '.');
        sendToSupervisor({ type: 'ready' });
        waitForDatabase({
            initialize: async () => {
                await ensureDirectories();
                void ensureGenericCardBack();
                return (await initDatabase()) && !!db;
            },
            isStopping: () => shuttingDown,
            wait: sleep,
            onRetry: ({ delay, error }) => {
                stats.dbStatus = 'RETRYING (see logs)';
                vLog('DB_ERR', 'Database initialization failed; retrying in ' + delay + 'ms' + (error ? ': ' + error.message : '.'));
            },
        }).then((ready) => {
            if (!ready || shuttingDown) return;
            loadStatsSnapshot();
            searchReadPool?.warm().catch((error) => vLog('DB_SEARCH_WORKER_ERR', 'Search worker startup failed: ' + error.message));
            startIngestWorker();
        }).catch((error) => vLog('DB_ERR', 'Database startup retry failed: ' + error.message));
    });

    const statsRefreshTimer = setInterval(updateCounts, 15 * 60 * 1000);
    if (statsRefreshTimer.unref) statsRefreshTimer.unref();
    setInterval(persistStatsSnapshot, STATS_PERSIST_INTERVAL_MS);
}

async function gracefulShutdown(reason, intentional) {
    if (shuttingDown) return;
    shuttingDown = true;
    vLog('SYSTEM', `Graceful shutdown initiated (${reason}). Checkpointing database...`);
    if (intentional) sendToSupervisor({ type: 'shutdown-intentional' });

    const hardExitTimer = setTimeout(() => { try { process.exit(0); } catch (e) { /* noop */ } }, 5000);
    if (hardExitTimer.unref) hardExitTimer.unref();

    await runShutdownSteps([
        ['HTTP listener', () => closeHttpServer(httpServer)],
        ['action queue', () => backgroundActionQueue.stop()],
        ['importer', () => ingestWorkerHost.stop({ message: { type: 'shutdown' }, timeoutMs: 2000 })],
        ['snapshot restore', () => snapshotRestorer.close()],
        ['FTS rebuild', () => ftsRebuilder?.close()],
        ['card index maintenance', () => cardIndexTask?.close()],
        ['search workers', () => searchReadPool?.close()],
        ['dump workers', () => dumpReadPool?.close()],
        ['detail workers', () => detailReadPool?.close()],
        ['image audit workers', () => imageAuditReadPool?.close()],
        ['repair workers', () => repairPool?.close()],
        ['image hits', () => imageCacheService.closeImageHits()],
        ['audit writer', () => auditWriter.close()],
        ['stats snapshot', async () => { if (db) { await persistStatsSnapshot(); await persistStatsSnapshot(); } }],
        ['write workers', () => writePool?.close()],
        ['count workers', () => countsClient.close()],
        ['database checkpoint', () => db && db.pragma('wal_checkpoint(TRUNCATE)')],
        ['database close', () => db && db.close()],
    ], (name, error) => vLog('SHUTDOWN_ERR', name + ': ' + error.message));
    clearTimeout(hardExitTimer);
    process.exit(0);
}

/**
 * Behavior change from earlier versions, made possible BY the supervisor
 * (Section 0): rather than logging an uncaught exception/rejection and
 * trying to "carry on" — which is exactly how a previous version hung
 * completely silently after boot (a stream callback threw, killed its own
 * read loop without firing 'error'/'end', and the surrounding Promise hung
 * forever while the process technically stayed "alive") — we now log as
 * loudly as possible, make a best-effort attempt to checkpoint the
 * database, and exit. The supervisor detects the exit within milliseconds
 * and restarts a clean worker automatically. Node's own documentation
 * explicitly recommends NOT resuming normal operation after
 * 'uncaughtException' for exactly this reason: the process is in an
 * undefined state, and pretending otherwise is how invisible hangs happen.
 */
let crashing = false;
function emergencyExit(reason, err) {
    if (crashing) return;
    crashing = true;
    stats.restartNotice = `Recovering from: ${reason} — supervisor will restart automatically.`;
    try { updateUI(); } catch (e) { /* noop */ }
    try { auditLog('CRITICAL', 'SYSTEM_CRITICAL', `${reason}: ${err && err.stack ? err.stack : String(err)}`); } catch (e) { /* noop */ }
    console.error(`[CRITICAL] ${reason}:`, err);
    try { ingestWorkerHost.stop().catch(() => {}); } catch (e) { /* best effort */ }
    try { snapshotRestorer.close(); } catch (e) { /* best effort */ }
    try { ftsRebuilder?.close(); cardIndexTask?.close(); } catch (e) { /* best effort */ }
    try { searchReadPool?.close(); } catch (e) { /* best effort */ }
    try { dumpReadPool?.close(); } catch (e) { /* best effort */ }
    try { detailReadPool?.close(); } catch (e) { /* best effort */ }
    try { imageAuditReadPool?.close(); repairPool?.close(); } catch (e) { /* best effort */ }
    try { imageCacheService.resetImageHits(); auditWriter.close().finally(() => writePool?.close()); } catch (e) { /* best effort */ }
    try { countsClient.close(); } catch (e) { /* best effort */ }
    try { if (db) { db.pragma('wal_checkpoint(PASSIVE)'); db.close(); } } catch (e) { /* best effort */ }
    setTimeout(() => process.exit(1), 300);
}

module.exports = {
    runImportWorker,
    triggerBackgroundAction,
    cacheScryfallCard,
    requestWorkerShutdown: () => { shuttingDown = true; void repairPool.close(); },
};

if (isMainThread && require.main === module) {
    process.on('uncaughtException', (err) => emergencyExit('Uncaught Exception', err));
    process.on('unhandledRejection', (reason) => emergencyExit('Unhandled Rejection', reason));
    if (typeof process.send === 'function') {
        process.on('message', (message) => {
            if (message && message.type === 'shutdown') void gracefulShutdown(message.signal || 'supervisor', true);
        });
        process.on('disconnect', () => { void gracefulShutdown('supervisor disconnected', false); });
    }
    process.on('SIGINT', () => gracefulShutdown('SIGINT', true));
    process.on('SIGTERM', () => gracefulShutdown('SIGTERM', true));
    start();
}
