'use strict';

const crypto = require('crypto');
const { BatchWriter } = require('./batch-writer');
const { deferBulkWalCheckpoints } = require('./bulk-wal');
const { UUID_RE } = require('./card-utils');
const { streamJsonlGz } = require('./json-streams');
const { beginInitialCardBuild, finishInitialCardBuild } = require('./initial-card-indexes');
const { createScryfallBatchRun } = require('./scryfall-batch-run');
const {
    mapScryfallCardToRow,
    deriveMetadataTags,
} = require('./card-mapping');

const RULINGS_SQL = `
    INSERT INTO rulings (id, oracle_id, scryfall_id, published_at, source, comment)
    VALUES (@id, @oracle_id, @scryfall_id, @published_at, @source, @comment)
    ON CONFLICT(id) DO NOTHING
`;

function assertCompleteArchive(result, label) {
    const problems = [];
    if (result.truncated) problems.push('truncated gzip stream');
    if (result.callbackErrors > 0) problems.push(`${result.callbackErrors} record callback error(s)`);
    if (problems.length > 0) throw new Error(`${label} import incomplete: ${problems.join(', ')}`);
}

function createScryfallBulkJobs({
    getDb,
    upsertCardTags,
    log,
    updateCounts,
    cardBatchSize = 2500,
    rulingsBatchSize = cardBatchSize,
    tagBatchSize = 5000,
    streamJsonl = streamJsonlGz,
    deferInitialCardIndexes = false,
}) {
    const cards = {
        type: 'default_cards',
        label: 'Scryfall Bulk (default_cards)',
        fileName: 'default-cards.jsonl.gz',
        stateKey: 'scryfall_bulk_updated_at',
        lastSyncStateKey: 'scryfall_bulk_last_sync',
        lastSyncStatsField: 'lastScryfallSyncAt',
        statusField: 'scryfallState',
        guardTag: 'scryfall_bulk_ingest',
        auditTag: 'SCRYFALL',
        writeSha: true,
        upToDateLog: 'Bulk data unchanged since last sync. Skipping download.',
        ingest: async (gzPath) => {
            const db = getDb();
            const deferred = deferInitialCardIndexes && beginInitialCardBuild(db);
            if (deferred) log('SCRYFALL_INDEX', 'Deferring card indexes until the initial import completes.');
            const finishWal = deferred ? deferBulkWalCheckpoints(db, message => log('SCRYFALL_WAL_ERR', message)) : () => {};
            try {
                const syncId = `scryfall_${Date.now()}`;
                let skipped = 0;
                const writer = new BatchWriter(db, null, {
                    size: cardBatchSize,
                    batchRun: createScryfallBatchRun(db),
                    onBatchWritten: (items) => {
                        if (upsertCardTags.batch) upsertCardTags.batch(items, 'metadata');
                        else for (const item of items) {
                            if (item.tags.length) upsertCardTags(item.row.scryfall_id, item.tags, 'metadata');
                        }
                    },
                });

                const result = await streamJsonl(gzPath, (card, _reader, rawJson) => {
                    if (!card || !card.id || !UUID_RE.test(card.id)) {
                        skipped++;
                        return;
                    }
                    if (writer.push({ row: mapScryfallCardToRow(card, syncId, rawJson), tags: deriveMetadataTags(card) })) updateCounts();
                }, { onRecordError: (error) => log('JSONL_RECORD_ERR', `Record callback failed for default-cards: ${error.message}`) });

                writer.flush();
                updateCounts();
                log('SCRYFALL', `Bulk ingest complete. Processed ${result.processed}, skipped ${skipped}, malformed lines ${result.malformed}, record errors ${result.callbackErrors}.`);
                assertCompleteArchive(result, 'Scryfall default_cards');
            } finally {
                try {
                    if (deferred) {
                        log('SCRYFALL_INDEX', 'Building card indexes.');
                        finishInitialCardBuild(db);
                        log('SCRYFALL_INDEX', 'Card indexes are ready.');
                    }
                } finally { finishWal(); }
            }
        },
    };

    const rulings = {
        type: 'rulings',
        label: 'Scryfall Rulings',
        fileName: 'rulings.jsonl.gz',
        stateKey: 'scryfall_rulings_updated_at',
        statusField: 'rulingsState',
        guardTag: 'rulings_ingest',
        auditTag: 'RULINGS',
        ingest: async (gzPath) => {
            const db = getDb();
            const writer = new BatchWriter(db, RULINGS_SQL, { size: rulingsBatchSize });
            const result = await streamJsonl(gzPath, (ruling) => {
                if (!ruling || !ruling.oracle_id) return;
                const comment = typeof ruling.comment === 'string' ? ruling.comment.substring(0, 4000) : '';
                writer.push({
                    id: crypto.createHash('md5').update(`${ruling.oracle_id}-${ruling.published_at}-${comment}`).digest('hex'),
                    oracle_id: ruling.oracle_id,
                    scryfall_id: null,
                    published_at: ruling.published_at || null,
                    source: ruling.source || null,
                    comment: comment || null,
                });
            });

            writer.flush();
            log('RULINGS', `Ingest complete. Processed ${result.processed}, malformed ${result.malformed}.`);
            assertCompleteArchive(result, 'Scryfall rulings');
        },
    };

    function tagJob({ type, label, fileName, table, linkColumn, stateKey, statusField, auditTag }) {
        const stageTable = `_mtgdb_${table}_stage`;
        const columns = `tag_id, slug, label, ${linkColumn}`;
        return {
            type,
            label,
            fileName,
            stateKey,
            statusField,
            guardTag: `${type}_ingest`,
            auditTag,
            ingest: async (gzPath) => {
                const db = getDb();
                db.exec(`CREATE TEMP TABLE IF NOT EXISTS ${stageTable} (
                    tag_id TEXT,
                    slug TEXT,
                    label TEXT,
                    ${linkColumn} TEXT,
                    PRIMARY KEY(tag_id, ${linkColumn})
                )`);
                try {
                    db.exec(`DELETE FROM ${stageTable}`);
                    const writer = new BatchWriter(db, `
                        INSERT INTO ${stageTable} (${columns}) VALUES (@tag_id, @slug, @label, @link)
                        ON CONFLICT(tag_id, ${linkColumn}) DO NOTHING
                    `, { size: tagBatchSize });

                    const result = await streamJsonl(gzPath, (tagObject) => {
                        if (!tagObject || !Array.isArray(tagObject.taggings)) return;
                        for (const tagging of tagObject.taggings) {
                            if (!tagging || !tagging[linkColumn]) continue;
                            writer.push({ tag_id: tagObject.id, slug: tagObject.slug, label: tagObject.label, link: tagging[linkColumn] });
                        }
                    });

                    writer.flush();
                    assertCompleteArchive(result, `Scryfall ${type}`);
                    // A tag snapshot replaces the entire active table. Never publish a partial parse.
                    if (result.malformed) throw new Error(`Scryfall ${type} import incomplete: ${result.malformed} malformed line(s)`);
                    db.transaction(() => {
                        db.exec(`DELETE FROM ${table}`);
                        db.exec(`INSERT INTO ${table} (${columns}) SELECT ${columns} FROM ${stageTable}`);
                        db.exec(`DROP TABLE ${stageTable}`);
                    })();
                    log('TAGS', `${label} ingest complete. ${result.processed} tag objects processed, ${result.malformed} malformed lines.`);
                } catch (error) {
                    try { db.exec(`DROP TABLE IF EXISTS ${stageTable}`); } catch (cleanupError) { /* preserve the import failure */ }
                    throw error;
                }
            },
        };
    }

    const oracleTags = tagJob({
        type: 'oracle_tags',
        label: 'Scryfall Oracle Tags',
        fileName: 'oracle-tags.jsonl.gz',
        table: 'oracle_tags',
        linkColumn: 'oracle_id',
        stateKey: 'scryfall_oracle_tags_updated_at',
        statusField: 'tagsState',
        auditTag: 'ORACLE_TAGS',
    });
    const artTags = tagJob({
        type: 'art_tags',
        label: 'Scryfall Art Tags',
        fileName: 'art-tags.jsonl.gz',
        table: 'illustration_tags',
        linkColumn: 'illustration_id',
        stateKey: 'scryfall_art_tags_updated_at',
        statusField: null,
        auditTag: 'ART_TAGS',
    });

    return [cards, rulings, oracleTags, artTags];
}

module.exports = { assertCompleteArchive, createScryfallBulkJobs };
