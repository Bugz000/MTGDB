'use strict';

const fsDefault = require('node:fs/promises');
const pathDefault = require('node:path');
const { BatchWriter } = require('./batch-writer');
const { streamJsonPath, streamJsonlGz } = require('./json-streams');

function createBackupRehydrator({
    archiveSources,
    getDb,
    fs = fsDefault,
    path = pathDefault,
    BatchWriterClass = BatchWriter,
    streamJson = streamJsonPath,
    streamJsonl = streamJsonlGz,
    uuidRegex,
    withTimeout,
    timeoutMs,
    ledger,
    restoreFromLedger,
    isLedgerRestorePending = () => false,
    isCardRestorePending = () => false,
    setCardRestoreState = () => {},
    stats,
    log,
    auditLog,
    updateCounts,
    rootDir,
}) {
    function readKnownCardIds(db) {
        const ids = new Set();
        for (const row of db.prepare('SELECT scryfall_id FROM cards').iterate()) ids.add(row.scryfall_id);
        return ids;
    }

    async function findLatestBackupFile(dir, matchExt, exactName = null) {
        try {
            const entries = (await fs.readdir(dir, { withFileTypes: true }))
                .filter((entry) => entry.isDirectory())
                .map((entry) => entry.name)
                .sort()
                .reverse();

            for (const dateDir of entries) {
                const full = path.join(dir, dateDir);
                const files = await fs.readdir(full);
                const selected = exactName
                    ? (files.includes(exactName) ? exactName : null)
                    : files.find((file) => file.endsWith(matchExt));
                if (selected) return path.join(full, selected);
            }
        } catch (error) { /* backup directory may not exist yet */ }
        return null;
    }

    async function patchMissingCardsFromArchive(source, archivePath, knownCardIds = null) {
        const db = getDb();
        const existingIds = knownCardIds || readKnownCardIds(db);
        const writer = new BatchWriterClass(db, source.sql, {
            size: source.batchSize,
            filter: (row) => !existingIds.has(row.scryfall_id),
            onRowWritten: (row) => existingIds.add(row.scryfall_id),
            skipRowErrors: true,
        });

        const onCard = (card, _reader, rawJson) => {
            const id = source.idOf(card);
            if (!id || !uuidRegex.test(id)) return;
            writer.push(source.format === 'jsonl'
                ? source.map(card, 'backup-patch', rawJson)
                : source.map(card, 'backup-patch'));
        };
        const onRecordError = (error) => log('REHYDRATE_RECORD_ERR', 'Skipped one malformed ' + source.label + ' archive record: ' + error.message);
        const counts = source.format === 'jsonl'
            ? await streamJsonl(archivePath, onCard, { onRecordError })
            : await streamJson(archivePath, source.jsonPath, onCard, {
                gunzip: true,
                tolerant: true,
                onRecordError,
            });
        writer.flush();

        const scanned = counts.scanned ?? counts.processed ?? 0;
        const errors = (counts.errors ?? counts.callbackErrors ?? 0) + (counts.malformed ?? 0);
        log('REHYDRATE', source.label + ' archive scan complete: ' + scanned + ' scanned, ' + writer.written + ' patched, ' + (errors + writer.errors) + ' skipped-malformed' + (counts.truncated ? ', archive ended early (truncated)' : '') + '.');
        return writer.written;
    }

    function needsCardRehydration() {
        return isCardRestorePending() || !getDb().prepare('SELECT 1 FROM cards LIMIT 1').get();
    }

    async function restoreLedgerIfNeeded() {
        try {
            const hasLiveSales = getDb().prepare('SELECT 1 FROM manapool_sales LIMIT 1').get();
            const ledgerRestorePending = isLedgerRestorePending();
            if ((!hasLiveSales || ledgerRestorePending) && ledger.exists()) {
                log('REHYDRATE', ledgerRestorePending
                    ? 'An earlier ManaPool ledger restore did not finish — resuming idempotent recovery.'
                    : 'manapool_sales table is empty but a sales ledger exists locally — restoring it without network access.');
                const ledgerResult = await withTimeout(restoreFromLedger(), timeoutMs, 'rehydrate-manapool-ledger');
                if (ledgerResult.restored > 0) {
                    auditLog('INFO', 'LEDGER_RESTORE_SUCCESS', 'Restored ' + ledgerResult.restored + ' sale(s) from the permanent ManaPool ledger.');
                }
                updateCounts();
                return ledgerResult.restored;
            }
        } catch (error) {
            log('REHYDRATE_ERR', 'ManaPool ledger restore failed/timed out: ' + error.message);
        }
        updateCounts();
        return 0;
    }

    async function rehydrateFromBackups() {
        setCardRestoreState('pending');
        let totalPatched = 0;
        let knownCardIds = null;
        let restoreFailed = false;

        for (const source of archiveSources) {
            const archive = await findLatestBackupFile(source.dir, source.ext, source.fileName || null);
            if (!archive) {
                log('REHYDRATE', 'No local ' + source.label + ' backup archive found.');
                continue;
            }
            log('REHYDRATE', 'Rehydrating from local ' + source.label + ' archive: ' + path.relative(rootDir || source.rootDir || source.dir, archive));
            try {
                if (!knownCardIds) knownCardIds = readKnownCardIds(getDb());
                totalPatched += await withTimeout(
                    patchMissingCardsFromArchive(source, archive, knownCardIds),
                    timeoutMs,
                    'rehydrate-' + source.label.toLowerCase()
                );
            } catch (error) {
                restoreFailed = true;
                log('REHYDRATE_ERR', source.label + ' archive rehydration failed/timed out: ' + error.message);
            }
        }

        stats.patchedFromBackup += totalPatched;
        if (totalPatched > 0) auditLog('INFO', 'REHYDRATE_SUCCESS', 'Rehydration complete. Patched ' + totalPatched + ' missing card(s) from local backups.');
        if (!restoreFailed) setCardRestoreState('complete');
        updateCounts();
        return totalPatched;
    }

    return { findLatestBackupFile, needsCardRehydration, patchMissingCardsFromArchive, rehydrateFromBackups, restoreLedgerIfNeeded };
}

module.exports = { createBackupRehydrator };
