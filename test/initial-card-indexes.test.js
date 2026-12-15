'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { schemaForStartup } = require('../lib/sales-indexes');
const { createDatabaseMigrations } = require('../lib/migrations');
const { rebuildFtsIndex } = require('../lib/fts-recovery');
const { createSearchExecutor } = require('../lib/search-execution');
const { initialCardBuildPending, beginInitialCardBuild, finishInitialCardBuild } = require('../lib/initial-card-indexes');

function initialize(db) {
    db.exec(schemaForStartup(db));
    createDatabaseMigrations({ getDb: () => db, log() {}, auditLog() {} }).ensureFtsIndex();
}
function hasIndex(db, name) {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(name);
}
function insert(db) {
    db.exec("INSERT INTO cards(scryfall_id, name, type_line) VALUES ('one', 'Lightning Bolt', 'Instant')");
}

test('initial card indexes are published together and never deferred for existing cards', () => {
    const db = new Database(':memory:');
    try {
        initialize(db);
        assert.equal(beginInitialCardBuild(db), true);
        assert.equal(initialCardBuildPending(db), true);
        assert.equal(hasIndex(db, 'idx_cards_name'), false);
        assert.equal(hasIndex(db, 'idx_cards_illustration_id'), false);
        assert.equal(hasIndex(db, 'idx_cards_unique_oracle'), false);
        assert.equal(hasIndex(db, 'idx_cards_unique_art'), false);
        assert.equal(hasIndex(db, 'idx_card_tags_tag'), false);
        db.exec("INSERT INTO card_tags VALUES ('one', 'keyword:flying', 'metadata')");
        insert(db);
        const search = createSearchExecutor(db);
        const query = { countSql: "SELECT count(*) AS cnt FROM cards_fts WHERE cards_fts MATCH 'Lightning'",
            pageSql: 'SELECT name FROM cards', countParams: [], pageParams: [] };
        assert.deepEqual(search(query), { indexing: true });
        assert.equal(finishInitialCardBuild(db), true);
        assert.equal(finishInitialCardBuild(db), false);
        assert.equal(hasIndex(db, 'idx_cards_name'), true);
        assert.equal(hasIndex(db, 'idx_cards_illustration_id'), true);
        assert.equal(hasIndex(db, 'idx_cards_unique_oracle'), true);
        assert.equal(hasIndex(db, 'idx_cards_unique_art'), true);
        assert.equal(hasIndex(db, 'idx_card_tags_tag'), true);
        assert.equal(db.prepare("SELECT count(*) n FROM card_tags WHERE tag = 'keyword:flying'").get().n, 1);
        assert.equal(search(query).result.totalCards, 1);
        db.exec("UPDATE cards SET name = 'Counterspell' WHERE scryfall_id = 'one'");
        assert.equal(db.prepare("SELECT count(*) AS n FROM cards_fts WHERE cards_fts MATCH 'Counterspell'").get().n, 1);
        assert.equal(beginInitialCardBuild(db), false);
        db.exec("INSERT INTO cards_fts(cards_fts, rank) VALUES ('integrity-check', 1)");
    } finally { db.close(); }
});

test('an interrupted initial build remains pending on restart and recovers through FTS repair', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-initial-index-'));
    const file = path.join(dir, 'cards.db');
    let db = new Database(file);
    try {
        db.pragma('journal_mode = WAL');
        initialize(db);
        beginInitialCardBuild(db);
        insert(db);
        db.close();
        db = new Database(file);
        db.exec(schemaForStartup(db));
        assert.equal(hasIndex(db, 'idx_cards_name'), false);
        const migrations = createDatabaseMigrations({ getDb: () => db, log() {}, auditLog() {} });
        assert.equal(migrations.ensureFtsIndex({ rebuild: false }), true);
        rebuildFtsIndex(db);
        assert.equal(initialCardBuildPending(db), false);
        assert.equal(hasIndex(db, 'idx_card_tags_tag'), true);
        assert.equal(hasIndex(db, 'idx_cards_name'), true);
        assert.equal(db.prepare("SELECT count(*) AS n FROM cards_fts WHERE cards_fts MATCH 'Lightning'").get().n, 1);
        assert.equal(migrations.ensureFtsIndex({ rebuild: false }), false);
    } finally {
        if (db.open) db.close();
        assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});

test('a failed index build rolls back and keeps its recovery markers', () => {
    const db = new Database(':memory:');
    try {
        initialize(db);
        beginInitialCardBuild(db);
        insert(db);
        db.exec('CREATE TABLE idx_cards_name (value TEXT)');
        assert.throws(() => finishInitialCardBuild(db));
        assert.equal(initialCardBuildPending(db), true);
        assert.equal(db.prepare("SELECT value FROM sync_state WHERE key = 'fts_rebuild_state'").get().value, 'pending');
        assert.equal(hasIndex(db, 'idx_cards_set'), false);
        db.exec('DROP TABLE idx_cards_name');
        assert.equal(finishInitialCardBuild(db), true);
    } finally { db.close(); }
});

test('Scryfall publishes deferred indexes on both successful and failed imports', async () => {
    const { createScryfallBulkJobs } = require('../lib/scryfall-imports');
    const { createCardTagUpserter } = require('../lib/card-tags');
    for (const fail of [false, true]) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-scry-wal-'));
        const db = new Database(path.join(dir, 'cards.db'));
        try {
            db.pragma('page_size = 16384');
            db.pragma('journal_mode = WAL');
            db.pragma('wal_autocheckpoint = 1000');
            initialize(db);
            const jobs = createScryfallBulkJobs({
                getDb: () => db,
                upsertCardTags: createCardTagUpserter({ getDb: () => db, log() {} }),
                log() {}, updateCounts() {}, cardBatchSize: 1, deferInitialCardIndexes: true,
                async streamJsonl(_file, onCard) {
                    assert.equal(initialCardBuildPending(db), true);
                    assert.equal(db.pragma('wal_autocheckpoint', { simple: true }), 16384);
                    onCard({ id: '00000000-0000-4000-8000-000000000001', name: 'Test Card', keywords: ['Flying'] });
                    if (fail) throw new Error('interrupted');
                    return { processed: 1, malformed: 0, callbackErrors: 0, truncated: false };
                },
            });
            if (fail) await assert.rejects(jobs[0].ingest('fixture'), /interrupted/);
            else await jobs[0].ingest('fixture');
            assert.equal(initialCardBuildPending(db), false);
            assert.equal(db.pragma('wal_autocheckpoint', { simple: true }), 1000);
            assert.equal(hasIndex(db, 'idx_cards_name'), true);
            assert.equal(db.prepare("SELECT count(*) AS n FROM cards_fts WHERE cards_fts MATCH 'Test'").get().n, 1);
            assert.equal(db.prepare("SELECT count(*) AS n FROM card_tags WHERE tag = 'keyword:flying'").get().n, 1);
        } finally {
            db.close();
            assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
            fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        }
    }
});
