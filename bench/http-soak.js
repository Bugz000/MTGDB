'use strict';

const { ensureSearchRevision } = require('../lib/search-revision');

// Disposable HTTP load test with a separate SQLite writer. No external sources are contacted.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const Database = require('better-sqlite3');
const { MTGJSON_BATCH_SIZE } = require('../lib/config');
const { SCHEMA_SQL, FTS_TRIGGERS_SQL } = require('../lib/schema');

const IMAGE = Buffer.from('cached image fixture '.repeat(64));
const IMAGE_CARDS = 32;
const writerDelayMs = Number(process.env.MTG_SOAK_WRITER_DELAY_MS || 25);
if (!Number.isSafeInteger(writerDelayMs) || writerDelayMs < 0 || writerDelayMs > 5000) throw new Error("Invalid MTG_SOAK_WRITER_DELAY_MS");
const cardId = (i) => '00000000-0000-4000-8000-' + i.toString(16).padStart(12, '0');

function writer({ dbPath, cards }) {
    const db = new Database(dbPath);
    db.pragma('busy_timeout = 15000');
    const update = db.prepare('UPDATE cards SET price_usd = ? WHERE scryfall_id = ?');
    const sale = db.prepare('INSERT INTO manapool_sales(id, scryfall_id, date, price, raw_data) VALUES (?, ?, ?, ?, ?)');
    let writes = 0;
    const batch = db.transaction(() => {
        for (let j = 0; j < 50; j++) {
            const i = (writes * 7919) % cards;
            update.run(String(1 + (writes % 10) / 10), cardId(i));
            sale.run('writer-' + writes, cardId(i), Date.now(), 1.25, '{}');
            writes++;
        }
    });
    const timer = setInterval(batch, 1000);
    parentPort.on('message', (message) => {
        if (message !== 'stop') return;
        clearInterval(timer);
        db.close();
        parentPort.postMessage({ writes });
        parentPort.close();
    });
}

// Exercise the production sales batch and durable outbox while HTTP reads run.
async function bulkWriter({ dbPath, cards }) {
    const { createManapoolSaleBatchRun } = require('../lib/manapool-sale-batch');
    const { createManapoolLedgerOutbox } = require('../lib/manapool-ledger-outbox');
    const { JsonlLedger } = require('../lib/jsonl-ledger');
    const db = new Database(dbPath);
    db.pragma('busy_timeout = 15000');
    const ledger = new JsonlLedger(path.join(path.dirname(dbPath), 'soak-ledger.jsonl'));
    const outbox = createManapoolLedgerOutbox(db, ledger);
    const insert = createManapoolSaleBatchRun(db);
    const update = db.prepare('UPDATE cards SET price_usd = ?, oracle_text = ? WHERE scryfall_id = ?');
    const transaction = db.transaction(rows => {
        const { accepted } = insert(rows);
        outbox.enqueue(accepted);
        for (let j = 0; j < 20; j++) {
            const i = (Number(rows[0].id.slice(5)) + j * 7919) % cards;
            update.run('1.25', 'Updated companion ' + i + ' ' + rows[0].id, cardId(i));
        }
        return accepted;
    });
    let writes = 0, batches = 0, stopping = false;
    parentPort.on('message', message => { if (message === 'stop') stopping = true; });
    try {
        while (!stopping) {
            const rows = Array.from({ length: 1000 }, (_, j) => ({
                id: 'bulk-' + (writes + j), scryfall_id: cardId((writes + j) % cards), date: Date.now(),
                price: 1.25, condition: 'NM', foil: 0, language: 'EN', quantity: 1,
                raw_data: JSON.stringify({ source: 'soak', text: 'Sale details '.repeat(20), index: writes + j }),
                source_date: '2026-12-15', ingested_at: Date.now(),
            }));
            const accepted = transaction(rows);
            writes += accepted.length;
            batches++;
            await outbox.flush(accepted);
            await delay(writerDelayMs);
        }
        parentPort.postMessage({ writes, batches, mode: 'bulk' });
    } finally { db.close(); parentPort.close(); }
}

