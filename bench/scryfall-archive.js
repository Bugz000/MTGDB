'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { streamJsonlGz } = require('../lib/json-streams');
const { UUID_RE } = require('../lib/card-utils');
const { deriveMetadataTags, mapScryfallCardToRow } = require('../lib/card-mapping');
const { BACKUP_SCRYFALL_DIR } = require('../lib/config');
const { findLatestArchiveFile } = require('./scryfall-archive-path');

const archivePath = process.argv[2] ? path.resolve(process.argv[2]) : findLatestArchiveFile(BACKUP_SCRYFALL_DIR, 'default-cards.jsonl.gz');
if (!archivePath) throw new Error('No local Scryfall card archive found under ' + BACKUP_SCRYFALL_DIR + '. Pass an archive path to the benchmark.');
const repeats = Math.max(1, Number(process.argv[3]) || 1);

async function run(mode) {
    let mappedCards = 0;
    let skippedCards = 0;
    let metadataTags = 0;
    let checksum = 0;
    const startedAt = performance.now();
    const result = await streamJsonlGz(archivePath, (card, _reader, rawJson) => {
        if (mode === 'parse-only') return;
        if (!card || !card.id || !UUID_RE.test(card.id)) {
            skippedCards++;
            return;
        }
        const row = mapScryfallCardToRow(card, 'bench', rawJson);
        const tags = deriveMetadataTags(card);
        mappedCards++;
        metadataTags += tags.length;
        checksum += row.color_mask + tags.length + (row.scryfall_id ? 1 : 0);
    });
    const elapsedMs = performance.now() - startedAt;
    return {
        mode,
        elapsedMs: Number(elapsedMs.toFixed(2)),
        records: result.processed,
        recordsPerSecond: Math.round(result.processed / elapsedMs * 1000),
        malformed: result.malformed,
        callbackErrors: result.callbackErrors,
        truncated: result.truncated,
        mappedCards,
        skippedCards,
        metadataTags,
        checksum,
    };
}

async function main() {
    const sourceBytes = fs.statSync(archivePath).size;
    const samples = [];
    for (let repeat = 0; repeat < repeats; repeat++) {
        const parseOnly = await run('parse-only');
        const parseAndMap = await run('parse-and-map');
        samples.push({ parseOnly, parseAndMap });
    }
    console.log(JSON.stringify({
        benchmark: 'Scryfall archive JSONL parse and production mapping (no database writes)',
        archivePath,
        sourceBytes,
        repeats,
        samples,
    }, null, 2));
    if (samples.some(({ parseOnly, parseAndMap }) =>
        parseOnly.truncated || parseAndMap.truncated ||
        parseOnly.malformed > 0 || parseAndMap.malformed > 0 ||
        parseAndMap.callbackErrors > 0)) process.exitCode = 1;
}

main().catch((error) => {
    console.error(error.stack || error.message);
    process.exitCode = 1;
});
