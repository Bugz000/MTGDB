'use strict';

const STATS_SNAPSHOT_KEY = 'stats_snapshot_v1';
const STATS_PERSIST_FIELDS = [
    'totalRequests', 'cacheHits', 'cacheMisses',
    'snapshotsTaken', 'rollbacksPerformed', 'healActionsTaken',
    'patchedFromBackup', 'cardsEnrichedThisSession',
    'lastAuditAt', 'lastAuditStatus',
];
const SYNC_TIMESTAMP_FIELDS = {
    mtgjson_last_sync: 'lastMtgjsonSyncAt',
    manapool_last_sync: 'lastManapoolSyncAt',
    scryfall_bulk_last_sync: 'lastScryfallSyncAt',
};

function createStatsPersistence({
    getSyncState,
    setSyncState,
    stats,
    log,
    isReady = () => true,
    snapshotKey = STATS_SNAPSHOT_KEY,
    persistFields = STATS_PERSIST_FIELDS,
    timestampFields = SYNC_TIMESTAMP_FIELDS,
}) {
    let pending = null;
    function persistStatsSnapshot() {
        if (!isReady()) return;
        if (pending) return pending;
        try {
            const snapshot = {};
            for (const key of persistFields) snapshot[key] = stats[key];
            const result = setSyncState(snapshotKey, JSON.stringify(snapshot));
            if (result && typeof result.then === 'function') {
                pending = Promise.resolve(result)
                    .catch((error) => log('STATS_PERSIST_ERR', 'Failed to persist stats snapshot: ' + error.message))
                    .finally(() => { pending = null; });
                return pending;
            }
        } catch (error) {
            log('STATS_PERSIST_ERR', 'Failed to persist stats snapshot: ' + error.message);
        }
    }

    function loadStatsSnapshot() {
        try {
            for (const [stateKey, statsField] of Object.entries(timestampFields)) {
                const value = getSyncState(stateKey);
                if (value) stats[statsField] = parseInt(value, 10);
            }

            const raw = getSyncState(snapshotKey);
            if (!raw) {
                log('BOOT', 'No persisted stats snapshot found (first run, or an older database predating this feature) — cumulative counters start fresh.');
                return;
            }
            const snapshot = JSON.parse(raw);
            for (const key of persistFields) {
                if (snapshot[key] !== undefined && snapshot[key] !== null) stats[key] = snapshot[key];
            }
            log('BOOT', 'Restored persisted stats from a previous run: ' + stats.totalRequests.toLocaleString() + ' lifetime requests, ' + stats.cacheHits.toLocaleString() + ' cache hits, last audit ' + (stats.lastAuditStatus || 'unknown') + '.');
        } catch (error) {
            log('STATS_PERSIST_ERR', 'Failed to restore stats snapshot (starting fresh): ' + error.message);
        }
    }

    return { persistStatsSnapshot, loadStatsSnapshot };
}

module.exports = { STATS_SNAPSHOT_KEY, STATS_PERSIST_FIELDS, SYNC_TIMESTAMP_FIELDS, createStatsPersistence };