async function mtgjsonWriter({ dbPath, cards }) {
    const { createMtgjsonBatchRun } = require('../lib/mtgjson-batch-run');
    const { mapMtgjsonCardToRow } = require('../lib/card-mapping');
    const db = new Database(dbPath);
    db.pragma('busy_timeout = 15000');
    const pages = process.env.MTG_SOAK_WAL_PAGES ? Number(process.env.MTG_SOAK_WAL_PAGES) : null;
    if (pages !== null && (!Number.isSafeInteger(pages) || pages < 1)) throw Error('Invalid WAL pages');
    const finishWal = pages === null ? require('../lib/bulk-wal').deferBulkWalCheckpoints(db) : () => {};
    if (pages !== null) db.pragma('wal_autocheckpoint = ' + pages);
    const batchSize = Number(process.env.MTG_SOAK_BATCH_SIZE || MTGJSON_BATCH_SIZE);
    if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 10000) throw Error('Invalid batch size');
    const batch = createMtgjsonBatchRun(db);
    const write = db.transaction(rows => {
        for (let i = 0; i < rows.length; i += 32) batch(rows.slice(i, i + 32));
    });
    const text = 'A steady companion walks. '.repeat(140);
    let writes = 0, batches = 0, stopping = false;
    parentPort.on('message', message => { if (message === 'stop') stopping = true; });
    try {
        while (!stopping) {
            const rows = Array.from({ length: batchSize }, (_, j) => {
                const i = (writes + j) % cards;
                return mapMtgjsonCardToRow({ uuid: 'mtg-' + i, identifiers: { scryfallId: cardId(i) },
                    name: (i % 100 === 0 ? 'Swift ' : '') + 'Card ' + i, setCode: 'TST', type: 'Creature',
                    text: i % 10 === 0 ? 'Swift flight grants flying.' : 'A steady companion walks.',
                    foreignData: [{ language: 'English', text, name: 'Card ' + i }] }, 'soak');
            });
            write(rows);
            writes += rows.length;
            batches++;
            await delay(writerDelayMs);
        }
        parentPort.postMessage({ writes, batches, mode: 'mtgjson', walPages: pages, batchSize });
    } finally { finishWal(); db.close(); parentPort.close(); }
}

function numberArg(index, fallback, min, max) {
    const value = Number(process.argv[index] ?? fallback);
    if (!Number.isSafeInteger(value) || value < min || value > max) {
        throw new Error('Argument ' + (index - 1) + ' must be between ' + min + ' and ' + max + '.');
    }
    return value;
}

function seed(dbPath, cards, pageSize) {
    const db = new Database(dbPath);
    try {
        db.pragma('page_size = ' + pageSize);
        db.pragma('journal_mode = WAL');
        db.exec(SCHEMA_SQL);
        ensureSearchRevision(db);
        db.exec("CREATE VIRTUAL TABLE cards_fts USING fts5(name, type_line, oracle_text, flavor_text, content='cards', content_rowid='rowid')");
        db.exec(FTS_TRIGGERS_SQL);
        const insert = db.prepare('INSERT INTO cards(scryfall_id, name, type_line, oracle_text, color_mask, scryfall_synced_at, mtgjson_data, scryfall_data, legalities) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
        const sale = db.prepare('INSERT INTO manapool_sales(id, scryfall_id, date, price, raw_data) VALUES (?, ?, ?, ?, ?)');
        const image = db.prepare('INSERT INTO image_cache(scryfall_id, type, face, rel_path, bytes, cached_at) VALUES (?, ?, ?, ?, ?, ?)');
        const imageDir = path.join(path.dirname(dbPath), 'cache', 'images');
        fs.mkdirSync(imageDir, { recursive: true });
        fs.writeFileSync(path.join(imageDir, 'fixture.jpg'), IMAGE);
        db.transaction(() => {
            for (let i = 0; i < cards; i++) {
                insert.run(cardId(i), (i % 100 === 0 ? 'Swift ' : '') + 'Card ' + i, 'Creature',
                    i % 10 === 0 ? 'Swift flight grants flying.' : 'A steady companion walks.',
                    i % 2 ? 8 : 1, 1, '{}', '{}', '{}');
                sale.run('seed-' + i, cardId(i), 1, 1.25, '{}');
                if (i < IMAGE_CARDS) {
                    for (const type of ['small', 'normal', 'large', 'png', 'art_crop', 'border_crop']) {
                        image.run(cardId(i), type, 'front', 'fixture.jpg', IMAGE.length, 1);
                    }
                }
            }
        })();
    } finally { db.close(); }
}

async function freePort() {
    const server = http.createServer();
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    return port;
}

async function bounded(promise, ms) {
    let timer;
    try {
        return await Promise.race([promise, new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); })]);
    } finally { clearTimeout(timer); }
}

function summary(samples) {
    const sorted = samples.slice().sort((a, b) => a - b);
    const p = (n) => sorted.length ? +sorted[Math.floor((sorted.length - 1) * n)].toFixed(2) : null;
    return { samples: sorted.length, p50Ms: p(0.5), p95Ms: p(0.95), p99Ms: p(0.99), maxMs: p(1) };
}

