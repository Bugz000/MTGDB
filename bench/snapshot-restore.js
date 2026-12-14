'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const Database = require('better-sqlite3');
const { createSnapshotRestorer } = require('../backend/snapshot-restorer');

const rows = Number(process.argv[2] || 60000);
const samples = Number(process.argv[3] || 3);

async function main() {
    assert.ok(Number.isInteger(rows) && rows > 0, 'rows must be a positive integer');
    assert.ok(Number.isInteger(samples) && samples > 0, 'samples must be a positive integer');
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-snapshot-bench-'));
    const sourcePath = path.join(tempDir, 'source.db');
    const syncPath = path.join(tempDir, 'sync-restore.db');
    const workerPath = path.join(tempDir, 'worker-restore.db');
    const worker = createSnapshotRestorer({
        workerPath: path.join(__dirname, '..', 'backend', 'snapshot-restore-worker.js'),
    });

    try {
        const db = new Database(sourcePath);
        db.exec('CREATE TABLE payloads (id INTEGER PRIMARY KEY, payload TEXT NOT NULL)');
        const insert = db.prepare('INSERT INTO payloads (id, payload) VALUES (?, ?)');
        db.transaction(() => {
            const block = '0123456789abcdef'.repeat(32);
            for (let id = 0; id < rows; id++) insert.run(id, `${id}:${block}`);
        })();
        db.close();

        const sync = [];
        const threaded = [];
        for (let sample = 0; sample < samples; sample++) {
            const syncStart = performance.now();
            const syncLag = new Promise((resolve) => setImmediate(() => resolve(performance.now())));
            fs.copyFileSync(sourcePath, syncPath);
            const checkDb = new Database(syncPath, { readonly: true, fileMustExist: true });
            const check = checkDb.prepare('PRAGMA integrity_check(1)').get();
            checkDb.close();
            const syncEnd = performance.now();
            assert.equal(Object.values(check)[0], 'ok');
            sync.push({ elapsedMs: syncEnd - syncStart, eventLoopDelayMs: await syncLag.then((at) => at - syncStart) });

            const workerStart = performance.now();
            const workerLag = new Promise((resolve) => setImmediate(() => resolve(performance.now())));
            const result = await worker.restore(sourcePath, workerPath);
            const workerEnd = performance.now();
            assert.equal(result.ok, true);
            threaded.push({ elapsedMs: workerEnd - workerStart, eventLoopDelayMs: await workerLag.then((at) => at - workerStart) });
        }

        function summarize(values) {
            const median = (key) => values.map((value) => value[key]).sort((a, b) => a - b)[Math.floor(values.length / 2)];
            return {
                elapsedMedianMs: Number(median('elapsedMs').toFixed(2)),
                eventLoopDelayMedianMs: Number(median('eventLoopDelayMs').toFixed(2)),
                samples: values.map(({ elapsedMs, eventLoopDelayMs }) => ({
                    elapsedMs: Number(elapsedMs.toFixed(2)),
                    eventLoopDelayMs: Number(eventLoopDelayMs.toFixed(2)),
                })),
            };
        }

        process.stdout.write(`${JSON.stringify({ ok: true, rows, samples, databaseBytes: fs.statSync(sourcePath).size, synchronous: summarize(sync), worker: summarize(threaded) })}\n`);
    } finally {
        await worker.close();
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
}

main().catch((error) => {
    process.stderr.write(`${error.stack || error}\n`);
    process.exitCode = 1;
});
