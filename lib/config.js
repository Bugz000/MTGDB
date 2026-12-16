'use strict';

const path = require('path');

function loadConfig({ rootDir = path.resolve(__dirname, '..'), env = process.env } = {}) {
    const PORT = env.PORT || 3000;
    const BIND_HOST = env.MTG_HOST || undefined;
    const DISK_BUDGET_GB = env.DISK_BUDGET_GB || 50;
    const ROOT_DIR = rootDir;
    const STORAGE_DIR = path.resolve(env.MTG_STORAGE_DIR || ROOT_DIR);
    const CACHE_DIR = path.join(STORAGE_DIR, 'cache');
    const IMG_CACHE_DIR = path.join(CACHE_DIR, 'images');
    const TMP_DIR = path.join(CACHE_DIR, 'tmp');
    const BACKUP_DIR = path.join(STORAGE_DIR, 'backup');
    const BACKUP_MTGJSON_DIR = path.join(BACKUP_DIR, 'MTGJSON');
    const BACKUP_MANAPOOL_DIR = path.join(BACKUP_DIR, 'ManaPool');
    const MANAPOOL_LEDGER_PATH = path.join(BACKUP_MANAPOOL_DIR, 'all_sales_ledger.jsonl');
    const BACKUP_SCRYFALL_DIR = path.join(BACKUP_DIR, 'Scryfall');
    const BACKUP_SNAPSHOT_DIR = path.join(BACKUP_DIR, 'snapshots');
    const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
    const DB_PATH = env.MTG_DB_PATH ? path.resolve(env.MTG_DB_PATH) : path.join(CACHE_DIR, 'cards.db');
    const SNAPSHOT_MANIFEST_PATH = path.join(BACKUP_SNAPSHOT_DIR, 'manifest.json');

    const MTGJSON_API = env.MTGJSON_API_URL || 'https://mtgjson.com/api/v5/AllPrintings.json';
    const MTGJSON_SHA_API = env.MTGJSON_SHA_URL || 'https://mtgjson.com/api/v5/AllPrintings.json.sha256';
    const MANAPOOL_SINGLES_GZ = env.MANAPOOL_SINGLES_URL || 'https://storage.googleapis.com/manapool-prod-catalog/singles.json.gz';
    const SCRYFALL_BULK_LIST_API = env.SCRYFALL_BULK_LIST_URL || 'https://api.scryfall.com/bulk-data';
    const SCRYFALL_IMG_BASE = 'https://cards.scryfall.io';

    const MTGJSON_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;
    const MANAPOOL_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;
    const SCRYFALL_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;
    const SELF_HEAL_INTERVAL_MS = 60 * 60 * 1000;
    const statsInterval = Number(env.MTG_STATS_PERSIST_INTERVAL_MS);
    const STATS_PERSIST_INTERVAL_MS = Number.isSafeInteger(statsInterval) && statsInterval >= 1000 && statsInterval <= 3600000
        ? statsInterval : 30 * 1000;
    const dumpBudgetMb = Number(env.MTG_DUMP_RESPONSE_BUDGET_MB);
    const DUMP_RESPONSE_BUDGET_BYTES = (Number.isSafeInteger(dumpBudgetMb) && dumpBudgetMb >= 1 && dumpBudgetMb <= 1024 ? dumpBudgetMb : 64) * 1024 * 1024;
    const ENRICHMENT_TRICKLE_INTERVAL_MS = 2500;
    const HEARTBEAT_INTERVAL_MS = 10000;
    const SNAPSHOT_RETENTION_COUNT = 10;
    const AUDIT_LOG_RETENTION_ROWS = 50000;

    const configuredMtgjsonBatchSize = Number(env.MTGJSON_BATCH_SIZE);
    const MTGJSON_BATCH_SIZE = Number.isSafeInteger(configuredMtgjsonBatchSize) &&
        configuredMtgjsonBatchSize >= 1 && configuredMtgjsonBatchSize <= 10000
        ? configuredMtgjsonBatchSize : 10000;
    const MANAPOOL_BATCH_SIZE = 25_000;
    const SCRYFALL_BATCH_SIZE = 2500;
    const MAX_DEBUG_SAMPLE_BYTES = 600;

    const IMG_MAX_CONCURRENT_FETCHES = 6;
    const IMG_MIN_INTERVAL_MS = 60;
    const SCRYFALL_API_MIN_INTERVAL_MS = 120;
    const SCRYFALL_API_MAX_CONCURRENT = 4;

    const REQUEST_RING_SIZE = 400;
    const MAX_HISTORY = 8;

    const DEFAULT_OP_TIMEOUT_MS = 2 * 60 * 60 * 1000;
    const BOOT_REHYDRATE_TIMEOUT_MS = 20 * 60 * 1000;

    const DISK_BUDGET_TOTAL_BYTES = Math.round((parseFloat(DISK_BUDGET_GB) || 8) * 1024 * 1024 * 1024);
    const DISK_BUDGET_CACHE_PERCENT = Math.min(1, Math.max(0, parseFloat(env.DISK_BUDGET_CACHE_PERCENT) || 0.80));
    const DISK_BUDGET_CACHE_BYTES = Math.floor(DISK_BUDGET_TOTAL_BYTES * DISK_BUDGET_CACHE_PERCENT);
    const DISK_BUDGET_ARCHIVE_BYTES = DISK_BUDGET_TOTAL_BYTES - DISK_BUDGET_CACHE_BYTES;
    const DISK_AUDIT_INTERVAL_MS = 5 * 60 * 1000;
    const DISK_AUDIT_TARGET_FRACTION = 0.92;

    const TAG_BATCH_SIZE = 5000;
    const MANAPOOL_RETRY_DELAY_MS = 5 * 60 * 1000;
    const ENRICH_IDLE_STEP_MS = 10000;
    const LOG_BUFFER_MAX = 2000;

    return {
        PORT, BIND_HOST, DISK_BUDGET_GB, ROOT_DIR, STORAGE_DIR, CACHE_DIR, IMG_CACHE_DIR, TMP_DIR,
        BACKUP_DIR, BACKUP_MTGJSON_DIR, BACKUP_MANAPOOL_DIR, MANAPOOL_LEDGER_PATH,
        BACKUP_SCRYFALL_DIR, BACKUP_SNAPSHOT_DIR, PUBLIC_DIR, DB_PATH, SNAPSHOT_MANIFEST_PATH,
        MTGJSON_API, MTGJSON_SHA_API, MANAPOOL_SINGLES_GZ, SCRYFALL_BULK_LIST_API, SCRYFALL_IMG_BASE,
        MTGJSON_SYNC_INTERVAL_MS, MANAPOOL_SYNC_INTERVAL_MS, SCRYFALL_SYNC_INTERVAL_MS,
        SELF_HEAL_INTERVAL_MS, STATS_PERSIST_INTERVAL_MS, DUMP_RESPONSE_BUDGET_BYTES, ENRICHMENT_TRICKLE_INTERVAL_MS,
        HEARTBEAT_INTERVAL_MS, SNAPSHOT_RETENTION_COUNT, AUDIT_LOG_RETENTION_ROWS,
        MTGJSON_BATCH_SIZE, MANAPOOL_BATCH_SIZE, SCRYFALL_BATCH_SIZE, MAX_DEBUG_SAMPLE_BYTES,
        IMG_MAX_CONCURRENT_FETCHES, IMG_MIN_INTERVAL_MS, SCRYFALL_API_MIN_INTERVAL_MS,
        SCRYFALL_API_MAX_CONCURRENT, REQUEST_RING_SIZE, MAX_HISTORY, DEFAULT_OP_TIMEOUT_MS,
        BOOT_REHYDRATE_TIMEOUT_MS, DISK_BUDGET_TOTAL_BYTES, DISK_BUDGET_CACHE_PERCENT,
        DISK_BUDGET_CACHE_BYTES, DISK_BUDGET_ARCHIVE_BYTES, DISK_AUDIT_INTERVAL_MS,
        DISK_AUDIT_TARGET_FRACTION, TAG_BATCH_SIZE, MANAPOOL_RETRY_DELAY_MS,
        ENRICH_IDLE_STEP_MS, LOG_BUFFER_MAX,
    };
}

module.exports = { loadConfig, ...loadConfig() };
