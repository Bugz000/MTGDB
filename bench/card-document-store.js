'use strict';
// Compare the production card-row readers with a warm document store.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const Database = require('better-sqlite3');
const { configureCardDocuments, createCardDocumentReader } = require('../lib/card-document-store');

async function main() {
    const count = Math.max(1, Math.trunc(Number(process.argv[2]) || 10000));
    const reads = Math.max(1, Math.trunc(Number(process.argv[3]) || 20000));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-card-store-bench-'));
    let db, documents;
    try {
        const dbPath = path.join(dir, 'cards.db');
        db = new Database(dbPath);
        db.pragma('journal_mode = WAL');
        db.exec('CREATE TABLE cards (scryfall_id TEXT PRIMARY KEY, name TEXT, scryfall_data TEXT)');
        const insert = db.prepare('INSERT INTO cards VALUES (?, ?, ?)');
        const id = (i) => 'card-' + i;
        db.transaction(() => {
            for (let i = 0; i < count; i++) insert.run(id(i), 'Card ' + i, JSON.stringify({ name: 'Card ' + i, oracle_text: 'Draw a card. '.repeat(30), colors: ['U'] }));
        })();
        configureCardDocuments(db, true);
        documents = createCardDocumentReader({ dbPath, mode: 'lmdb', onError: (error) => { throw error; } });
        for (let i = 0; i < count; i++) {
            documents.read(db, id(i));
            if ((i & 127) === 127) await documents.flush();
        }
        await documents.flush();
        const sqlite = createCardDocumentReader({ dbPath, mode: 'sqlite' });
        function measure(reader) {
            const read = db.transaction((key) => reader.read(db, key));
            const times = [];
            const start = performance.now();
            for (let i = 0; i < reads; i++) {
                const t = performance.now();
                if (!read(id((i * 7919) % count))) throw new Error('Missing card');
                times.push(performance.now() - t);
            }
            const elapsed = performance.now() - start;
            times.sort((a, b) => a - b);
            return { readsPerSecond: Math.round(reads * 1000 / elapsed), p50Ms: times[Math.floor(reads * 0.50)].toFixed(4), p95Ms: times[Math.floor(reads * 0.95)].toFixed(4) };
        }
        console.log(JSON.stringify({ count, reads, sqlite: measure(sqlite), lmdb: measure(documents), note: 'Warm card rows only, including SQLite revision checks and read transactions. Related data and search remain SQLite.' }, null, 2));
    } finally {
        if (documents) await documents.close();
        if (db) db.close();
        const resolved = fs.realpathSync(dir);
        if (path.dirname(resolved) !== fs.realpathSync(os.tmpdir()) || !path.basename(resolved).startsWith('mtgdb-card-store-bench-')) throw new Error('Unexpected benchmark directory');
        fs.rmSync(resolved, { recursive: true, force: true });
    }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
