'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { SCHEMA_SQL } = require('../lib/schema');
const { readCardDetails, readCardSales } = require('../lib/card-details');
const { createSalesIndexReadGuard } = require('../lib/sales-indexes');
const { registerCardRoutes } = require('../lib/routes/cards');
const { readCardId, parseJsonColumns } = require('../lib/card-utils');

const id = '00000000-0000-4000-8000-000000000001';

test('paged sales preserve the default 500-row detail and cap later pages', () => {
    const db = new Database(':memory:');
    try {
        db.exec(SCHEMA_SQL);
        db.prepare('INSERT INTO cards(scryfall_id,name) VALUES (?,?)').run(id, 'Card');
        const insert = db.prepare('INSERT INTO manapool_sales(id,scryfall_id,date,price) VALUES (?,?,?,?)');
        db.transaction(() => { for (let i = 0; i < 520; i++) insert.run('sale-' + i, id, i, i); })();
        const guard = createSalesIndexReadGuard();
        const full = readCardDetails(db, id, { withSalesIndexes: guard }).body.data;
        assert.equal(full.historical_sales.length, 500);
        assert.equal(full.sales_total, undefined, 'default response stays unchanged');
        const first = readCardDetails(db, id, { withSalesIndexes: guard, salesLimit: 50 }).body.data;
        assert.equal(first.sales_total, 500);
        assert.equal(first.sales_next_offset, 50);
        const rows = first.historical_sales.slice();
        let offset = first.sales_next_offset;
        while (offset !== null) {
            const page = readCardSales(db, id, { withSalesIndexes: guard, limit: 100, offset }).body.data;
            rows.push(...page.historical_sales);
            offset = page.sales_next_offset;
        }
        assert.deepEqual(rows, full.historical_sales);
        assert.equal(readCardSales(db, 'missing').status, 404);
        const pending = (_db, _read) => null;
        assert.equal(readCardDetails(db, id, { withSalesIndexes: pending, salesLimit: 50 }).body.data.sales_pending, true);
        assert.equal(readCardSales(db, id, { withSalesIndexes: pending }).body.data.sales_pending, true);
    } finally { db.close(); }
});

test('sales routes validate limits and forward paging to the worker', async () => {
    const routes = new Map(), calls = [];
    registerCardRoutes({ get: (path, handler) => routes.set(path, handler) }, {
        getDb: () => null, route: fn => fn, readCardId, parseJsonColumns,
        jsonError: (res, status, error) => { res.statusCode = status; res.body = { error }; },
        queueForEnrichmentIfMissing() {}, log() {},
        readDetail: async (key, options) => { calls.push([key, options]); return { status: 404, error: 'missing' }; },
        readSales: async (key, options) => { calls.push([key, options]); return { status: 200, body: { success: true } }; },
    });
    function response() { return { once() {}, off() {}, json(body) { this.body = body; }, set() { return this; } }; }
    const detail = routes.get('/api/cards/:scryfallId');
    const sales = routes.get('/api/cards/:scryfallId/sales');
    const bad = response();
    detail({ params: { scryfallId: id }, query: { sales_limit: '101' } }, bad);
    assert.equal(bad.statusCode, 400);
    await detail({ params: { scryfallId: id }, query: { sales_limit: '50' } }, response());
    assert.equal(calls[0][1].salesLimit, 50);
    const good = response();
    await sales({ params: { scryfallId: id }, query: { offset: '50', limit: '25' } }, good);
    assert.equal(calls[1][1].offset, 50);
    assert.equal(calls[1][1].limit, 25);
    assert.deepEqual(good.body, { success: true });
    for (const query of [{ offset: '-1' }, { limit: '0' }, { offset: '500' }, { limit: ['50'] }]) {
        const res = response();
        sales({ params: { scryfallId: id }, query }, res);
        assert.equal(res.statusCode, 400);
    }
});

test('detail worker encodes paged sales and subsequent pages', async (t) => {
    const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
    const { createSqliteSearchPool } = require('../lib/sqlite-search-pool');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtg-sales-pages-'));
    const dbPath = path.join(dir, 'cards.db');
    const db = new Database(dbPath);
    try {
        db.exec(SCHEMA_SQL);
        db.prepare('INSERT INTO cards(scryfall_id,name) VALUES (?,?)').run(id, 'Card');
        const insert = db.prepare('INSERT INTO manapool_sales(id,scryfall_id,date,price) VALUES (?,?,?,?)');
        db.transaction(() => { for (let i = 0; i < 75; i++) insert.run('sale-' + i, id, i, i); })();
    } finally { db.close(); }
    const pool = createSqliteSearchPool({ workerPath: require.resolve('../lib/sqlite-card-details-worker'), dbPath, size: 1 });
    t.after(async () => { await pool.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    await pool.warm();
    const first = await pool.query({ cardId: id, salesLimit: 50 });
    const body = JSON.parse(Buffer.from(first.bytes).toString()).data;
    assert.equal(body.historical_sales.length, 50);
    assert.equal(body.sales_next_offset, 50);
    const second = await pool.query({ cardId: id, operation: 'sales', limit: 50, offset: 50 });
    const next = JSON.parse(Buffer.from(second.bytes).toString()).data;
    assert.equal(next.historical_sales.length, 25);
    assert.equal(next.sales_total, 75);
    assert.equal(next.sales_next_offset, null);
});
