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
    recordImportAudit,
    getCompletedImport = () => null,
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

            if (!needDownload) {
                const stat = fsSync.statSync(singlesPath);
                const signature = stat.size + ':' + stat.mtimeMs;
                const completed = getSyncState('manapool_last_date') === today &&
                    getSyncState('manapool_archive_signature') === signature && getCompletedImport(today);
                if (completed) {
                    stats.manapoolFileEntries = completed.file_entry_count;
                    stats.manapoolImportedEntries = completed.imported_count;
                    stats.manapoolIntegrityStatus = 'OK';
                    stats.manapoolState = 'Up to Date';
                    stats.lastManapoolSyncAt = Number(getSyncState('manapool_last_sync')) || 0;
                    log('MANAPOOL_CACHE', 'Verified same-day import already complete; skipping archive replay.');
                    updateUI();
                    return;
                }
            }

            // A failed or interrupted import must never leave a reusable signature.
            setSyncState('manapool_archive_signature', '');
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

            const initialStat = fsSync.statSync(singlesPath);
            const result = await ingestFile(singlesPath, today);
            const auditRecorded = recordImportAudit(today, result.fileEntries, result);
            stats.manapoolFileEntries = result.fileEntries;
            stats.manapoolImportedEntries = result.cardsScanned;
            stats.manapoolIntegrityStatus = result.cleanEnd && result.cardsScanned >= result.fileEntries
                ? 'OK'
                : 'Needs re-check (will self-heal next audit)';

            setSyncState('manapool_last_date', today);
            setSyncState('manapool_last_sync', String(now()));
            if (auditRecorded && result.cleanEnd && result.recordErrors === 0 && result.cardsScanned >= result.fileEntries) {
                const stat = fsSync.statSync(singlesPath);
                if (stat.size === initialStat.size && stat.mtimeMs === initialStat.mtimeMs) {
                    setSyncState('manapool_archive_signature', stat.size + ':' + stat.mtimeMs);
                }
            }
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