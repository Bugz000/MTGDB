'use strict';

const { BatchWriter } = require('./batch-writer');
const { streamJsonPath } = require('./json-streams');
const { UUID_RE } = require('./card-utils');
const { expandManapoolEntryToRows } = require('./manapool-rows');

const INSERT_SALE_SQL = `
    INSERT INTO manapool_sales (id, scryfall_id, date, price, condition, foil, language, quantity, raw_data, source_date, ingested_at)
    VALUES (@id, @scryfall_id, @date, @price, @condition, @foil, @language, @quantity, @raw_data, @source_date, @ingested_at)
    ON CONFLICT(id) DO NOTHING
`;

function createManapoolImportService({ getDb, getLedger, withImportLock, updateCounts, log, batchSize = 5000 }) {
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

        const writer = new BatchWriter(getDb(), INSERT_SALE_SQL, { size: batchSize, skipRowErrors: true });
        const result = await ledger.replay((row) => writer.push(row));
        writer.flush();
        log('LEDGER', `Restore from ledger complete: ${writer.written} row(s) restored, ${result.malformed} malformed line(s) skipped.`);
        return { restored: writer.written, malformed: result.malformed };
    }

    function ingestFile(singlesPath, sourceDate) {
        return withImportLock('manapool_ingest', async () => {
            let cardsScanned = 0;
            let confirmedReading = false;
            const ledger = getLedger();
            const writer = new BatchWriter(getDb(), INSERT_SALE_SQL, {
                size: batchSize,
                onFlush: ({ accepted }) => {
                    ledger.append(accepted, (err, count) => {
                        if (err) log('LEDGER_ERR', `Failed to append ${count} row(s) to the ManaPool sales ledger: ${err.message}`);
                    });
                },
            });

            log('STREAM_INIT', `Opening read stream for ManaPool singles catalog: ${singlesPath}`);
            const counts = await streamJsonPath(singlesPath, 'data.*', (entry, stream) => {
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

            writer.flush();
            updateCounts();
            const result = {
                cardsScanned,
                newSalesAdded: writer.written,
                dupesSkipped: writer.skipped,
                recordErrors: counts.errors,
            };
            log('MANAPOOL_PARSE', `Ingestion complete. Scanned ${result.cardsScanned}, added ${result.newSalesAdded}, dupes ${result.dupesSkipped}, malformed ${result.recordErrors}.`);
            return result;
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
        } catch (error) {
            log('AUDIT_ERR', `Failed to record import_audit row: ${error.message}`);
        }
    }

    return { countEntries, restoreFromLedger, ingestFile, recordImportAudit };
}

module.exports = { createManapoolImportService };
