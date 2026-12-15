'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { schemaForStartup, createSalesIndexManager, createSalesIndexReadGuard } = require('../backend/sales-indexes');
const { createManapoolImportService } = require('../backend/manapool-import');

function indexes(db) {
    return db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_sales_%' ORDER BY name").all().map((row) => row.name);
}

function openMemory() {
    const db = new Database(':memory:');
    db.exec(schemaForStartup(db));
    return db;
}

test('initial sales indexes are deferred only for an empty table and guarded until rebuilt', () => {
    const db = openMemory();
    try {
        const manager = createSalesIndexManager(db);
        const guard = createSalesIndexReadGuard();
        assert.deepEqual(indexes(db), ['idx_sales_lookup', 'idx_sales_scryfall']);
        assert.equal(manager.beginIfEmpty(), true);
        assert.deepEqual(indexes(db), []);
        assert.equal(guard(db, () => assert.fail('sales must not be read without indexes')), null);
        db.prepare('INSERT INTO manapool_sales (id, scryfall_id, date) VALUES (?, ?, ?)').run('sale', 'card', 1);
        assert.equal(manager.finish(), true);
        assert.equal(manager.finish(), false);
        assert.deepEqual(indexes(db), ['idx_sales_lookup', 'idx_sales_scryfall']);
        assert.equal(guard(db, () => db.prepare('SELECT COUNT(*) AS count FROM manapool_sales').get().count), 1);
        assert.equal(manager.beginIfEmpty(), false);
    } finally {
        db.close();
    }
});

test('an interrupted index build stays pending across startup and can be recovered', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-sales-index-'));
    const file = path.join(dir, 'cards.db');
    let db;
    try {
        db = new Database(file);
        db.pragma('journal_mode = WAL');
        db.exec(schemaForStartup(db));
        createSalesIndexManager(db).beginIfEmpty();
        db.prepare('INSERT INTO manapool_sales (id, scryfall_id) VALUES (?, ?)').run('sale', 'card');
        db.close();
        db = new Database(file);
        db.exec(schemaForStartup(db));
        assert.deepEqual(indexes(db), []);
        const reader = new Database(file, { readonly: true });
        try {
            const guard = createSalesIndexReadGuard();
            assert.equal(guard(reader, () => assert.fail('pending sales must not be read')), null);
            assert.equal(createSalesIndexManager(db).finish(), true);
            assert.equal(guard(reader, () => reader.prepare('SELECT COUNT(*) AS count FROM manapool_sales').get().count), 1);
        } finally {
            reader.close();
        }
        assert.deepEqual(indexes(db), ['idx_sales_lookup', 'idx_sales_scryfall']);
        assert.equal(db.prepare('SELECT COUNT(*) AS count FROM manapool_sales').get().count, 1);
    } finally {
        if (db?.open) db.close();
        fs.rmSync(file, { force: true });
        fs.rmdirSync(dir);
    }
});

test('a failed index build rolls back the indexes and keeps the recovery marker', () => {
    const db = openMemory();
    try {
        const manager = createSalesIndexManager(db);
        manager.beginIfEmpty();
        db.exec('CREATE TABLE idx_sales_scryfall (value TEXT)');
        assert.throws(() => manager.finish());
        assert.equal(manager.pending(), true);
        assert.deepEqual(indexes(db), []);
        db.exec('DROP TABLE idx_sales_scryfall');
        assert.equal(manager.finish(), true);
    } finally {
        db.close();
    }
});

test('the importer rebuilds deferred indexes on success and on failure', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-sales-import-'));
    const fixture = path.join(dir, 'singles.json');
    const db = openMemory();
    const guard = createSalesIndexReadGuard();
    let sawPending = false;
    const importer = createManapoolImportService({
        getDb: () => db,
        getLedger: () => ({ append: async () => {} }),
        withImportLock: async (_tag, task) => task(),
        updateCounts() {},
        log(tag, message) {
            if (tag === 'MANAPOOL_INDEX' && message.includes('Deferring')) {
                sawPending = guard(db, () => true) === null;
            }
        },
        deferInitialSalesIndexes: true,
        batchSize: 2,
    });
    try {
        fs.writeFileSync(fixture, JSON.stringify({ data: [
            { scryfall_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', price_cents_nm: 125 },
        ] }));
        const result = await importer.ingestFile(fixture, '2026-12-15');
        assert.equal(result.newSalesAdded, 1);
        assert.equal(sawPending, true);
        assert.deepEqual(indexes(db), ['idx_sales_lookup', 'idx_sales_scryfall']);
        db.exec('DELETE FROM manapool_sales');
        createSalesIndexManager(db).beginIfEmpty();
        await assert.rejects(importer.ingestFile(path.join(dir, 'missing.json'), '2026-12-15'));
        assert.deepEqual(indexes(db), ['idx_sales_lookup', 'idx_sales_scryfall']);
        assert.equal(guard(db, () => true), true);
    } finally {
        db.close();
        fs.rmSync(fixture, { force: true });
        fs.rmdirSync(dir);
    }
});

test('ledger replay guards readers and resumes after an interrupted restore', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-ledger-index-'));
    const file = path.join(dir, 'cards.db');
    let db = new Database(file);
    let reader;
    const guard = createSalesIndexReadGuard();
    const { expandManapoolEntryToRows } = require('../backend/manapool-rows');
    const [sale] = expandManapoolEntryToRows('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', { price_cents_nm: 125 }, '2026-12-15');
    let fail = true;
    const ledger = {
        exists: () => true,
        async replay(write) {
            assert.equal(guard(reader, () => assert.fail('pending sales read')), null);
            write(sale);
            if (fail) throw new Error('interrupted');
            return { malformed: 0 };
        },
    };
    const service = createManapoolImportService({
        getDb: () => db, getLedger: () => ledger,
        withImportLock: (_tag, fn) => fn(), updateCounts() {}, log() {}, batchSize: 1,
    });
    try {
        db.pragma('journal_mode = WAL');
        db.exec(schemaForStartup(db));
        reader = new Database(file, { readonly: true });
        await assert.rejects(service.restoreFromLedger(), /interrupted/);
        assert.deepEqual(indexes(db), []);
        assert.equal(guard(reader, () => true), null);
        assert.equal(await service.recoverSalesIndexes(), false);
        reader.close();
        db.close();
        db = new Database(file);
        db.exec(schemaForStartup(db));
        reader = new Database(file, { readonly: true });
        assert.deepEqual(indexes(db), []);
        fail = false;
        assert.equal((await service.restoreFromLedger()).restored, 0);
        assert.deepEqual(indexes(db), ['idx_sales_lookup', 'idx_sales_scryfall']);
        assert.equal(guard(reader, () => reader.prepare('SELECT COUNT(*) AS count FROM manapool_sales').get().count), 0 + 1);
        assert.equal(createSalesIndexManager(db).restorePending(), false);
    } finally {
        if (reader?.open) reader.close();
        if (db?.open) db.close();
        for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
        fs.rmdirSync(dir);
    }
});
