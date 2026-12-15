'use strict';

const pathDefault = require('node:path');
const fsDefault = require('node:fs/promises');
const { SCRYFALL_USER_AGENT } = require('./scryfall-card-client');

function createScryfallBulkSyncService({
    fetchImpl = fetch,
    listingUrl,
    jobs,
    retryAsync,
    path = pathDefault,
    fs = fsDefault,
    backupDir,
    todayStamp,
    transfers,
    downloadAtomic,
    timeoutMs,
    addHistory,
    formatBytes,
    log,
    rootDir,

    withImportLock,
    getSyncState,
    setSyncState,
    stats,
    updateUI,
    auditLog,
    updateCounts,
    now = Date.now,
}) {
    async function getBulkObjectInfo(type) {
        const response = await fetchImpl(listingUrl, {
            headers: { 'User-Agent': SCRYFALL_USER_AGENT, 'Accept': 'application/json' },
        });
        if (!response.ok) throw new Error('HTTP ' + response.status + ' fetching bulk-data listing');
        const json = await response.json();
        const entry = Array.isArray(json.data) ? json.data.find((item) => item.type === type) : null;
        if (!entry) throw new Error('No bulk-data entry found for type "' + type + '"');
        if (!entry.jsonl_download_uri) throw new Error('Bulk-data entry "' + type + '" has no jsonl_download_uri');
        return entry;
    }

    async function syncBulk(job, force = false) {
        const setState = (value) => {
            if (!job.statusField) return;
            stats[job.statusField] = value;
            updateUI();
        };

        try {
            setState('Checking');
            const info = await retryAsync(() => getBulkObjectInfo(job.type), {
                label: job.type + ' listing',
                onRetry: (message) => log('RETRY', message),
            });

            if (!force && getSyncState(job.stateKey) === info.updated_at) {
                setState('Up to Date');
                if (job.upToDateLog) log('SCRYFALL', job.upToDateLog);
                return false;
            }

            setState('Downloading');
            const directory = path.join(backupDir, todayStamp());
            await fs.mkdir(directory, { recursive: true });
            const archivePath = path.join(directory, job.fileName);

            const download = await transfers.run(job.type, job.label, (onProgress) =>
                retryAsync(() => downloadAtomic(info.jsonl_download_uri, archivePath, { timeoutMs, onProgress }), {
                    label: job.type + ' download',
                    onRetry: (message) => log('RETRY', message),
                }));

            addHistory(job.label, formatBytes(download.bytes));
            log('SCRYFALL_DL_SUCCESS', 'Downloaded and verified ' + formatBytes(download.bytes) + ' -> ' + path.relative(rootDir, archivePath) + '.');

            if (job.writeSha) {
                const sha = download && download.sha256;
                if (!sha) throw new Error('Atomic download did not return a SHA256 for ' + job.type + '.');
                await fs.writeFile(archivePath + '.sha256', sha + '\n');
            }

            setState('Ingesting');
            await withImportLock(job.guardTag, () => job.ingest(archivePath));

            setSyncState(job.stateKey, info.updated_at);
            if (job.lastSyncStateKey) setSyncState(job.lastSyncStateKey, String(now()));
            if (job.lastSyncStatsField) stats[job.lastSyncStatsField] = now();
            setState('Idle (Synced)');
            auditLog('INFO', job.auditTag + '_SUCCESS', job.label + ' sync completed successfully.');
            return true;
        } catch (error) {
            transfers.end(job.type);
            setState('Error (will retry)');
            auditLog('ERROR', job.auditTag + '_ERR', job.label + ' sync failure: ' + error.message);
            return false;
        }
    }

    async function runAll(force = false) {
        log('STAGE1_SCRYFALL', 'Checking Scryfall bulk-data listing (default_cards, rulings, oracle_tags, art_tags)');
        for (const job of jobs) await syncBulk(job, force);
        updateCounts();
    }

    return { getBulkObjectInfo, syncBulk, runAll };
}

module.exports = { createScryfallBulkSyncService };