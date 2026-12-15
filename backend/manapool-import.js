'use strict';

const { BatchWriter } = require('./batch-writer');
const { createManapoolLedgerOutbox } = require('./manapool-ledger-outbox');
const { createSalesIndexManager } = require('./sales-indexes');
const { streamJsonPath } = require('./json-streams');
const { UUID_RE } = require('./card-utils');
const { expandManapoolEntryToRows } = require('./manapool-rows');

const INSERT_SALE_SQL = `
    INSERT INTO manapool_sales (id, scryfall_id, date, price, condition, foil, language, quantity, raw_data, source_date, ingested_at)
    VALUES (@id, @scryfall_id, @date, @price, @condition, @foil, @language, @quantity, @raw_data, @source_date, @ingested_at)
    ON CONFLICT(id) DO NOTHING
`;

// Avoid frequent automatic checkpoints during replay; restore the prior policy afterward.
const WAL_AUTOCHECKPOINT_REPLAY_PAGES = 100_000;

function createManapoolImportService({ getDb, getLedger, withImportLock, updateCounts, log, batchSize = 25_000, deferInitialSalesIndexes = false }) {
    async function countEntries(filePath) {
        try {
            const counts = await streamJsonPath(filePath, 'data.*', () => {}, { tolerant: true });
            return { count: counts.scanned, cleanEnd: !counts.truncated, error: counts.error };
        } catch (error) {
            return { count: 0, cleanEnd: false, error: error.message };
        }
    }

    async function restoreFromLedger() {
        const ledger = getLedger();
        if (!ledger.exists()) return { restored: 0, malformed: 0 };

        const db = getDb();
        const setRestoreState = (state) => db.prepare(
            'INSERT INTO sync_state (key, value, updated_at) VALUES (?, ?, ?) ' +
            'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
        ).run('manapool_ledger_restore_state', state, Date.now());

        let originalWalAutocheckpoint = null;
        let deferWalAutocheckpoints = false;
        if (typeof db.pragma === 'function') {
            try {
                originalWalAutocheckpoint = Number(db.pragma('wal_autocheckpoint', { simple: true }));
                deferWalAutocheckpoints = Number.isInteger(originalWalAutocheckpoint) &&
                    originalWalAutocheckpoint > 0 && originalWalAutocheckpoint < WAL_AUTOCHECKPOINT_REPLAY_PAGES;
                if (deferWalAutocheckpoints) db.pragma('wal_autocheckpoint = ' + WAL_AUTOCHECKPOINT_REPLAY_PAGES);
            } catch (error) {
                log('LEDGER_WAL_ERR', 'Could not defer WAL checkpoints for ledger replay: ' + error.message);
                deferWalAutocheckpoints = false;
            }
        }

        const indexes = createSalesIndexManager(db);
        let restored;
        try {
            indexes.beginRestore(() => setRestoreState('pending'));
            const writer = new BatchWriter(db, INSERT_SALE_SQL, { size: batchSize, skipRowErrors: true });
            const result = await ledger.replay((row) => writer.push(row));
            writer.flush();
            restored = { restored: writer.written, malformed: result.malformed };
            indexes.finish(() => setRestoreState('complete'));
        } finally {
            if (deferWalAutocheckpoints) {
                try {
                    db.pragma('wal_autocheckpoint = ' + originalWalAutocheckpoint);
                    const checkpoint = db.pragma('wal_checkpoint(PASSIVE)')?.[0];
                    if (checkpoint && checkpoint.busy === 0 && checkpoint.log === checkpoint.checkpointed) {
                        const truncated = db.pragma('wal_checkpoint(TRUNCATE)')?.[0];
                        if (truncated && truncated.busy !== 0) log('LEDGER_WAL', 'WAL truncation was deferred because a reader is active.');
                    } else {
                        log('LEDGER_WAL', 'WAL checkpoint was partial after replay; normal automatic checkpoints are restored.');
                    }
                } catch (error) {
                    log('LEDGER_WAL_ERR', 'Could not finish the ledger replay WAL checkpoint: ' + error.message);
                }
            }
        }
        log('LEDGER', 'Restore from ledger complete: ' + restored.restored + ' row(s) restored, ' + restored.malformed + ' malformed line(s) skipped.');
        return restored;
    }

    function recoverLedgerWrites() {
        return withImportLock('manapool_ledger_outbox', () =>
            createManapoolLedgerOutbox(getDb(), getLedger()).recover());
    }

    function recoverSalesIndexes() {
        return withImportLock('manapool_sales_indexes', () => {
            const indexes = createSalesIndexManager(getDb());
            if (indexes.restorePending()) return false;
            const restored = indexes.finish();
            if (restored) log('MANAPOOL_INDEX', 'Recovered deferred ManaPool sales indexes.');
            return restored;
        });
    }

    function ingestFile(singlesPath, sourceDate) {
        return withImportLock('manapool_ingest', async () => {
            let cardsScanned = 0;
            let confirmedReading = false;
            const db = getDb();
            const outbox = createManapoolLedgerOutbox(db, getLedger());
            await outbox.recover();
            const indexes = createSalesIndexManager(db);
            if (indexes.restorePending()) {
                await restoreFromLedger();
                if (indexes.restorePending()) throw new Error('ManaPool ledger restore is still pending.');
            }
            if (indexes.pending()) indexes.finish();
            const deferred = deferInitialSalesIndexes && indexes.beginIfEmpty();
            if (deferred) log('MANAPOOL_INDEX', 'Deferring sales indexes during initial import.');
            try {
                let pendingLedgerWrite = Promise.resolve();
                let ledgerWriteError = null;
                const writer = new BatchWriter(db, INSERT_SALE_SQL, {
                    size: batchSize,
                    onBatchWritten: outbox.enqueue,
                    onFlush: ({ accepted }) => {
                        if (!accepted.length) return;
                        const write = outbox.flush(accepted).catch((error) => {
                            ledgerWriteError = ledgerWriteError || error;
                            log('LEDGER_ERR', 'Failed to append ' + accepted.length + ' ManaPool sale(s); the batch remains queued: ' + error.message);
                        });
                        pendingLedgerWrite = Promise.all([pendingLedgerWrite, write]);
                    },
                });

                log('STREAM_INIT', `Opening read stream for ManaPool singles catalog: ${singlesPath}`);
                let counts;
                try {
                    counts = await streamJsonPath(singlesPath, 'data.*', (entry, stream) => {
                        cardsScanned++;
                        if (!confirmedReading) {
                            confirmedReading = true;
                            log('MANAPOOL', 'Catalog stream confirmed readable — beginning import.');
                        }
                        if (cardsScanned % 5000 === 0) {
                            const mem = process.memoryUsage();
                            log('PARSE_VERBOSE', `[MANAPOOL] Scanned ${cardsScanned}. New: ${writer.written}, dupes: ${writer.skipped}. Heap: ${(mem.heapUsed / 1024 / 1024).toFixed(1)} MB`);
                        }
                        if (!entry || typeof entry !== 'object') return;

                        const scryfallId = String(entry.scryfall_id || entry.scryfallId || '').toLowerCase();
                        if (!scryfallId || !UUID_RE.test(scryfallId)) return;
                        for (const row of expandManapoolEntryToRows(scryfallId, entry, sourceDate)) {
                            if (writer.push(row, stream)) updateCounts();
                        }
                    }, {
                        onRecordError: (error) => log('MANAPOOL_RECORD_ERR', `Skipped one malformed catalog entry: ${error.message}`),
                    });
                } finally {
                    await pendingLedgerWrite;
                }

                writer.flush();
                await pendingLedgerWrite;
                if (ledgerWriteError) throw new Error('ManaPool ledger append failed; queued batches will be retried: ' + ledgerWriteError.message, { cause: ledgerWriteError });
                if (counts.errors || counts.truncated) throw new Error('ManaPool import incomplete: ' + counts.errors + ' record error(s)');
                updateCounts();
                const result = {
                    cardsScanned,
                    fileEntries: counts.scanned,
                    cleanEnd: !counts.truncated,
                    newSalesAdded: writer.written,
                    dupesSkipped: writer.skipped,
                    recordErrors: counts.errors,
                };
                log('MANAPOOL_PARSE', `Ingestion complete. Scanned ${result.cardsScanned}, added ${result.newSalesAdded}, dupes ${result.dupesSkipped}, malformed ${result.recordErrors}.`);
                return result;
            } finally {
                if (deferred) {
                    log('MANAPOOL_INDEX', 'Building ManaPool sales indexes.');
                    indexes.finish();
                    log('MANAPOOL_INDEX', 'ManaPool sales indexes are ready.');
                }
            }
        });
    }

    function recordImportAudit(date, fileEntryCount, ingestResult) {
        try {
            getDb().prepare(`
                INSERT INTO import_audit (date, source, file_entry_count, imported_count, skipped_count, expected_row_total, status, checked_at)
                VALUES (?, 'manapool', ?, ?, ?, ?, ?, ?)
                ON CONFLICT(date, source) DO UPDATE SET
                    file_entry_count = excluded.file_entry_count,
                    imported_count = excluded.imported_count,
                    skipped_count = excluded.skipped_count,
                    expected_row_total = excluded.expected_row_total,
                    status = excluded.status,
                    checked_at = excluded.checked_at
            `).run(
                date,
                fileEntryCount,
                ingestResult.cardsScanned,
                ingestResult.recordErrors,
                ingestResult.newSalesAdded + ingestResult.dupesSkipped,
                ingestResult.cardsScanned >= fileEntryCount ? 'complete' : 'partial',
                Date.now()
            );
            return true;
        } catch (error) {
            log('AUDIT_ERR', `Failed to record import_audit row: ${error.message}`);
            return false;
        }
    }

    return {
        countEntries,
        restoreFromLedger: () => withImportLock('manapool_ledger_restore', restoreFromLedger),
        recoverLedgerWrites, recoverSalesIndexes, ingestFile, recordImportAudit,
    };
}

module.exports = { createManapoolImportService };
