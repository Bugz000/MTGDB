'use strict';

const pathDefault = require('node:path');
const fsDefault = require('node:fs/promises');

function createMtgjsonSyncService({
    fetchImpl = fetch,
    apiUrl,
    shaUrl,
    tempDir,
    backupDir,
    fs = fsDefault,
    path = pathDefault,
    formatBytes,
    todayStamp,
    now = Date.now,
    transfers,
    downloadAtomic,
    archiveGzipped,
    getSyncState,
    setSyncState,
    stats,
    updateUI,
    addHistory,
    log,
    auditLog,
    withImportLock,
    ingestFile,
    updateCounts,
    timeoutMs,
    rootDir,
}) {
    return async function checkMtgJsonSync(force = false) {
        let tmpPath = null;
        try {
            log('STAGE1_MTGJSON', 'Initialize MTGJSON Sync Protocol & SHA256 Verification');
            stats.mtgjsonState = 'Checking SHA'; updateUI();

            const resSha = await fetchImpl(shaUrl);
            if (!resSha.ok) throw new Error('HTTP ' + resSha.status + ' fetching remote sha256');
            const remoteSha = (await resSha.text()).trim().split(/\s+/)[0];
            log('MTGJSON_NET', 'Remote SHA acquired: ' + remoteSha);

            if (!force && getSyncState('mtgjson_sha256') === remoteSha) {
                stats.mtgjsonState = 'Up to Date'; updateUI();
                log('MTGJSON', 'Local dataset SHA matches remote. Skipping download — no changes upstream.');
                return;
            }

            log('STAGE2_MTGJSON', 'Fetch Master Payload (atomic: temp -> verify -> rename)');
            stats.mtgjsonState = 'Downloading'; updateUI();

            const today = todayStamp();
            const backupDayDir = path.join(backupDir, today);
            tmpPath = path.join(tempDir, 'AllPrintings_' + now() + '.json');

            const dlResult = await transfers.run('mtgjson', 'MTGJSON Master', (onProgress) =>
                downloadAtomic(apiUrl, tmpPath, { timeoutMs, onProgress }));

            addHistory('MTGJSON Master', formatBytes(dlResult.bytes));
            log('MTGJSON_DL_SUCCESS', 'Download verified complete (' + formatBytes(dlResult.bytes) + '). Computed SHA256: ' + dlResult.sha256);

            if (dlResult.sha256 !== remoteSha) {
                auditLog('ERROR', 'MTGJSON_SHA_MISMATCH', 'Downloaded SHA256 (' + dlResult.sha256 + ') does not match published (' + remoteSha + '). Refusing to ingest a payload we can\'t verify.');
                await fs.unlink(tmpPath).catch(() => {});
                stats.mtgjsonState = 'SHA Mismatch (Aborted)'; updateUI();
                return;
            }
            log('MTGJSON_VERIFY_OK', 'SHA256 verified against MTGJSON-published hash. Payload is trusted.');

            log('STAGE3_MTGJSON', 'Archiving verified payload (gzip) before ingestion');
            await fs.mkdir(backupDayDir, { recursive: true });
            const gzBackupPath = path.join(backupDayDir, 'AllPrintings.json.gz');
            try {
                const archived = await archiveGzipped(tmpPath, gzBackupPath);
                log('MTGJSON_ARCHIVE', 'Backup archived to ' + path.relative(rootDir, gzBackupPath) + ' (' + formatBytes(archived.bytes) + ').');
            } catch (archiveErr) {
                log('MTGJSON_ARCHIVE_ERR', 'Failed to archive payload before ingest (continuing with ingest anyway, but this backup cycle\'s archive is missing): ' + archiveErr.message);
            }

            log('STAGE4_MTGJSON', 'Stream-Parse & DB Batch Ingestion');
            stats.mtgjsonState = 'Ingesting Data'; updateUI();
            const syncId = 'mtgjson_' + now();

            await withImportLock('mtgjson_ingest', () => ingestFile(tmpPath, syncId));

            await fs.unlink(tmpPath).catch((error) => log('MTGJSON_CLEANUP_WARN', 'Could not remove temp file: ' + error.message));

            setSyncState('mtgjson_sha256', remoteSha);
            setSyncState('mtgjson_last_sync', String(now()));
            stats.mtgjsonState = 'Idle (Synced)';
            stats.lastMtgjsonSyncAt = now();
            updateUI();
            auditLog('INFO', 'MTGJSON_SUCCESS', 'MTGJSON sync completed successfully.');
            updateCounts();
        } catch (error) {
            if (tmpPath) {
                await fs.unlink(tmpPath).catch((cleanupError) => {
                    if (cleanupError.code !== 'ENOENT') log('MTGJSON_CLEANUP_WARN', 'Could not remove failed payload: ' + cleanupError.message);
                });
            }
            transfers.end('mtgjson');
            stats.mtgjsonState = 'Error (will retry)'; updateUI();
            auditLog('ERROR', 'MTGJSON_ERR', 'Sync failure: ' + error.message);
        }
    };
}

module.exports = { createMtgjsonSyncService };