'use strict';

const pathDefault = require('node:path');
const fsDefault = require('node:fs/promises');
const fsSyncDefault = require('node:fs');

function createManapoolCompletenessAuditor({
    path = pathDefault,
    fs = fsDefault,
    fsSync = fsSyncDefault,
    backupDir,
    todayStamp,
    getDb,
    getCountsSnapshotAt,
    getSyncState,
    setSyncState,
    stats,
    countEntries,
    ingestFile,
    recordImportAudit,
    log,
    auditLog,
}) {
    return async function auditCompleteness() {
        const today = todayStamp();
        const singlesPath = path.join(backupDir, today, 'singles.json');
        if (!fsSync.existsSync(singlesPath)) {
            stats.manapoolIntegrityStatus = 'No archive for today yet';
            return { triggeredReimport: false };
        }

        log('AUDIT', 'Auditing ManaPool archive completeness for ' + today + '...');
        const countResult = await countEntries(singlesPath);
        stats.manapoolFileEntries = countResult.count;

        if (!countResult.cleanEnd) {
            stats.manapoolIntegrityStatus = 'CORRUPT/TRUNCATED (' + (countResult.error || 'did not end cleanly') + ')';
            auditLog('CRITICAL', 'MANAPOOL_AUDIT_CORRUPT', 'Local archive for ' + today + ' is corrupt/truncated (' + countResult.error + '). Deleting; a fresh download will be attempted on the next sync cycle.');
            try { await fs.unlink(singlesPath); } catch (error) { /* best effort */ }
            return { triggeredReimport: true };
        }

        const row = getDb().prepare('SELECT * FROM import_audit WHERE date = ? AND source = ?').get(today, 'manapool');
        stats.manapoolImportedEntries = row ? row.imported_count : 0;

        const totalLiveRows = stats.salesCount;
        const highWaterMark = parseInt(getSyncState('manapool_total_high_water_mark') || '0', 10);
        const countIsCurrent = getCountsSnapshotAt() > (stats.lastManapoolSyncAt || 0);
        if (countIsCurrent && totalLiveRows > highWaterMark) {
            setSyncState('manapool_total_high_water_mark', String(totalLiveRows));
        }

        // Never compare a count snapshot taken before the latest import.
        const droppedBelowHighWaterMark = countIsCurrent && highWaterMark > 0 && totalLiveRows < highWaterMark * 0.99;
        const neverImported = !row;
        const scanMismatch = row && row.file_entry_count && row.file_entry_count !== countResult.count;

        if (!neverImported && !scanMismatch && !droppedBelowHighWaterMark) {
            stats.manapoolIntegrityStatus = 'OK';
            return { triggeredReimport: false };
        }

        const reason = neverImported ? 'no prior import recorded for today'
            : scanMismatch ? 'file entry count changed since last check (' + row.file_entry_count + ' -> ' + countResult.count + ')'
            : 'total sales rows (' + totalLiveRows + ') dropped notably below the historical high of ' + highWaterMark + ' — likely lost to an unrelated rollback';

        auditLog('ERROR', 'MANAPOOL_AUDIT_MISMATCH', 'ManaPool data needs re-ingest: ' + reason + '. Re-ingesting from the existing local archive (no re-download needed).');
        stats.manapoolIntegrityStatus = 'Re-ingesting (' + reason + ')';
        try {
            const result = await ingestFile(singlesPath, today);
            recordImportAudit(today, countResult.count, result);
            stats.manapoolIntegrityStatus = 'OK (re-ingested)';
        } catch (error) {
            stats.manapoolIntegrityStatus = 'Re-ingest FAILED: ' + error.message;
            auditLog('ERROR', 'MANAPOOL_REIMPORT_ERR', 'Re-ingest attempt failed: ' + error.message);
        }
        return { triggeredReimport: true };
    };
}

module.exports = { createManapoolCompletenessAuditor };