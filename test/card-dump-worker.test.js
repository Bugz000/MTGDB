'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { readCardDump } = require('../backend/card-dump');
const { createSalesIndexReadGuard } = require('../backend/sales-indexes');
const { createSqliteSearchPool } = require('../backend/sqlite-search-pool');

test('dump worker returns the complete JSON snapshot and honors index readiness', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-dump-worker-'));
    const dbPath = path.join(root, 'cards.db');
    const db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.exec(`
        CREATE TABLE cards (scryfall_id TEXT PRIMARY KEY, oracle_id TEXT, illustration_id TEXT, mtgjson_data TEXT, scryfall_data TEXT, legalities TEXT);
        CREATE TABLE manapool_sales (id TEXT PRIMARY KEY, scryfall_id TEXT, date INTEGER, price REAL, raw_data TEXT);
        CREATE TABLE image_cache (scryfall_id TEXT);
        CREATE TABLE card_tags (scryfall_id TEXT, tag TEXT);
        CREATE TABLE oracle_tags (oracle_id TEXT, slug TEXT);
        CREATE TABLE illustration_tags (illustration_id TEXT, slug TEXT);
        CREATE TABLE rulings (oracle_id TEXT, published_at TEXT, comment TEXT);
        CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
        INSERT INTO cards VALUES ('card', 'oracle', 'art', '{"name":"Example"}', '{}', '{}');
        INSERT INTO manapool_sales VALUES ('sale', 'card', 123, 4.5, '{"full":true}');
        INSERT INTO card_tags VALUES ('card', 'flying');
        INSERT INTO oracle_tags VALUES ('oracle', 'draw');
        INSERT INTO illustration_tags VALUES ('art', 'sword');
        INSERT INTO rulings VALUES ('oracle', '2026-01-01', 'Rule');
    `);
    const pool = createSqliteSearchPool({
        workerPath: path.join(__dirname, '..', 'backend', 'sqlite-card-dump-worker.js'),
        dbPath, size: 1, maxPending: 64,
    });
    t.after(async () => {
        await pool.close();
        db.close();
        assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
        assert.ok(path.basename(root).startsWith('mtgdb-dump-worker-'));
        fs.rmSync(root, { recursive: true, force: true });
    });
    const withSalesIndexes = createSalesIndexReadGuard();
    const expected = db.transaction(() => readCardDump(db, 'card', { withSalesIndexes }))();
    const result = await pool.query({ cardId: 'card' });
    assert.equal(result.status, 200);
    assert.deepEqual(JSON.parse(Buffer.from(result.bytes).toString('utf8')), expected.body);
    assert.equal((await pool.query({ cardId: 'missing' })).status, 404);
    const burst = await Promise.all(Array.from({ length: 32 }, () => pool.query({ cardId: 'card' })));
    assert.ok(burst.every((item) => item.status === 200));
    db.prepare('INSERT INTO sync_state VALUES (?, ?)').run('manapool_sales_index_state', 'pending');
    const pending = await pool.query({ cardId: 'card' });
    assert.equal(pending.status, 503);
    assert.match(pending.error, /being prepared/);
    await assert.rejects(pool.query({ cardId: 'card' }, { signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('worker-backed dump returns retryable busy and ignores disconnected clients', async () => {
    const { EventEmitter } = require('node:events');
    const { registerCardRoutes } = require('../backend/routes/cards');
    function handler(readDump) {
        const routes = new Map();
        registerCardRoutes({ get: (url, fn) => routes.set(url, fn) }, {
            getDb: () => { throw new Error('HTTP thread must not read the dump'); },
            route: (fn) => fn, readCardId: (req) => req.params.scryfallId,
            jsonError: (res, status, error) => res.status(status).json({ error }),
            readDump, log: () => {},
        });
        return routes.get('/api/cards/:scryfallId/dump');
    }
    function response() {
        return Object.assign(new EventEmitter(), {
            headers: {}, statusCode: 200, writableEnded: false,
            set(key, value) { this.headers[key] = value; return this; },
            status(code) { this.statusCode = code; return this; },
            json(body) { this.body = body; return this; },
        });
    }
    const req = { params: { scryfallId: 'card' } };
    const busy = response();
    await handler(async () => { throw Object.assign(new Error('busy'), { code: 'SEARCH_BUSY' }); })(req, busy);
    assert.equal(busy.statusCode, 503);
    assert.equal(busy.headers['Retry-After'], '5');
    assert.match(busy.body.error, /busy/);

    const disconnected = response();
    let signal;
    const pending = handler((_id, options) => {
        signal = options.signal;
        return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    })(req, disconnected);
    disconnected.emit('close');
    await pending;
    assert.equal(signal.aborted, true);
    assert.equal(disconnected.body, undefined);
    assert.equal(disconnected.listenerCount('close'), 0);
});