async function main() {
    const seconds = numberArg(2, 60, 1, 3600);
    const cards = numberArg(3, 30000, 1000, 1000000);
    const clients = numberArg(4, 8, 1, 32);
    const pageSize = Number(process.env.MTG_SOAK_PAGE_SIZE || 16384);
    if (![4096, 8192, 16384, 32768].includes(pageSize)) throw new Error("Invalid MTG_SOAK_PAGE_SIZE");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-http-soak-'));
    const dbPath = path.join(root, 'cards.db');
    let child, childExit, writerThread, writerExit, writerError, writerStats, output = '';
    const rss = [];
    let stopping = false;
    const metrics = Object.fromEntries(['search', 'card', 'dump', 'image', 'health'].map((name) =>
        [name, { count: 0, errors: 0, failures: [], samples: [], maxMs: 0 }]));
    try {
        const seedStart = performance.now();
        seed(dbPath, cards, pageSize);
        const seedMs = +(performance.now() - seedStart).toFixed(2);
        const port = await freePort();
        const base = 'http://127.0.0.1:' + port;
        const offline = 'http://127.0.0.1:1/offline';
        child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
            env: {
                ...process.env, PORT: String(port), MTG_HOST: '127.0.0.1', MTG_HEADLESS: '1', MTG_SUPERVISED: '1',
                MTG_STORAGE_DIR: root, MTG_DB_PATH: dbPath, MTG_ADMIN_TOKEN: '',
                MTGJSON_API_URL: offline, MTGJSON_SHA_URL: offline, MANAPOOL_SINGLES_URL: offline,
                SCRYFALL_BULK_LIST_URL: offline, MTG_CARD_BACK_PHOTO_URL: offline,
            },
            stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        });
        let childClosed = false;
        childExit = new Promise((resolve) => child.once('close', (code) => { childClosed = true; resolve(code); }));
        child.on('error', (error) => { output += error.message; });
        child.on('message', (message) => {
            if (message.type === 'heartbeat' && Number.isFinite(message.rssBytes)) rss.push(message.rssBytes);
        });
        for (const stream of [child.stdout, child.stderr]) {
            stream.setEncoding('utf8');
            stream.on('data', (data) => { output = (output + data).slice(-8000); });
        }
        const readyStart = performance.now();
        let ready = false;
        while (performance.now() - readyStart < 30000 && !childClosed) {
            try {
                const response = await fetch(base + '/api/health', { signal: AbortSignal.timeout(1000) });
                if ((await response.json()).searchReady) { ready = true; break; }
            } catch { /* listener is starting */ }
            await delay(100);
        }
        if (!ready) throw new Error('Server did not become ready: ' + output);
        const readyMs = +(performance.now() - readyStart).toFixed(2);
        const writerMode = process.env.MTG_SOAK_WRITER || 'light';
        if (!['light', 'bulk', 'mtgjson'].includes(writerMode)) throw new Error('Unknown MTG_SOAK_WRITER mode');
        writerThread = new Worker(__filename, { workerData: { dbPath, cards, mode: writerMode } });
        writerExit = new Promise((resolve) => writerThread.once('exit', resolve));
        writerThread.on('error', (error) => { writerError = error; });
        writerThread.on('message', (message) => { writerStats = message; });

        const start = performance.now();
        const deadline = start + seconds * 1000;
        async function client(index) {
            let sequence = 0;
            while (!stopping && performance.now() < deadline) {
                if (childClosed || writerError) { stopping = true; break; }
                const i = (sequence * 7919 + index * 104729) % cards;
                const slot = (sequence++ + index * 3) % 20;
                const kind = slot < 8 ? 'search' : slot < 17 ? 'card' : slot === 17 ? 'dump' : slot === 18 ? 'image' : 'health';
                const url = kind === 'search' ? '/api/search?q=' + encodeURIComponent(slot % 2 ? 'swift' : 'c:r t:creature')
                    : kind === 'card' ? '/api/cards/' + cardId(i)
                    : kind === 'dump' ? '/api/cards/' + cardId(i) + '/dump'
                    : kind === 'image' ? '/cache/' + cardId(i % IMAGE_CARDS) + '/normal.jpg' : '/api/health';
                const m = metrics[kind];
                const began = performance.now();
                try {
                    const response = await fetch(base + url, { signal: AbortSignal.timeout(10000) });
                    if (response.status !== 200) throw new Error('HTTP ' + response.status + ' ' + (await response.text()).slice(0, 200));
                    if (kind === 'image') {
                        assert.deepEqual(Buffer.from(await response.arrayBuffer()), IMAGE);
                    } else {
                        const body = await response.json();
                        if (kind === 'search') assert.ok(Array.isArray(body.data));
                        else if (kind === 'card' || kind === 'dump') assert.equal(body.data.card.scryfall_id, cardId(i));
                        else assert.equal(body.searchReady, true);
                    }
                } catch (error) {
                    m.errors++;
                    if (m.failures.length < 5) {
                        const failure = { path: url, error: error.message };
                        m.failures.push(failure);
                        console.error(JSON.stringify({ benchmark: 'HTTP soak failure', kind, ...failure }));
                    }
                }
                const elapsed = performance.now() - began;
                m.count++;
                m.maxMs = Math.max(m.maxMs, elapsed);
                // Keep a bounded recent sample for long runs.
                if (m.samples.length < 20000) m.samples.push(elapsed);
                else m.samples[(m.count - 1) % 20000] = elapsed;
                await delay(100);
            }
        }
        const progress = setInterval(() => {
            const count = Object.values(metrics).reduce((n, m) => n + m.count, 0);
            const errors = Object.values(metrics).reduce((n, m) => n + m.errors, 0);
            console.log(JSON.stringify({ elapsedSeconds: Math.round((performance.now() - start) / 1000), count, errors, rssBytes: rss.at(-1) || null }));
        }, 60000);
        try { await Promise.all(Array.from({ length: clients }, (_, index) => client(index))); }
        finally { clearInterval(progress); }
        const elapsedMs = +(performance.now() - start).toFixed(2);
        if (childClosed || writerError) throw new Error('Server or writer stopped: ' + (writerError?.message || output));
        writerThread.postMessage('stop');
        if (await bounded(writerExit, writerMode === 'mtgjson' ? 30000 : 5000) === null) throw new Error('Writer did not stop.');
        writerThread = null;
        // Wait for the asynchronous hit buffer to reach the database before checking it.
        const hitDeadline = performance.now() + 10000;
        let imageHits = 0;
        while (performance.now() < hitDeadline) {
            const hitDb = new Database(dbPath, { readonly: true, fileMustExist: true });
            try { imageHits = hitDb.prepare('SELECT SUM(hit_count) AS n FROM image_cache').get().n; }
            finally { hitDb.close(); }
            if (imageHits === metrics.image.count - metrics.image.errors) break;
            await delay(100);
        }
        assert.equal(imageHits, metrics.image.count - metrics.image.errors, 'all successful image hits persisted');
        const checkDb = new Database(dbPath, { readonly: true, fileMustExist: true });
        let integrity;
        try {
            integrity = {
                imageHits,
                quickCheck: checkDb.pragma('quick_check', { simple: true }),
                cards: checkDb.prepare('SELECT count(*) AS n FROM cards').get().n,
                sales: checkDb.prepare('SELECT count(*) AS n FROM manapool_sales').get().n,
            };
            assert.equal(integrity.quickCheck, 'ok');
            assert.equal(integrity.cards, cards);
            assert.equal(integrity.sales, cards + (writerMode === 'mtgjson' ? 0 : writerStats.writes));
        } finally { checkDb.close(); }
        const results = Object.fromEntries(Object.entries(metrics).map(([name, m]) =>
            [name, { count: m.count, errors: m.errors, ...(m.failures.length ? { failures: m.failures } : {}), ...summary(m.samples), maxMs: +m.maxMs.toFixed(2) }]));
        const total = Object.values(metrics).reduce((n, m) => n + m.count, 0);
        console.log(JSON.stringify({ benchmark: 'HTTP soak', node: process.version, seconds, cards, clients, pageSize, writerDelayMs: writerMode === "light" ? null : writerDelayMs,
            seedMs, readyMs, elapsedMs, requestsPerSecond: +(total / elapsedMs * 1000).toFixed(2),
            writer: writerStats, integrity, rssBytes: { samples: rss.length, first: rss[0] || null, last: rss.at(-1) || null,
                peak: rss.length ? Math.max(...rss) : null }, results }, null, 2));
        if (Object.values(metrics).some((m) => m.errors)) process.exitCode = 1;
    } finally {
        stopping = true;
        if (writerThread) { try { writerThread.postMessage('stop'); } catch {} await writerThread.terminate(); }
        if (child) {
            if (child.connected) {
                try { child.send({ type: 'shutdown', signal: 'soak complete' }, (error) => { if (error) child.kill('SIGKILL'); }); }
                catch { child.kill('SIGKILL'); }
            } else child.kill('SIGKILL');
            if (await bounded(childExit, 8000) === null) { child.kill('SIGKILL'); await bounded(childExit, 5000); }
        }
        const target = fs.realpathSync(root);
        if (path.dirname(target).toLowerCase() !== fs.realpathSync(os.tmpdir()).toLowerCase() ||
            !path.basename(target).startsWith('mtgdb-http-soak-')) throw new Error('Unexpected temporary directory');
        fs.rmSync(target, { recursive: true, force: true });
    }
}

if (isMainThread) main().catch((error) => { console.error(error); process.exitCode = 1; });
else if (workerData.mode === 'mtgjson') mtgjsonWriter(workerData).catch(error => { throw error; });
else if (workerData.mode === 'bulk') bulkWriter(workerData).catch(error => { throw error; });
else writer(workerData);
