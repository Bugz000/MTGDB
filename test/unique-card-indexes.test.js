'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { SCHEMA_SQL } = require('../lib/schema');
const { schemaForStartup } = require('../lib/sales-indexes');
const { cardIndexesNeedMaintenance, maintainCardIndexes } = require('../lib/card-index-maintenance');
const { createWorkerTask } = require('../lib/worker-task');

test('existing catalogs publish unique search indexes in a worker', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-unique-index-'));
    const file = path.join(dir, 'cards.db');
    const db = new Database(file);
    const task = createWorkerTask({ workerPath: path.resolve(__dirname, '../lib/card-index-worker.js'), dbPath: file });
    try {
        db.pragma('journal_mode = WAL');
        db.exec(SCHEMA_SQL);
        db.exec('DROP INDEX idx_cards_unique_oracle; DROP INDEX idx_cards_unique_art; CREATE INDEX idx_cards_uuid ON cards(mtgjson_uuid);');
        db.exec("INSERT INTO cards(scryfall_id, name) VALUES ('one', 'Test card')");
        db.exec(schemaForStartup(db));
        assert.equal(cardIndexesNeedMaintenance(db), true);
        const first = task.run();
        assert.equal(task.run(), first);
        assert.ok((await first).elapsedMs >= 0);
        assert.equal(cardIndexesNeedMaintenance(db), false);
        assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'idx_cards_uuid'").get(), undefined);
        maintainCardIndexes(db);
        assert.equal(db.prepare('SELECT name FROM cards WHERE scryfall_id = ?').get('one').name, 'Test card');
        await task.close();
        await assert.rejects(task.run(), /closed/);
    } finally {
        await task.close();
        db.close();
        assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});

test('unique index builds roll back together on failure', () => {
    const db = new Database(':memory:');
    try {
        db.exec(SCHEMA_SQL);
        db.exec('DROP INDEX idx_cards_unique_oracle; DROP INDEX idx_cards_unique_art; CREATE TABLE idx_cards_unique_art(value TEXT);');
        assert.throws(() => maintainCardIndexes(db));
        assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_cards_unique_oracle'").get(), undefined);
    } finally { db.close(); }
});
