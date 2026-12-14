'use strict';

const fsDefault = require('node:fs/promises');
const pathDefault = require('node:path');
const { BatchWriter } = require('./batch-writer');
const { streamJsonPath } = require('./json-streams');

function createBackupRehydrator({
    archiveSources,
    getDb,
    fs = fsDefault,
    path = pathDefault,
    BatchWriterClass = BatchWriter,
    streamJson = streamJsonPath,
    uuidRegex,
    withTimeout,
    timeoutMs,
    ledger,
    restoreFromLedger,
    stats,
    log,
    auditLog,
    updateCounts,
    rootDir,
}) {
    async function findLatestBackupFile(dir, matchExt) {
        try {
            const entries = (await fs.readdir(dir, { withFileTypes: true }))
                .filter((entry) => entry.isDirectory())
                .map((entry) => entry.name)
                .sort()
                .reverse();

            for (const dateDir of entries) {
                const full = path.join(dir, dateDir);
                const files = (await fs.readdir(full)).filter((file) => file.endsWith(matchExt));
                if (files.length > 0) return path.join(full, files[0]);
            }
        } catch (error) { /* backup directory may not exist yet */ }
        return null;
    }

    async function patchMissingCardsFromArchive(source, archivePath) {
        const db = getDb();
        const exists = db.prepare('SELECT 1 FROM cards WHERE scryfall_id = ?');
        const writer = new BatchWriterClass(db, source.sql, {
            size: source.batchSize,
            filter: (row) => !exists.get(row.scryfall_id),
            skipRowErrors: true,
        });

        const counts = await streamJson(archivePath, source.jsonPath, (card) => {
            const id = source.idOf(card);
            if (!id || !uuidRegex.test(id)) return;
            writer.push(source.map(card, 'backup-patch'));
        }, {
            gunzip: true,
            tolerant: true,
            onRecordError: (error) => log('REHYDRATE_RECORD_ERR', 'Skipped one malformed ' + source.label + ' archive record: ' + error.message),
        });
        writer.flush();

        log('REHYDRATE', source.label + ' archive scan complete: ' + counts.scanned + ' scanned, ' + writer.written + ' patched, ' + (counts.errors + writer.errors) + ' skipped-malformed' + (counts.truncated ? ', archive ended early (truncated)' : '') + '.');
        return writer.written;
    }

    async function rehydrateFromBackups() {
        let totalPatched = 0;

        for (const source of archiveSources) {
            const archive = await findLatestBackupFile(source.dir, source.ext);
            if (!archive) {
                log('REHYDRATE', 'No local ' + source.label + ' backup archive found.');
                continue;
            }
            log('REHYDRATE', 'Rehydrating from local ' + source.label + ' archive: ' + path.relative(rootDir || source.rootDir || source.dir, archive));
            try {
                totalPatched += await withTimeout(
                    patchMissingCardsFromArchive(source, archive),
                    timeoutMs,
                    'rehydrate-' + source.label.toLowerCase()
                );
            } catch (error) {
                log('REHYDRATE_ERR', source.label + ' archive rehydration failed/timed out: ' + error.message);
            }
        }

        stats.patchedFromBackup += totalPatched;
        if (totalPatched > 0) auditLog('INFO', 'REHYDRATE_SUCCESS', 'Rehydration complete. Patched ' + totalPatched + ' missing card(s) from local backups.');

        try {
            const hasLiveSales = getDb().prepare('SELECT 1 FROM manapool_sales LIMIT 1').get();
            if (!hasLiveSales && ledger.exists()) {
                log('REHYDRATE', 'manapool_sales table is empty but a sales ledger exists locally — restoring it without network access.');
                const ledgerResult = await withTimeout(restoreFromLedger(), timeoutMs, 'rehydrate-manapool-ledger');
                if (ledgerResult.restored > 0) {
                    auditLog('INFO', 'LEDGER_RESTORE_SUCCESS', 'Restored ' + ledgerResult.restored + ' sale(s) from the permanent ManaPool ledger.');
                }
            }
        } catch (error) {
            log('REHYDRATE_ERR', 'ManaPool ledger restore failed/timed out: ' + error.message);
        }

        updateCounts();
        return totalPatched;
    }

    return { findLatestBackupFile, patchMissingCardsFromArchive, rehydrateFromBackups };
}

module.exports = { createBackupRehydrator };