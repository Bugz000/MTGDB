'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const Database = require('better-sqlite3');
const { readCardDetails } = require('../backend/card-details');
const { createSalesIndexReadGuard } = require('../backend/sales-indexes');
const { createSqliteSearchPool } = require('../backend/sqlite-search-pool');
const { registerCardRoutes } = require('../backend/routes/cards');

test('detail worker matches the snapshot response and respects pending sales indexes', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-detail-worker-'));
    const dbPath = path.join(root, 'cards.db');
    const db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.exec(`
        CREATE TABLE cards (scryfall_id TEXT PRIMARY KEY, oracle_id TEXT, illustration_id TEXT, scryfall_synced_at INTEGER, mtgjson_data TEXT, scryfall_data TEXT, legalities TEXT);
        CREATE TABLE manapool_sales (scryfall_id TEXT, date INTEGER, price REAL, condition TEXT, foil INTEGER, language TEXT, quantity INTEGER, source_date TEXT);
        CREATE TABLE image_cache (scryfall_id TEXT, type TEXT, face TEXT, cached_at INTEGER);
        CREATE TABLE card_tags (scryfall_id TEXT, tag TEXT, source TEXT);
        CREATE TABLE oracle_tags (oracle_id TEXT, slug TEXT, label TEXT);
        CREATE TABLE illustration_tags (illustration_id TEXT, slug TEXT, label TEXT);
        CREATE TABLE rulings (oracle_id TEXT, published_at TEXT, source TEXT, comment TEXT);
        CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
        INSERT INTO cards VALUES ('card', 'oracle', 'art', NULL, '{"name":"Example"}', '{}', '{}');
        INSERT INTO manapool_sales VALUES ('card', 123, 4.5, 'NM', 0, 'en', 1, '2026-01-01');
        INSERT INTO card_tags VALUES ('card', 'flying', NULL);
        INSERT INTO oracle_tags VALUES ('oracle', 'draw', 'Draw');
        INSERT INTO illustration_tags VALUES ('art', 'sword', 'Sword');
        INSERT INTO rulings VALUES ('oracle', '2026-01-01', 'wotc', 'Rule');
    `);
    const pool = createSqliteSearchPool({
        workerPath: path.join(__dirname, '..', 'backend', 'sqlite-card-details-worker.js'),
        dbPath, size: 2, maxPending: 16,
    });
    t.after(async () => {
        await pool.close();
        db.close();
        assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
        assert.ok(path.basename(root).startsWith('mtgdb-detail-worker-'));
        fs.rmSync(root, { recursive: true, force: true });
    });
    const withSalesIndexes = createSalesIndexReadGuard();
    const expected = db.transaction(() => readCardDetails(db, 'card', { withSalesIndexes }))();
    const result = await pool.query({ cardId: 'card' });
    assert.equal(result.status, 200);
    assert.equal(result.needsEnrichment, true);
    assert.deepEqual(result.summary, expected.summary);
    assert.deepEqual(JSON.parse(Buffer.from(result.bytes).toString('utf8')), expected.body);
    assert.equal((await pool.query({ cardId: 'missing' })).status, 404);
    db.prepare('INSERT INTO sync_state VALUES (?, ?)').run('manapool_sales_index_state', 'pending');
    const pending = await pool.query({ cardId: 'card' });
    const body = JSON.parse(Buffer.from(pending.bytes).toString('utf8'));
    assert.equal(body.data.sales_pending, true);
    assert.deepEqual(body.data.historical_sales, []);
    await assert.rejects(pool.query({ cardId: 'card' }, { signal: AbortSignal.abort() }), { name: 'AbortError' });
    await pool.reset();
    assert.equal((await pool.query({ cardId: 'missing' })).status, 404);
});

test('detail route reports a full queue and cancels disconnected clients', async () => {
    const routes = new Map();
    function handler(readDetail) {
        registerCardRoutes({ get: (url, fn) => routes.set(url, fn) }, {
            getDb: () => { throw new Error('Unexpected HTTP thread read'); },
            route: (fn) => fn, readCardId: (req) => req.params.scryfallId,
            jsonError: (res, status, error) => res.status(status).json({ error }),
            readDetail, log: () => {},
        });
        return routes.get('/api/cards/:scryfallId');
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
    assert.equal(busy.headers['Retry-After'], '1');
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
