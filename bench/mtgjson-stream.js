'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { streamMtgjsonCards } = require('../lib/mtgjson-stream');

const file = process.argv[2];
if (!file) throw new Error('Usage: node bench/mtgjson-stream.js <AllPrintings.json[.gz]> [runs]');
const runs = Number(process.argv[3] || 1);
if (!Number.isSafeInteger(runs) || runs < 1 || runs > 10) throw new Error('Invalid run count');

async function run(compact, utf8Decoder, chunkSize) {
    const digest = crypto.createHash('sha256');
    const start = performance.now();
    const counts = await streamMtgjsonCards(file, card => {
        digest.update(JSON.stringify(card));
        digest.update('\n');
    }, { compact, utf8Decoder, chunkSize });
    const ms = performance.now() - start;
    assert.equal(counts.errors, 0);
    assert.equal(counts.truncated, false);
    return { ms: +ms.toFixed(2), microsecondsPerCard: +(ms * 1000 / counts.scanned).toFixed(2),
        cards: counts.scanned, digest: digest.digest('hex') };
}

async function main() {
    const results = { general: [], compactLegacy: [], compactDecoder1MiB: [], compactDecoder2MiB: [] };
    const modes = { general: [false, false, 1048576], compactLegacy: [true, false, 1048576], compactDecoder1MiB: [true, true, 1048576], compactDecoder2MiB: [true, true, 2097152] };
    for (let i = 0; i < runs; i++) {
        for (const mode of i % 2 ? Object.keys(modes).reverse() : Object.keys(modes)) {
            results[mode].push(await run(...modes[mode]));
        }
    }
    const all = Object.values(results).flat();
    assert.equal(new Set(all.map(x => x.digest)).size, 1);
    assert.equal(new Set(all.map(x => x.cards)).size, 1);
    console.log(JSON.stringify({ benchmark: 'MTGJSON framing', results,
        notes: 'Includes I/O, gzip, parsing and identical SHA-256 validation. No database writes.' }, null, 2));
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
