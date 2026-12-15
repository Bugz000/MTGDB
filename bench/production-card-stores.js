'use strict';

// Copy card rows from a read-only production database into a disposable benchmark.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { Worker, isMainThread, workerData, parentPort } = require('node:worker_threads');
const Database = require('better-sqlite3');
const { configureCardDocuments, createCardDocumentReader } = require('../lib/card-document-store');

if (!isMainThread) {
    const db = new Database(workerData.dbPath, { fileMustExist: true });
    db.pragma('busy_timeout = 5000');
    const update = db.prepare('UPDATE cards SET price_usd = ? WHERE scryfall_id = ?');
    const write = db.transaction((offset) => {
        for (let i = 0; i < 50; i++) {
            const key = workerData.ids[(offset + i * 7919) % workerData.ids.length];
            update.run((offset % 1000) / 100, key);
        }
    });
    const stop = new Int32Array(workerData.stop);
    let batches = 0;
    function tick() {
        if (Atomics.load(stop, 0)) {
            db.close();
            parentPort.postMessage({ batches });
            return;
        }
        write(batches++ * 50);
        setTimeout(tick, 10);
    }
    parentPort.postMessage({ ready: true });
    tick();
} else {
    async function main() {
        const sourcePath = process.argv[2];
        if (!sourcePath) throw new Error('Pass a read-only source database path as the first argument.');
        const limit = Math.max(1, Math.trunc(Number(process.argv[3]) || 100000));
        const reads = Math.max(1, Math.trunc(Number(process.argv[4]) || 15000));
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-production-store-'));
        let source, db, documents, writer;
        try {
            source = new Database(sourcePath, { readonly: true, fileMustExist: true });
            source.pragma('busy_timeout = 5000');
            const schema = source.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'cards'").get().sql;
            const columns = source.prepare('PRAGMA table_info(cards)').all().map((column) => column.name);
            const dbPath = path.join(dir, 'cards.db');
            db = new Database(dbPath);
            db.pragma('journal_mode = WAL');
            db.pragma('synchronous = NORMAL');
            db.exec(schema);
            const insert = db.prepare('INSERT INTO cards VALUES (' + columns.map(() => '?').join(',') + ')');
            const copy = db.transaction((rows) => {
                for (const row of rows) insert.run(...columns.map((column) => row[column]));
            });
            const ids = [];
            let batch = [];
            const copyStart = performance.now();
            for (const row of source.prepare('SELECT * FROM cards LIMIT ?').iterate(limit)) {
                ids.push(row.scryfall_id);
                batch.push(row);
                if (batch.length === 500) { copy(batch); batch = []; }
            }
            if (batch.length) copy(batch);
            source.close();
            source = null;
            const copyMs = Math.round(performance.now() - copyStart);
            if (!ids.length) throw new Error('Source contains no cards.');
            configureCardDocuments(db, true);
            documents = createCardDocumentReader({ dbPath, mode: 'lmdb', onError: (error) => { throw error; } });
            const warmStart = performance.now();
            for (let i = 0; i < ids.length; i++) {
                documents.read(db, ids[i]);
                if ((i & 127) === 127) await documents.flush();
            }
            await documents.flush();
            const warmMs = Math.round(performance.now() - warmStart);
            const sqlite = createCardDocumentReader({ dbPath, mode: 'sqlite' });
            function measure(reader) {
                const read = db.transaction((id) => reader.read(db, id));
                const times = [];
                const start = performance.now();
                for (let i = 0; i < reads; i++) {
                    const t = performance.now();
                    if (!read(ids[(i * 7919) % ids.length])) throw new Error('Missing card');
                    times.push(performance.now() - t);
                }
                const elapsed = performance.now() - start;
                times.sort((a, b) => a - b);
                return { readsPerSecond: Math.round(reads * 1000 / elapsed),
                    p50Ms: +times[Math.floor(reads * .5)].toFixed(4),
                    p95Ms: +times[Math.floor(reads * .95)].toFixed(4) };
            }
            const idle = { sqlite: measure(sqlite), lmdb: measure(documents) };
            const stop = new Int32Array(new SharedArrayBuffer(4));
            writer = new Worker(__filename, { workerData: { dbPath, ids, stop: stop.buffer } });
            const finished = new Promise((resolve, reject) => {
                writer.on('error', reject);
                writer.on('exit', (code) => code ? reject(new Error('Writer exited ' + code)) : resolve());
            });
            await new Promise((resolve, reject) => {
                writer.once('message', resolve);
                writer.once('error', reject);
            });
            let concurrent;
            try {
                concurrent = { sqlite: measure(sqlite), lmdb: measure(documents) };
            } finally {
                Atomics.store(stop, 0, 1);
                await finished;
                writer = null;
            }
            await documents.flush();
            console.log(JSON.stringify({ rows: ids.length, readsPerRun: reads,
                copyMs, warmMs, idle, concurrent,
                note: 'Real card rows, disposable SQLite copy. Both paths use revision tracking; writer updates 50 rows per 10 ms. Search and related records are excluded.' }, null, 2));
        } finally {
            if (writer) await writer.terminate();
            if (documents) await documents.close();
            if (db) db.close();
            if (source) source.close();
            const resolved = fs.realpathSync(dir);
            if (path.dirname(resolved) !== fs.realpathSync(os.tmpdir()) || !path.basename(resolved).startsWith('mtgdb-production-store-')) {
                throw new Error('Unexpected benchmark directory');
            }
            fs.rmSync(resolved, { recursive: true, force: true });
        }
    }
    main().catch((error) => { console.error(error); process.exitCode = 1; });
}
