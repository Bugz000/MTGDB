'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { Transform, Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createAtomicDownloader } = require('../backend/atomic-download');

const payloadBytes = Number(process.env.BENCH_BYTES) || 32 * 1024 * 1024;
const repeats = 5;
const payload = Buffer.alloc(payloadBytes, 0x5a);
const root = fsSync.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-hash-bench-'));
const { fileSha256 } = createAtomicDownloader();

async function writeAndHash(filePath) {
    const hash = crypto.createHash('sha256');
    const tee = new Transform({ transform(chunk, encoding, callback) { hash.update(chunk); callback(null, chunk); } });
    await pipeline(Readable.from([payload]), tee, fsSync.createWriteStream(filePath));
    return hash.digest('hex');
}

async function time(operation) {
    const start = performance.now();
    const value = await operation();
    return { ms: performance.now() - start, value };
}

function median(values) {
    return values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

(async () => {
    const newPath = path.join(root, 'new.gz');
    const oldPath = path.join(root, 'old.gz');
    const streamedMs = [];
    const rereadMs = [];
    const legacyTotalMs = [];

    await writeAndHash(newPath);
    await writeAndHash(oldPath);
    await fileSha256(oldPath);

    for (let index = 0; index < repeats; index++) {
        const current = await time(() => writeAndHash(newPath));
        const legacy = await time(async () => {
            const streamedHash = await writeAndHash(oldPath);
            const reread = await fileSha256(oldPath);
            assert.equal(streamedHash, reread);
            return streamedHash;
        });
        const rereadOnly = await time(() => fileSha256(oldPath));
        streamedMs.push(current.ms);
        legacyTotalMs.push(legacy.ms);
        rereadMs.push(rereadOnly.ms);
    }

    process.stdout.write(JSON.stringify({
        benchmark: 'Scryfall streamed checksum reuse versus legacy second file read',
        payloadBytes,
        repeats,
        medianSinglePassMs: Number(median(streamedMs).toFixed(2)),
        medianLegacyWriteAndRereadMs: Number(median(legacyTotalMs).toFixed(2)),
        medianSecondReadOnlyMs: Number(median(rereadMs).toFixed(2)),
        medianAvoidedReadMs: Number(median(rereadMs).toFixed(2)),
        avoidedBytesPerShaSidecar: payloadBytes,
    }, null, 2) + '\n');
})().catch((error) => {
    process.stderr.write(error.stack + '\n');
    process.exitCode = 1;
}).finally(async () => {
    await fs.rm(root, { recursive: true, force: true });
});