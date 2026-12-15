'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { streamJsonPath } = require('../lib/json-streams');
const { streamMtgjsonCards } = require('../lib/mtgjson-stream');
const [source, repeat = '3'] = process.argv.slice(2);
const runs = Number(repeat);
if (!source || !Number.isSafeInteger(runs) || runs < 1 || runs > 10) throw new Error('Usage: node bench/mtgjson-stream.js <AllPrintings.json.gz> [runs]');
async function measure(mode) {
    const digest = crypto.createHash('sha256');
    const start = performance.now();
    const visit = card => { digest.update(card.uuid || ''); };
    const counts = mode === 'native' ? await streamMtgjsonCards(source, visit)
        : await streamJsonPath(source, 'data.*.cards.*', visit, { gunzip: source.toLowerCase().endsWith('.gz') });
    assert.equal(counts.errors, 0);
    return { ms: +(performance.now() - start).toFixed(2), count: counts.scanned, digest: digest.digest('hex') };
}
async function main() {
    const results = { jsonStream: [], native: [] };
    for (let i = 0; i < runs; i++) {
        for (const mode of i % 2 ? ['native','jsonStream'] : ['jsonStream','native']) results[mode].push(await measure(mode));
    }
    const all = Object.values(results).flat();
    assert.equal(new Set(all.map(x => x.count + ':' + x.digest)).size, 1);
    for (const result of all) result.microsecondsPerCard = +(result.ms * 1000 / result.count).toFixed(2);
    console.log(JSON.stringify({ benchmark: 'MTGJSON streaming parsers', runs, results }, null, 2));
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
