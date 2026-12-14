'use strict';

const pathDefault = require('node:path');
const fsDefault = require('node:fs/promises');
const fsSyncDefault = require('node:fs');
const zlibDefault = require('node:zlib');
const { pipeline: pipelineDefault } = require('node:stream/promises');

function createManapoolSyncService({
    path = pathDefault,
    fs = fsDefault,
    fsSync = fsSyncDefault,
    zlib = zlibDefault,
    pipeline = pipelineDefault,
    tempDir,
    backupDir,
    sourceUrl,
    timeoutMs,
    transfers,
    downloadAtomic,
    now = Date.now,
    todayStamp,
    getSyncState,
    setSyncState,
    stats,
    updateUI,
    addHistory,
    formatBytes,
    log,
    auditLog,
    ingestFile,
    countEntries,
    recordImportAudit,
    updateCounts,
    rootDir,
}) {
    async function downloadArchive(destJsonPath) {
        const rawGzTmp = path.join(tempDir, 'manapool_raw_' + now() + '.json.gz');
        const download = await transfers.run('manapool', 'ManaPool Catalog', (onProgress) =>
            downloadAtomic(sourceUrl, rawGzTmp, { timeoutMs, onProgress }));

        const destTmp = destJsonPath + '.part';
        try {
            await pipeline(fsSync.createReadStream(rawGzTmp), zlib.createGunzip(), fsSync.createWriteStream(destTmp));
            await fs.rename(destTmp, destJsonPath);
        } finally {
            await fs.unlink(rawGzTmp).catch(() => {});
            await fs.unlink(destTmp).catch(() => {});
        }
        return download;
    }

    async function runSync(force = false) {
        try {
            const today = todayStamp();
            const dayDirectory = path.join(backupDir, today);
            await fs.mkdir(dayDirectory, { recursive: true });
            const singlesPath = path.join(dayDirectory, 'singles.json');

            const forceRedownload = getSyncState('manapool_force_redownload') === today;
            let needDownload = force || forceRedownload || !fsSync.existsSync(singlesPath);
            if (!needDownload && fsSync.statSync(singlesPath).size < 1024 * 1024) needDownload = true;

            if (needDownload) {
                log('STAGE1_MANAPOOL', 'Initialize ManaPool GZ Download & Decompression (atomic)');
                stats.manapoolState = 'Downloading'; updateUI();
                const download = await downloadArchive(singlesPath);
                addHistory('ManaPool Archive', formatBytes(download.bytes));
                log('MANAPOOL_DL_SUCCESS', 'Archived original-format catalog to ' + path.relative(rootDir, singlesPath) + ' (' + formatBytes(fsSync.statSync(singlesPath).size) + ').');
                setSyncState('manapool_force_redownload', '');
            } else {
                log('MANAPOOL_CACHE', 'Existing archive for ' + today + ' looks present and non-trivial in size; skipping re-download.');
            }

            log('STAGE2_MANAPOOL', 'Stream-Parse & Transactional Sales Ingestion');
            stats.manapoolState = 'Parsing & Ingesting'; updateUI();

            const result = await ingestFile(singlesPath, today);
            const countResult = await countEntries(singlesPath);
            recordImportAudit(today, countResult.count, result);
            stats.manapoolFileEntries = countResult.count;
            stats.manapoolImportedEntries = result.cardsScanned;
            stats.manapoolIntegrityStatus = countResult.cleanEnd && result.cardsScanned >= countResult.count
                ? 'OK'
                : 'Needs re-check (will self-heal next audit)';

            setSyncState('manapool_last_date', today);
            setSyncState('manapool_last_sync', String(now()));
            stats.manapoolState = 'Idle (+' + result.newSalesAdded + ' today)';
            stats.lastManapoolSyncAt = now();
            updateUI();
            auditLog('INFO', 'MANAPOOL_SUCCESS', 'ManaPool sync complete for ' + today + ': ' + result.cardsScanned + ' scanned, ' + result.newSalesAdded + ' new, ' + result.dupesSkipped + ' dupes culled, ' + result.recordErrors + ' malformed skipped.');
            updateCounts();
        } catch (error) {
            transfers.end('manapool');
            stats.manapoolState = 'Error (will retry)'; updateUI();
            auditLog('ERROR', 'MANAPOOL_ERR', 'Worker exception: ' + error.message);
            throw error;
        }
    }

    return { downloadArchive, runSync };
}

module.exports = { createManapoolSyncService };