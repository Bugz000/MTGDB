'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createReadinessReader } = require('../backend/readiness');
const { registerStatusRoutes } = require('../backend/routes/status');

test('readiness reflects actual cards, the FTS index and durable source markers', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE cards (id TEXT); CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT)');
    const stats = { dbStatus: 'ONLINE (WAL)', mtgjsonState: 'Idle', scryfallState: 'Checking', manapoolState: 'Waiting' };
    let fts = true;
    let currentDb = db;
    const read = createReadinessReader({ getDb: () => currentDb, isFtsReady: () => fts, stats });
    try {
        assert.equal(read().searchReady, false);
        db.exec("INSERT INTO cards VALUES ('card'); INSERT INTO sync_state VALUES ('mtgjson_sha256', 'sha')");
        let status = read();
        assert.equal(status.searchReady, true);
        assert.deepEqual(status.sources.mtgjson, { synced: true, state: 'Idle' });
        assert.deepEqual(status.sources.scryfall, { synced: false, state: 'Checking' });
        db.exec("INSERT INTO sync_state VALUES ('scryfall_bulk_updated_at', '1'), ('scryfall_rulings_updated_at', '1'), ('scryfall_oracle_tags_updated_at', '1'), ('scryfall_art_tags_updated_at', '1'), ('manapool_last_date', '2026-12-15')");
        status = read();
        assert.equal(status.sources.scryfall.synced, true);
        assert.equal(status.sources.manapool.synced, true);
        fts = false;
        assert.equal(read().searchReady, false);
        fts = true;
        stats.dbStatus = 'RECOVERING';
        assert.equal(read().searchReady, false);
        stats.dbStatus = 'ONLINE (WAL)';
        currentDb = null;
        assert.equal(read().searchReady, false);
        currentDb = db;
        assert.equal(read().searchReady, true);
        const routes = new Map();
        registerStatusRoutes({ get: (url, handler) => routes.set(url, handler) }, {
            stats, requestRing: [], getGeneration: () => 1, getReadiness: read,
        });
        let body;
        routes.get('/api/health')({}, { json: (value) => { body = value; } });
        assert.equal(body.searchReady, true);
        assert.equal(body.sources.mtgjson.synced, true);
    } finally {
        db.close();
    }
});
