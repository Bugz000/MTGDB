'use strict';

const { BatchWriter } = require('./batch-writer');
const { deferBulkWalCheckpoints } = require('./bulk-wal');
const { createMtgjsonBatchRun } = require('./mtgjson-batch-run');
const { streamMtgjsonCards } = require('./mtgjson-stream');
const { UUID_RE } = require('./card-utils');
const { GUARDED_UPSERT_FROM_MTGJSON_SQL, mapMtgjsonCardToRow } = require('./card-mapping');
const { MTGJSON_BATCH_SIZE } = require('./config');

function streamCards(file, _selector, onItem, options) {
    return streamMtgjsonCards(file, onItem, options);
}

function createMtgjsonImporter({ getDb, log, updateCounts, batchSize = MTGJSON_BATCH_SIZE, streamJson = streamCards }) {
    return async function ingestFile(filePath, syncId) {
        const db = getDb();
        const writer = new BatchWriter(db, GUARDED_UPSERT_FROM_MTGJSON_SQL, {
            size: batchSize, batchRun: createMtgjsonBatchRun(db),
        });
        const finishWal = deferBulkWalCheckpoints(db, message => log('MTGJSON_WAL_ERR', message));
        try {
            let skipped = 0;
            let ingested = 0;

            log('STREAM_INIT', `Opening read stream for verified MTGJSON payload: ${filePath}`);
            const counts = await streamJson(filePath, 'data.*.cards.*', (card, stream) => {
                const scryfallId = card && card.identifiers && card.identifiers.scryfallId;
                if (!scryfallId || !UUID_RE.test(scryfallId)) {
                    skipped++;
                    return;
                }

                ingested++;
                if (ingested % 10000 === 0) {
                    const memory = process.memoryUsage();
                    log('PARSE_VERBOSE', `[MTGJSON] Parsed card #${ingested} (${card.name}). Heap: ${(memory.heapUsed / 1024 / 1024).toFixed(1)} MB`);
                }
                if (writer.push(mapMtgjsonCardToRow(card, syncId), stream)) updateCounts();
            }, {
                onRecordError: (error) => log('MTGJSON_RECORD_ERR', `Skipped one malformed MTGJSON record: ${error.message}`),
            });

            writer.flush();
            updateCounts();
            const result = { ingested, skipped, malformed: counts.errors };
            log('MTGJSON', `Streaming parse complete. Ingested ${ingested}, skipped ${skipped} (no valid Scryfall UUID), ${counts.errors} malformed.`);
            if (counts.errors > 0) throw new Error(`MTGJSON import incomplete: ${counts.errors} record processing error(s)`);
            return result;
        } finally { finishWal(); }
    };
}

module.exports = { createMtgjsonImporter };
