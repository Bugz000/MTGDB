'use strict';

// Compare document point reads and a manually maintained name index.
// Install lmdb separately; production uses SQLite.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const Database = require(process.env.MTG_BENCH_SQLITE_MODULE || 'better-sqlite3');
let openLmdb;
try { ({ open: openLmdb } = require(process.env.MTG_BENCH_LMDB_MODULE || 'lmdb')); }
catch (error) {
    throw new Error('Install lmdb@3.5.12 in a separate directory and set MTG_BENCH_LMDB_MODULE to its absolute path.', { cause: error });
}

const count = Math.max(1, Math.trunc(Number(process.argv[2]) || 100_000));
const reads = Math.max(1, Math.trunc(Number(process.argv[3]) || 100_000));
const samples = Math.max(1, Math.trunc(Number(process.argv[4]) || 3));
const batch = 2500;
const id = (i) => 'card-' + String(i).padStart(8, '0');
const name = (i) => 'card ' + String(i).padStart(8, '0');

function document(i) {
    return {
        id: id(i), name: name(i), set_code: 's' + String(i % 200).padStart(3, '0'),
        type_line: 'Creature — Human Wizard', oracle_text: 'Whenever this creature attacks, draw a card.',
        colors: ['U'], price_usd: (i % 2000) / 100, number: i,
        raw_data: JSON.stringify({ rarity: 'rare', artist: 'Example Artist', text: 'Card data '.repeat(32), index: i }),
    };
}

function cleanup(dir) {
    const root = fs.realpathSync(os.tmpdir());
    const target = fs.realpathSync(dir);
    if (path.dirname(target).toLowerCase() !== root.toLowerCase() ||
        !path.basename(target).startsWith('mtgdb-store-bench-')) throw new Error('Unexpected temporary directory: ' + target);
    const files = new Set(['cards.sqlite', 'cards.sqlite-wal', 'cards.sqlite-shm', 'cards.sqlite-journal']);
    for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
        const full = path.join(target, entry.name);
        if (entry.isFile() && files.has(entry.name)) fs.unlinkSync(full);
        else if (entry.isDirectory() && entry.name === 'lmdb') {
            const children = fs.readdirSync(full, { withFileTypes: true });
            if (children.some((child) => !child.isFile() || !['data.mdb', 'lock.mdb'].includes(child.name))) {
                throw new Error('Unexpected LMDB files in ' + full);
            }
            for (const child of children) fs.unlinkSync(path.join(full, child.name));
            fs.rmdirSync(full);
        } else throw new Error('Unexpected benchmark file: ' + full);
    }
    fs.rmdirSync(target);
}

function sqliteStore(dir, columns = false) {
    const file = path.join(dir, 'cards.sqlite');
    const db = new Database(file);
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    const schema = columns
        ? 'CREATE TABLE cards (id TEXT PRIMARY KEY, name TEXT NOT NULL, set_code TEXT, type_line TEXT, oracle_text TEXT, colors TEXT, price_usd REAL, number INTEGER, raw_data TEXT)'
        : 'CREATE TABLE cards (id TEXT PRIMARY KEY, name TEXT NOT NULL, doc TEXT NOT NULL)';
    db.exec(schema + '; CREATE INDEX idx_name ON cards(name, id)');
    const put = db.prepare(columns
        ? 'INSERT INTO cards VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        : 'INSERT INTO cards (id, name, doc) VALUES (?, ?, ?)');
    const write = db.transaction((docs) => {
        for (const doc of docs) {
            if (columns) put.run(doc.id, doc.name, doc.set_code, doc.type_line, doc.oracle_text, JSON.stringify(doc.colors), doc.price_usd, doc.number, doc.raw_data);
            else put.run(doc.id, doc.name, JSON.stringify(doc));
        }
    });
    const read = db.prepare(columns ? 'SELECT * FROM cards WHERE id = ?' : 'SELECT doc FROM cards WHERE id = ?');
    const prefix = db.prepare('SELECT id FROM cards WHERE name >= ? AND name < ? ORDER BY name, id LIMIT 50');
    return {
        write: (docs) => write(docs),
        read: (key) => {
            const row = read.get(key);
            if (!columns) return JSON.parse(row.doc);
            row.colors = JSON.parse(row.colors);
            return row;
        },
        prefix: (key) => prefix.all(key, key + '\uffff').map((row) => row.id),
        count: () => db.prepare('SELECT COUNT(*) AS n FROM cards').get().n,
        close: () => db.close(),
        bytes: () => fs.statSync(file).size,
    };
}

function lmdbStore(dir) {
    const folder = path.join(dir, 'lmdb');
    fs.mkdirSync(folder);
    const db = openLmdb(folder);
    const cards = db.openDB('cards');
    const names = db.openDB('names');
    return {
        write: (docs) => db.transaction(() => {
            for (const doc of docs) {
                cards.put(doc.id, doc);
                names.put(doc.name + '\0' + doc.id, doc.id);
            }
        }),
        read: (key) => cards.get(key),
        prefix: (key) => Array.from(names.getRange({ start: key, end: key + '\uffff', limit: 50 }), (row) => row.value),
        count: () => { let n = 0; for (const _row of cards.getRange()) n++; return n; },
        close: () => db.close(),
        bytes: () => fs.statSync(path.join(folder, 'data.mdb')).size,
    };
}

function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

function percentile(values, p) {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor((sorted.length - 1) * p)];
}

