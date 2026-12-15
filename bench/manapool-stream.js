'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { streamJsonPath } = require('../lib/json-streams');
const { streamJsonData } = require('../lib/json-data-stream');
const { streamManapoolData } = require('../lib/manapool-stream');

const file = process.argv[2];
if (!file) throw new Error('Usage: node bench/manapool-stream.js <singles.json[.gz]> [runs]');
const runs = Number(process.argv[3] || 1);
if (!Number.isSafeInteger(runs) || runs < 1 || runs > 10) throw new Error('Invalid run count');

async function run(mode) {
    const digest = crypto.createHash('sha256');
    const start = performance.now();
    const visit = item => { digest.update(JSON.stringify(item)); digest.update('\n'); };
    const counts = mode === 'legacy'
        ? await streamJsonPath(file, 'data.*', visit, { gunzip: file.toLowerCase().endsWith('.gz') })
        : mode === 'compact' ? await streamManapoolData(file, visit) : await streamJsonData(file, visit);
    const ms = performance.now() - start;
    assert.equal(counts.errors, 0);
    assert.equal(counts.truncated, false);
    return { ms: +ms.toFixed(2), microsecondsPerEntry: +(ms * 1000 / counts.scanned).toFixed(2),
        entries: counts.scanned, digest: digest.digest('hex') };
}
async function main() {
    const modes = (process.env.MTG_STREAM_MODES || 'legacy,native,compact').split(',');
    if (modes.some(mode => !['legacy', 'native', 'compact'].includes(mode))) throw new Error('Unknown stream mode');
    const results = Object.fromEntries(modes.map(mode => [mode, []]));
    for (let i = 0; i < runs; i++) {
        for (const mode of i % 2 ? modes.slice().reverse() : modes) results[mode].push(await run(mode));
    }
    assert.equal(new Set(Object.values(results).flat().map(x => x.digest)).size, 1);
    assert.equal(new Set(Object.values(results).flat().map(x => x.entries)).size, 1);
    console.log(JSON.stringify({ benchmark: 'ManaPool JSON framing', results,
        notes: 'Includes file I/O, optional gzip, JSON parsing and identical SHA-256 validation. No database writes.' }, null, 2));
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
