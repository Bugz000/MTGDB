'use strict';

const assert = require('node:assert/strict');
const { streamMtgjsonCards } = require('../lib/mtgjson-stream');
const { safeStringifyBounded, safeStringifyParsedBounded } = require('../lib/safe-json');

const file = process.argv[2];
const limit = Number(process.argv[3] || 8000);
const stride = Number(process.argv[4] || 10);
if (!file || ![limit, stride].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new Error('Usage: node bench/mtgjson-serialization.js <AllPrintings.json[.gz]> [sample] [stride]');
}

async function main() {
    const cards = [];
    let index = 0;
    const counts = await streamMtgjsonCards(file, card => {
        if (index++ % stride === 0 && cards.length < limit) cards.push(card);
    });
    assert.equal(counts.errors, 0);
    assert.ok(cards.length);
    for (const card of cards) assert.equal(safeStringifyParsedBounded(card, 49152), safeStringifyBounded(card, 49152));
    const results = { general: [], legacyParsed: [], parsed: [] };
    const modes = { general: safeStringifyBounded, legacyParsed: (card, limit) => safeStringifyBounded(card, limit, true), parsed: safeStringifyParsedBounded };
    for (let i = 0; i < 5; i++) {
        for (const mode of i % 2 ? ['parsed', 'legacyParsed', 'general'] : ['general', 'legacyParsed', 'parsed']) {
            const start = performance.now();
            let length = 0;
            for (const card of cards) length += modes[mode](card, 49152).length;
            const ms = performance.now() - start;
            results[mode].push({ ms: +ms.toFixed(2), microsecondsPerCard: +(ms * 1000 / cards.length).toFixed(2), length });
        }
    }
    assert.equal(new Set(Object.values(results).flat().map(r => r.length)).size, 1);
    console.log(JSON.stringify({ benchmark: 'MTGJSON bounded serialization', cards: cards.length, results }, null, 2));
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