let seed = 12481;
const keys = Array.from({ length: reads }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % count;
});

async function measure(kind) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-store-bench-'));
    let store;
    try {
        store = kind === 'lmdb' ? lmdbStore(dir) : sqliteStore(dir, kind === 'sqliteColumns');
        let start = performance.now();
        for (let i = 0; i < count; i += batch) {
            const docs = Array.from({ length: Math.min(batch, count - i) }, (_, j) => document(i + j));
            await store.write(docs);
        }
        const writeMs = performance.now() - start;
        if (store.count() !== count) throw new Error(kind + ' row count mismatch');
        for (let i = 0; i < Math.min(1000, reads); i++) store.read(id(keys[i]));
        start = performance.now();
        let checksum = 0;
        for (const key of keys) checksum += store.read(id(key)).number;
        const readMs = performance.now() - start;
        const latencies = [];
        for (let i = 0; i < Math.min(5000, reads); i++) {
            const before = performance.now();
            store.read(id(keys[i]));
            latencies.push((performance.now() - before) * 1000);
        }
        start = performance.now();
        let prefixChecksum = 0;
        for (let i = 0; i < 200; i++) {
            for (const key of store.prefix(name(keys[i % reads]).slice(0, 10))) {
                prefixChecksum += Number(key.slice(5));
            }
        }
        const prefixMs = performance.now() - start;
        await store.close();
        const bytes = store.bytes();
        store = null;
        return { writeMs, readMs, pointP50Us: percentile(latencies, 0.5), pointP95Us: percentile(latencies, 0.95), prefixMs, bytes, checksum, prefixChecksum };
    } finally {
        if (store) await store.close();
        cleanup(dir);
    }
}

async function main() {
    const results = { sqlite: [], sqliteColumns: [], lmdb: [] };
    for (let i = 0; i < samples; i++) {
        const order = ['sqlite', 'sqliteColumns', 'lmdb'];
        if (i % 2) order.reverse();
        for (const kind of order) results[kind].push(await measure(kind));
        for (const kind of ['sqliteColumns', 'lmdb']) {
            if (results.sqlite[i].checksum !== results[kind][i].checksum ||
                results.sqlite[i].prefixChecksum !== results[kind][i].prefixChecksum) {
                throw new Error('The stores returned different results');
            }
        }
    }
    const medians = {};
    for (const kind of Object.keys(results)) {
        medians[kind] = Object.fromEntries(Object.keys(results[kind][0])
            .filter((key) => !key.toLowerCase().includes('checksum'))
            .map((key) => [key, Number(median(results[kind].map((r) => r[key])).toFixed(2))]));
    }
    console.log(JSON.stringify({
        benchmark: 'SQLite vs LMDB synthetic documents with a name index',
        node: process.version, count, reads, samples, batch, medians,
        peakRssBytes: process.resourceUsage().maxRSS * 1024,
        note: 'Warm point reads and 200 name-prefix pages of 50. SQLite compares JSON and separate columns with a covering name index; LMDB uses documents and a separate name index. Durability settings differ. This does not measure FTS or the full MTGDB schema.',
    }, null, 2));
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
