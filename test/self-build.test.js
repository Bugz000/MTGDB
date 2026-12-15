'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { Worker } = require('node:worker_threads');
const { once } = require('node:events');
const Database = require('better-sqlite3');

const ID = '00000000-0000-4000-8000-000000000001';
const ORACLE = '00000000-0000-4000-8000-000000000002';
const ART = '00000000-0000-4000-8000-000000000003';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function listen(server) {
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    return server.address().port;
}

async function close(server) {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function fixtureServer() {
    const mtgjson = Buffer.from(JSON.stringify({ data: { TST: { cards: [{
        uuid: 'fixture-mtgjson', name: 'Fixture Lightning', setCode: 'TST',
        identifiers: { scryfallId: ID },
    }] } } }));
    const sha = crypto.createHash('sha256').update(mtgjson).digest('hex');
    const card = {
        id: ID, oracle_id: ORACLE, illustration_id: ART, name: 'Fixture Lightning',
        set: 'tst', set_name: 'Fixture Set', collector_number: '1', lang: 'en',
        type_line: 'Instant', oracle_text: 'Deal 3 damage.', colors: ['R'],
        color_identity: ['R'], layout: 'normal', nonfoil: true,
    };
    const jsonl = {
        default_cards: card,
        rulings: { oracle_id: ORACLE, published_at: '2026-01-01', source: 'wotc', comment: 'Fixture ruling.' },
        oracle_tags: { id: 'oracle-tag', slug: 'damage', label: 'Damage', taggings: [{ oracle_id: ORACLE }] },
        art_tags: { id: 'art-tag', slug: 'lightning', label: 'Lightning', taggings: [{ illustration_id: ART }] },
    };
    const mana = Buffer.from(JSON.stringify({ data: [{ scryfall_id: ID, price_cents_nm: 125 }] }) + ' '.repeat(1024 * 1024));
    const archives = Object.fromEntries(Object.entries(jsonl).map(([key, value]) =>
        [key, zlib.gzipSync(JSON.stringify(value) + '\n')]));
    const requests = new Map();
    let base;
    const server = http.createServer((req, res) => {
        const route = new URL(req.url, 'http://localhost').pathname;
        requests.set(route, (requests.get(route) || 0) + 1);
        let body;
        if (route === '/mtgjson') body = mtgjson;
        else if (route === '/sha') body = Buffer.from(sha + '\n');
        else if (route === '/mana') body = zlib.gzipSync(mana);
        else if (route === '/back') body = Buffer.from('fixture image');
        else if (route === '/listing') body = Buffer.from(JSON.stringify({ data: Object.keys(archives).map((type) => ({
            type, updated_at: '2026-01-01T00:00:00Z', jsonl_download_uri: base + '/bulk/' + type,
        })) }));
        else if (route.startsWith('/bulk/')) body = archives[route.slice(6)];
        if (!body) { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { 'Content-Length': body.length });
        res.end(body);
    });
    base = 'http://127.0.0.1:' + await listen(server);
    return { base, requests, close: () => close(server) };
}

async function stop(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
    if (child.connected) {
        try { child.send({ type: 'shutdown', signal: 'test shutdown' }, (error) => { if (error) child.kill(); }); }
        catch { child.kill(); }
    } else child.kill();
    let timer;
    const result = await Promise.race([exited, new Promise((resolve) => { timer = setTimeout(() => resolve(null), 7000); })]);
    clearTimeout(timer);
    if (result === null) child.kill('SIGKILL');
    assert.equal(result, 0, 'server process stopped gracefully');
}

function readState(file) {
    if (!fs.existsSync(file)) return null;
    let db;
    try {
        db = new Database(file, { readonly: true, fileMustExist: true, timeout: 100 });
        return Object.fromEntries(db.prepare('SELECT key, value FROM sync_state').all().map((row) => [row.key, row.value]));
    } catch (error) {
        return null;
    } finally {
        db?.close();
    }
}

test('empty storage builds from all sources and restarts without duplicate records', { timeout: 60000 }, async () => {
    const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-self-build-'));
    const dbPath = path.join(storage, 'local-db', 'custom.db');
    const fixture = await fixtureServer();
    const reservation = http.createServer();
    const port = await listen(reservation);
    await close(reservation);
    const url = 'http://127.0.0.1:' + port;
    let child;
    let output = '';
    let spawnError;
    function start() {
        output = '';
        spawnError = null;
        child = fork(path.resolve(__dirname, '..', 'server.js'), {
            env: {
                ...process.env, PORT: String(port), MTG_HOST: '127.0.0.1', MTG_HEADLESS: '1', MTG_SUPERVISED: '1',
                MTG_STORAGE_DIR: path.join(storage, 'data'), MTG_DB_PATH: dbPath, MTG_ADMIN_TOKEN: '', MTG_STATS_PERSIST_INTERVAL_MS: '1000', MTGJSON_API_URL: fixture.base + '/mtgjson',
                MTGJSON_SHA_URL: fixture.base + '/sha', MANAPOOL_SINGLES_URL: fixture.base + '/mana',
                SCRYFALL_BULK_LIST_URL: fixture.base + '/listing', MTG_CARD_BACK_PHOTO_URL: fixture.base + '/back',
            },
            stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        });
        child.on('error', (error) => { spawnError = error; });
        for (const stream of [child.stdout, child.stderr]) {
            stream.setEncoding('utf8');
            stream.on('data', (chunk) => { output = (output + chunk).slice(-16000); });
        }
    }
    async function waitForBuild(previousSync = 0) {
        const deadline = Date.now() + 25000;
        while (Date.now() < deadline) {
            if (spawnError) throw spawnError;
            if (child.exitCode !== null) throw new Error('Server exited: ' + child.exitCode);
            const state = readState(dbPath);
            if (state?.mtgjson_sha256 && state.scryfall_bulk_updated_at && state.scryfall_rulings_updated_at &&
                state.scryfall_oracle_tags_updated_at && state.scryfall_art_tags_updated_at &&
                Number(state.manapool_last_sync) > previousSync) return state;
            await delay(50);
        }
        throw new Error('Timed out waiting for source imports');
    }
    async function verifyApi() {
        const denied = await fetch(url + '/api/admin/resync/unknown', {
            method: 'POST', headers: { Origin: 'https://attacker.example' },
        });
        assert.equal(denied.status, 403);
        const local = await fetch(url + '/api/admin/resync/unknown', { method: 'POST' });
        assert.equal(local.status, 400);
        const health = await (await fetch(url + '/api/health')).json();
        assert.equal(health.searchReady, true);
        for (const source of Object.values(health.sources)) assert.equal(source.synced, true);
        const search = await fetch(url + '/api/search?q=Fixture');
        assert.equal(search.status, 200);
        const results = await search.json();
        assert.equal(results.total_cards, 1);
        assert.equal(results.data[0].scryfall_id, ID);
        const response = await fetch(url + '/api/cards/' + ID);
        assert.equal(response.status, 200);
        const { data } = await response.json();
        assert.equal(data.card.name, 'Fixture Lightning');
        assert.equal(data.card.mtgjson_uuid, 'fixture-mtgjson');
        assert.equal(data.historical_sales.length, 1);
        assert.equal(data.historical_sales[0].price, 1.25);
        const dumpResponse = await fetch(url + '/api/cards/' + ID + '/dump');
        assert.equal(dumpResponse.status, 200);
        assert.match(dumpResponse.headers.get('content-type'), /application\/json/);
        const dump = await dumpResponse.json();
        assert.equal(dump.success, true);
        assert.equal(dump.data.card.scryfall_id, ID);
        assert.equal(dump.data.sales.length, 1);
        assert.equal(dump.data.sales[0].price, 1.25);
        const details = await Promise.all(Array.from({ length: 12 }, () => fetch(url + '/api/cards/' + ID)));
        assert.ok(details.every((response) => response.status === 200), 'concurrent details fit in the bounded queue');
        await Promise.all(details.map((response) => response.arrayBuffer()));
        const burst = await Promise.all(Array.from({ length: 12 }, () => fetch(url + '/api/cards/' + ID + '/dump')));
        assert.ok(burst.every((response) => response.status === 200), 'concurrent dumps fit in the bounded queue');
        await Promise.all(burst.map((response) => response.arrayBuffer()));
        assert.equal(data.rulings[0].comment, 'Fixture ruling.');
        assert.ok(data.tags.some((tag) => tag.tag === 'otag:damage'));
        assert.ok(data.tags.some((tag) => tag.tag === 'art:lightning'));
    }
    async function verifyCachedImagesUnderWriteLock() {
        const imageDir = path.join(storage, 'data', 'cache', 'images');
        fs.mkdirSync(imageDir, { recursive: true });
        const image = Buffer.from('fixture cached image');
        fs.writeFileSync(path.join(imageDir, 'fixture.jpg'), image);
        const db = new Database(dbPath);
        try {
            const insert = db.prepare('INSERT OR REPLACE INTO image_cache(scryfall_id, type, face, rel_path, bytes, cached_at) VALUES (?, ?, ?, ?, ?, ?)');
            db.transaction(() => {
                for (const type of ['small', 'normal', 'large', 'png', 'art_crop', 'border_crop']) {
                    insert.run(ID, type, 'front', 'fixture.jpg', image.length, Date.now());
                }
            })();
        } finally { db.close(); }
        const holder = new Worker(`
            const { parentPort, workerData } = require('node:worker_threads');
            const Database = require(workerData.modulePath);
            const db = new Database(workerData.dbPath);
            db.exec('BEGIN IMMEDIATE');
            parentPort.postMessage('locked');
            const timer = setTimeout(() => { db.exec('ROLLBACK'); db.close(); }, 10000);
            parentPort.once('message', () => { clearTimeout(timer); db.exec('ROLLBACK'); db.close(); });
        `, { eval: true, workerData: { dbPath, modulePath: require.resolve('better-sqlite3') } });
        let lockedAt;
        try {
            const [message] = await once(holder, 'message');
            lockedAt = Date.now();
            assert.equal(message, 'locked');
            const options = () => ({ signal: AbortSignal.timeout(3000) });
            const response = await fetch(url + '/cache/' + ID + '/normal.jpg', options());
            assert.equal(response.status, 200);
            assert.deepEqual(Buffer.from(await response.arrayBuffer()), image);
            // Allow both image hits and a periodic stats snapshot to attempt a write.
            await delay(1500);
            const [health, cached] = await Promise.all([
                fetch(url + '/api/health', options()),
                fetch(url + '/cache/' + ID + '/normal.jpg', options()),
            ]);
            assert.equal((await health.json()).searchReady, true);
            assert.equal(cached.status, 200);
            assert.deepEqual(Buffer.from(await cached.arrayBuffer()), image);
        } finally {
            holder.postMessage('release');
            await holder.terminate();
        }
        const deadline = Date.now() + 5000;
        let snapshotAt = 0;
        while (Date.now() < deadline) {
            const check = new Database(dbPath, { readonly: true, fileMustExist: true });
            try { snapshotAt = check.prepare("SELECT updated_at FROM sync_state WHERE key = 'stats_snapshot_v1'").get()?.updated_at || 0; }
            finally { check.close(); }
            if (snapshotAt > lockedAt) break;
            await delay(50);
        }
        assert.ok(snapshotAt > lockedAt, 'periodic stats snapshot eventually persists after the lock');
    }
    try {
        // Simulate an unavailable database path, then make it writable again.
        const blockedPath = dbPath;
        fs.mkdirSync(blockedPath, { recursive: true });
        start();
        const retryDeadline = Date.now() + 10000;
        let retrying = false;
        while (Date.now() < retryDeadline) {
            try {
                const health = await (await fetch(url + '/api/health')).json();
                if (health.status.startsWith('RETRYING')) {
                    assert.equal(health.searchReady, false);
                    retrying = true;
                    break;
                }
            } catch { /* listener is still starting */ }
            await delay(50);
        }
        assert.equal(retrying, true, 'startup retries without replacing the blocked path');
        assert.equal((await fetch(url + '/')).status, 200, 'interface is available before the database');
        assert.equal((await fetch(url + '/log')).status, 200, 'live log is available before the database');
        assert.equal((await fetch(url + '/api/log')).status, 200, 'log feed is available before the database');
        const searchUnavailable = await fetch(url + '/api/search?q=fixture');
        assert.equal(searchUnavailable.status, 503);
        assert.equal(searchUnavailable.headers.get('Retry-After'), '5');
        assert.equal((await searchUnavailable.json()).code, 'search_unavailable');
        fs.rmdirSync(blockedPath);
        const state = await waitForBuild();
        await verifyApi();
        await verifyCachedImagesUnderWriteLock();
        await stop(child);
        start();
        const restartDeadline = Date.now() + 25000;
        let reused = false;
        while (Date.now() < restartDeadline) {
            try {
                const health = await (await fetch(url + '/api/health')).json();
                if (health.sources?.manapool?.state === 'Up to Date') { reused = true; break; }
            } catch { /* listener is still starting */ }
            if (child.exitCode !== null) throw new Error('Server exited: ' + child.exitCode);
            await delay(50);
        }
        assert.equal(reused, true, 'restart reuses the completed ManaPool import');
        assert.equal(readState(dbPath).manapool_last_sync, state.manapool_last_sync);
        await verifyApi();
        // Exercise the admin action through the importer and its nested repair worker.
        const repairDb = new Database(dbPath);
        try {
            repairDb.prepare('INSERT INTO image_cache(scryfall_id, type, face, rel_path, cached_at) VALUES (?, ?, ?, ?, ?)')
                .run('stale-fixture', 'normal', 'front', 'missing-fixture.jpg', 1);
        } finally { repairDb.close(); }
        const heal = await fetch(url + '/api/admin/resync/heal', { method: 'POST' });
        assert.equal(heal.status, 200);
        const healDeadline = Date.now() + 10000;
        let healed = false;
        while (Date.now() < healDeadline) {
            const check = new Database(dbPath, { readonly: true, fileMustExist: true });
            try { healed = !check.prepare('SELECT 1 FROM image_cache WHERE scryfall_id = ?').get('stale-fixture'); }
            finally { check.close(); }
            if (healed) break;
            await delay(50);
        }
        assert.equal(healed, true, 'admin heal completes image reconciliation');
        assert.equal((await fetch(url + '/api/health')).status, 200);
        assert.equal(fixture.requests.get('/mtgjson'), 1, 'unchanged MTGJSON is not downloaded again');
        assert.equal(fixture.requests.get('/mana'), 1, 'same-day ManaPool archive is reused');
        for (const type of ['default_cards', 'rulings', 'oracle_tags', 'art_tags']) {
            assert.equal(fixture.requests.get('/bulk/' + type), 1, 'unchanged ' + type + ' is not downloaded again');
        }
    } catch (error) {
        throw new Error(error.message + '\nServer output:\n' + output, { cause: error });
    } finally {
        try { await stop(child); } finally {
            await fixture.close();
            assert.equal(path.dirname(path.resolve(storage)), path.resolve(os.tmpdir()));
            assert.ok(path.basename(storage).startsWith('mtgdb-self-build-'));
            fs.rmSync(storage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        }
    }
});
