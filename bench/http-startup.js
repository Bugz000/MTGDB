'use strict';

// Measure a real service process against a disposable, populated production schema.
const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const Database = require('better-sqlite3');
const { DB_PRAGMAS, SCHEMA_SQL, SALES_LOOKUP_INDEX_SQL, SALES_SCRYFALL_INDEX_SQL } = require('../backend/schema');
const { createDatabaseMigrations } = require('../backend/migrations');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const id = (i) => '00000000-0000-4000-8000-' + i.toString(16).padStart(12, '0');
const ms = (n) => Number(n.toFixed(2));

function seed(dbPath, cards, sales) {
    const started = performance.now();
    const db = new Database(dbPath);
    try {
        for (const pragma of DB_PRAGMAS) db.pragma(pragma);
        db.exec(SCHEMA_SQL);
        db.exec('DROP INDEX IF EXISTS idx_sales_lookup; DROP INDEX IF EXISTS idx_sales_scryfall;');
        const ids = Array.from({ length: cards }, (_, i) => id(i + 1));
        const insertCard = db.prepare('INSERT INTO cards(scryfall_id, name, type_line, oracle_text, flavor_text, scryfall_synced_at) VALUES (?, ?, ?, ?, ?, ?)');
        const cardBatch = db.transaction((start, end) => {
            for (let i = start; i < end; i++) insertCard.run(ids[i], i % 100 === 0 ? 'Swift Flight ' + i : 'Synthetic Card ' + i,
                'Creature — Test', i % 10 === 0 ? 'Swift flight grants flying and vigilance.' : 'A steady companion walks the forest.',
                'Synthetic flavor text.', 1);
        });
        for (let start = 0; start < cards; start += 5000) cardBatch(start, Math.min(cards, start + 5000));
        createDatabaseMigrations({ getDb: () => db, log: () => {}, auditLog: () => {} }).ensureFtsIndex();
        const insertSale = db.prepare('INSERT INTO manapool_sales(id, scryfall_id, date, price, condition, foil, language, quantity, raw_data, source_date, ingested_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        const saleBatch = db.transaction((start, end) => {
            for (let i = start; i < end; i++) insertSale.run('sale-' + i, ids[i % cards], 1700000000 + i, 1.25,
                'NM', 0, 'en', 1, '{"fixture":true}', '2026-01-01', 1);
        });
        for (let start = 0; start < sales; start += 10000) saleBatch(start, Math.min(sales, start + 10000));
        db.exec(SALES_SCRYFALL_INDEX_SQL);
        db.exec(SALES_LOOKUP_INDEX_SQL);
        db.pragma('wal_checkpoint(TRUNCATE)');
    } finally { db.close(); }
    return ms(performance.now() - started);
}

function listen(server) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    });
}
function close(server) {
    return new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); });
}

async function run(dbPath, storage, sourceUrl, port, supervised) {
    const started = performance.now();
    const child = fork(path.join(__dirname, '..', 'server.js'), {
        env: { ...process.env, PORT: String(port), MTG_HOST: '127.0.0.1', MTG_HEADLESS: '1', MTG_SUPERVISED: supervised ? '0' : '1',
            MTG_STORAGE_DIR: storage, MTG_DB_PATH: dbPath, MTG_ADMIN_TOKEN: '',
            MTGJSON_API_URL: sourceUrl, MTGJSON_SHA_URL: sourceUrl, MANAPOOL_SINGLES_URL: sourceUrl, SCRYFALL_BULK_LIST_URL: sourceUrl },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output = (output + chunk).slice(-8000); });
    const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
    const base = 'http://127.0.0.1:' + port;
    async function get(route) {
        const response = await fetch(base + route, { signal: AbortSignal.timeout(5000) });
        if (!response.ok) throw new Error(route + ': HTTP ' + response.status);
        return response.json();
    }
    try {
        let healthMs, readyMs;
        const deadline = started + 120000;
        while (performance.now() < deadline) {
            if (child.exitCode !== null || child.signalCode !== null) throw Error('Service exited: ' + output);
            try {
                const health = await get('/api/health');
                if (healthMs === undefined) healthMs = ms(performance.now() - started);
                if (health.searchReady) { readyMs = ms(performance.now() - started); break; }
            } catch { /* listener is starting */ }
            await sleep(20);
        }
        if (readyMs === undefined) throw Error('Readiness timed out: ' + output);
        let t = performance.now();
        const detail = await get('/api/cards/' + id(1));
        const firstDetailMs = ms(performance.now() - t);
        assert.equal(detail.data.card.scryfall_id, id(1));
        t = performance.now();
        const search = await get('/api/search?q=swift');
        const firstSearchMs = ms(performance.now() - t);
        assert.ok(search.total_cards > 0);
        const warm = [];
        for (let i = 0; i < 10; i++) {
            t = performance.now();
            await get('/api/cards/' + id(1));
            warm.push(performance.now() - t);
        }
        warm.sort((a, b) => a - b);
        return { healthMs, readyMs, firstDetailMs, firstSearchMs, warmDetailP50Ms: ms(warm[4]), warmDetailP95Ms: ms(warm[9]) };
    } finally {
        if (child.connected) child.send({ type: 'shutdown', signal: 'benchmark complete' }, (error) => { if (error) child.kill('SIGKILL'); });
        else if (child.exitCode === null) child.kill('SIGKILL');
        let timer;
        const timeout = new Promise((resolve) => { timer = setTimeout(() => { child.kill('SIGKILL'); resolve(null); }, 8000); });
        const code = await Promise.race([exited, timeout]);
        clearTimeout(timer);
        if (code !== 0) throw Error('Service did not shut down cleanly: ' + code + '\n' + output);
    }
}

async function main() {
    const cards = Math.max(1000, Number(process.argv[2]) || 100000);
    const sales = Math.max(1000, Number(process.argv[3]) || 1000000);
    const samples = Math.max(1, Number(process.argv[4]) || 3);
    const supervised = process.argv.includes('--supervised');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-http-startup-'));
    const storage = path.join(dir, 'data');
    const dbPath = path.join(dir, 'cards.db');
    fs.mkdirSync(storage);
    const source = http.createServer((req, res) => { res.writeHead(503); res.end(); });
    const reservation = http.createServer();
    try {
        const sourcePort = await listen(source);
        const port = await listen(reservation);
        await close(reservation);
        const seedMs = seed(dbPath, cards, sales);
        const dbBytes = fs.statSync(dbPath).size;
        const runs = [];
        for (let i = 0; i < samples; i++) runs.push(await run(dbPath, storage, 'http://127.0.0.1:' + sourcePort, port, supervised));
        console.log(JSON.stringify({ node: process.version, cards, sales, samples, supervised, seedMs, dbBytes, runs,
            note: 'Fresh process per run; OS file cache is not flushed. Source requests return 503 locally. ' +
                (supervised ? 'Timings include the supervisor process.' : 'Timings exclude the supervisor process.') }, null, 2));
    } finally {
        if (source.listening) await close(source);
        if (reservation.listening) await close(reservation);
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
